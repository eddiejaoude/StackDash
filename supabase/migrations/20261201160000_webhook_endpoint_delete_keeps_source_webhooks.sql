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
-- 3. webhook_endpoints_enforce_limit counts only the endpoints of connections that are not revoked.
--    An endpoint kept on a disconnected connection is refused every delivery (loadWebhookEndpoint
--    reads the connection's status), so it queues nothing and does not take one of the five places.
--
-- A build from before this migration that still calls the function (during a deploy, or after an
-- Instant Rollback) calls it once, deletes the webhooks it is given at the provider, and says it
-- deleted them, but does not forget their rows, so the endpoint and those rows stay, marked. Nothing
-- is left at GitLab without a row. What it does leave is a disconnected connection whose rows name
-- webhooks already gone: its page lists those projects as still holding a webhook until the
-- connection is reconnected (the first sync's pass gets a 404 for each, forgets the rows, and adds
-- new webhooks) or deleted. It refuses no setup elsewhere, since a revoked connection's endpoint is
-- not counted. That is a cost a reconnect repairs, so the function is changed in place rather than
-- under a new name.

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

-- Unchanged from 20261116120000_webhook_setup.sql except that an endpoint whose connection is
-- revoked is not counted (3 above).
create or replace function public.webhook_endpoints_enforce_limit()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_others int;
begin
  perform 1 from public.workspaces w where w.id = new.workspace_id for no key update;
  select count(*) into v_others
  from public.webhook_endpoints e
  join public.connections c on c.workspace_id = e.workspace_id and c.id = e.connection_id
  where e.workspace_id = new.workspace_id and e.connection_id <> new.connection_id and c.status <> 'revoked';
  if v_others >= 5 then
    raise exception 'workspace % already has % webhook endpoints', new.workspace_id, v_others
      using errcode = 'program_limit_exceeded', hint = 'Disconnect a connection whose webhook is no longer needed.';
  end if;
  return new;
end;
$$;

revoke execute on function public.webhook_endpoints_enforce_limit() from public, anon, authenticated;
