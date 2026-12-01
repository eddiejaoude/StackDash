-- Resumable removal of per-source webhooks (#534). delete_webhook_endpoint used to read an
-- endpoint's source webhooks and delete the endpoint, its sources with it, in one call, before any
-- webhook was deleted at the provider. A disconnect cut off after that call (GitLab's per-project
-- deletes take up to 15 s each) left webhooks in GitLab that no row named any more, so nothing could
-- delete them later.
--
-- delete_webhook_endpoint now deletes the endpoint only when none of its sources holds a webhook
-- StackDash created. Otherwise it keeps the endpoint and its sources and returns those webhooks, so
-- the caller deletes them at the provider first, forgets each source's row once its webhook is gone,
-- and calls it again to delete the endpoint. The return shape is unchanged:
-- { setup_mode, provider_webhook_id, sources: [{ source_id, source_name, provider_webhook_id }] },
-- and the endpoint was deleted exactly when `sources` is empty. An endpoint whose webhook is one per
-- connection (provider_webhook_id) or that was set up by hand has no such sources, so it is deleted
-- at once as before.
--
-- A build from before this migration that still calls the function (during a deploy, or after an
-- Instant Rollback) deletes the webhooks it is given at the provider and leaves the endpoint and
-- those rows in place: nothing is left at GitLab without a row. The connection's next disconnect
-- deletes the endpoint (GitLab answers 404 for a webhook already deleted, which counts as deleted).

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
