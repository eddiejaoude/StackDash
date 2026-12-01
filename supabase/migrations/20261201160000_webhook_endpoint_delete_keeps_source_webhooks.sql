-- Resumable removal of per-source webhooks (#534). delete_webhook_endpoint used to read an
-- endpoint's source webhooks and delete the endpoint, its sources with it, in one call, before any
-- webhook was deleted at the provider. A disconnect cut off after that call (GitLab's per-project
-- deletes take up to 15 s each) left webhooks in GitLab that no row named any more, so nothing could
-- delete them later.
--
-- 1. webhook_sources.kept_on_disconnect: the row of a webhook a disconnect returned to delete and
--    that is still recorded. The pass after a sync (addMissingSourceWebhooks) deletes each marked
--    webhook at the provider (a 404 counts as deleted), forgets its row, and gives the project a new
--    webhook, so a reconnect after a disconnect that left webhooks never trusts a row naming one the
--    user may have deleted by hand since. A connection still connected after a disconnect cut off
--    partway gets the same: its next sync replaces the marked webhooks.
-- 2. delete_webhook_endpoint deletes the endpoint only when none of its sources holds a webhook
--    StackDash created. Otherwise it keeps the endpoint and its sources, marks those sources, and
--    returns their webhooks, so the caller deletes them at the provider first, forgets each source's
--    row once its webhook is gone, and calls it again to delete the endpoint. The return shape is
--    unchanged: { setup_mode, provider_webhook_id, sources: [{ source_id, source_name,
--    provider_webhook_id }] }, and the endpoint was deleted exactly when `sources` is empty. An
--    endpoint whose webhook is one per connection (provider_webhook_id) or that was set up by hand
--    has no such sources, so it is deleted at once as before.
-- 3. webhook_endpoints_enforce_limit is unchanged: an endpoint kept on a disconnected connection
--    still takes one of the workspace's five places. The connection page lists its webhooks under
--    "Webhooks left in <provider>", and the place is freed when the connection is deleted, or the
--    endpoint is live again when it is reconnected. Not counting it would let a reconnect take the
--    workspace past five: reconnecting updates the connection, never the endpoint, so the trigger
--    would not run then.
--
-- A build from before this migration that still calls the function (during a deploy, or after an
-- Instant Rollback) calls it once, deletes the webhooks it is given at the provider, and says it
-- deleted them, but does not forget their rows, so the endpoint and those rows stay, marked. Nothing
-- is left at GitLab without a row. What it does leave is a disconnected connection whose rows name
-- webhooks already gone: its page lists those projects as still holding a webhook until the
-- connection is reconnected (the first sync's pass gets a 404 for each, forgets the rows, and adds
-- new webhooks) or deleted, and it keeps its place among the five meanwhile. That is a cost a
-- reconnect repairs, so the function is changed in place rather than under a new name.

alter table public.webhook_sources
  add column kept_on_disconnect boolean not null default false;

comment on column public.webhook_sources.kept_on_disconnect is
  'A disconnect returned this webhook to delete and it is still recorded (#534): the pass after a sync deletes it at the provider and adds a new one.';

create or replace function public.delete_webhook_endpoint(p_workspace_id uuid, p_connection_id uuid)
  returns jsonb
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  v_endpoint public.webhook_endpoints%rowtype;
  v_sources jsonb;
begin
  -- Locked first, so a source webhook recorded at the same time (webhook_sources_enforce_limit
  -- locks the same row) either lands before the read below and keeps the endpoint, or fails on the
  -- foreign key once the endpoint is gone.
  select * into v_endpoint
  from public.webhook_endpoints e
  where e.workspace_id = p_workspace_id and e.connection_id = p_connection_id
  for update;
  if not found then
    return null;
  end if;

  select coalesce(
           jsonb_agg(
             jsonb_build_object('source_id', s.source_id, 'source_name', s.source_name, 'provider_webhook_id', s.provider_webhook_id)
             order by s.source_name, s.source_id
           ),
           '[]'::jsonb
         )
    into v_sources
  from public.webhook_sources s
  where s.endpoint_id = v_endpoint.id and s.provider_webhook_id is not null;

  if jsonb_array_length(v_sources) = 0 then
    delete from public.webhook_endpoints e where e.id = v_endpoint.id;
  else
    update public.webhook_sources s
       set kept_on_disconnect = true
     where s.endpoint_id = v_endpoint.id and s.provider_webhook_id is not null and not s.kept_on_disconnect;
  end if;

  return jsonb_build_object(
    'setup_mode', v_endpoint.setup_mode,
    'provider_webhook_id', v_endpoint.provider_webhook_id,
    'sources', v_sources
  );
end;
$$;

revoke execute on function public.delete_webhook_endpoint(uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_webhook_endpoint(uuid, uuid) to service_role;

