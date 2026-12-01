-- A sample data build sends one live refresh message, not one per statement (#700).
--
-- broadcast_live_change (20261122210934_live_refresh_broadcast.sql) sends one Broadcast per
-- statement and workspace. A sample data build (20261201120100_sample_data_build.sql,
-- src/lib/jobs/sample-data.ts) replays 22 steps for each of up to 11 simulated connections, and
-- each step's sync and daily summary write the live tables statement by statement: about 800
-- messages on one topic in about 5 seconds, measured on a local stack. Realtime's limit is 100
-- messages a second per project (Supabase Free, and the local default), and past it Realtime drops
-- messages, so the open timeline could stay on "Events are on their way" after the build, and other
-- workspaces' changes could be dropped too.
--
-- 1. broadcast_live_change sends nothing for a workspace while its sample data build runs (its
--    `sample_data` job is `running`), the only time the build writes. It reads the partial unique
--    index sync_jobs_one_open_sample_data_per_workspace (workspace_id, where kind = 'sample_data'
--    and status in ('queued', 'running')), which holds at most one row per workspace: one index
--    probe per workspace a statement wrote. The other workspaces a statement wrote still get their
--    message.
-- 2. When the build stops running, sync_jobs_sample_data_built sends one message on the
--    workspace's topic, so an open page reads what the build wrote once. That is when it succeeds,
--    when it fails, and when it goes back to the queue for a retry (or a tick releases it unrun):
--    a retry starts the replay again, so the page may as well show what the attempt wrote. Closing
--    on the job, rather than on the deletion of its sample_data_requests row, also covers a build
--    that fails for good: it keeps its request, and a workspace kept quiet by that row would never
--    send again. The payload has the live messages' shape: `table` is `sync_jobs`, which no page
--    reads, so every page refreshes for it (liveChange in src/lib/realtime/arrivals.ts);
--    `operation` is `UPDATE`; `connection_ids` are the workspace's active simulated connections
--    (granted_scopes holds `simulated:read`, as listSimulatedConnectionIds reads them), distinct
--    and sorted, the connections the build brought provider data from; `changed_at` is now().
--
-- A queued build quiets nothing: the Server Action's own connection inserts, and anything written
-- before a tick claims the build (up to a minute on a hosted install), send as before. While the
-- build runs, nothing else writes a live table of the workspace, because claim_sync_jobs holds its
-- other jobs. A user's own edit in those seconds (deleting a simulated connection, acknowledging an
-- alert) refreshes the page that made it through refresh() in its Server Function, and every other
-- open page with the closing message.

create or replace function public.broadcast_live_change()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_changes refcursor;
  v_workspace_id uuid;
  v_connection_ids uuid[];
begin
  -- One row per workspace the statement wrote. PL/pgSQL plans each branch for the table whose
  -- trigger runs it, so a branch reads only columns its table has.
  if tg_table_name = 'activity_events' then
    open v_changes for
      select n.workspace_id,
        coalesce(
          array_agg(distinct n.connection_id) filter (where n.provider is not null and n.connection_id is not null),
          '{}'
        )
      from new_rows n
      group by n.workspace_id;
  elsif tg_table_name = 'usage_snapshots' then
    open v_changes for
      select n.workspace_id, array_agg(distinct n.connection_id)
      from new_rows n
      group by n.workspace_id;
  else
    open v_changes for
      select distinct n.workspace_id, '{}'::uuid[]
      from new_rows n;
  end if;

  loop
    fetch v_changes into v_workspace_id, v_connection_ids;
    exit when not found;
    -- The workspace's sample data build is running: the message it sends when it stops stands for
    -- this write. The build's kind and status imply the partial index's predicate, so the probe
    -- reads sync_jobs_one_open_sample_data_per_workspace.
    continue when exists (
      select 1
      from public.sync_jobs j
      where j.workspace_id = v_workspace_id
        and j.kind = 'sample_data'
        and j.status = 'running'
    );
    perform realtime.send(
      jsonb_build_object(
        'table', tg_table_name,
        'operation', tg_op,
        'connection_ids', to_jsonb(v_connection_ids),
        'changed_at', now()
      ),
      'change',
      'workspace-live:' || v_workspace_id,
      true
    );
  end loop;
  close v_changes;

  return null;
end;
$$;

-- Security definer for the reason broadcast_live_change is: realtime.messages has no insert policy,
-- and only its owner, postgres, bypasses row level security. Only the trigger runs it.
create function public.broadcast_sample_data_built()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
begin
  perform realtime.send(
    jsonb_build_object(
      'table', tg_table_name,
      'operation', tg_op,
      'connection_ids', to_jsonb(coalesce(
        (
          select array_agg(c.id order by c.id)
          from public.connections c
          where c.workspace_id = new.workspace_id
            and c.status = 'active'
            and c.granted_scopes @> array['simulated:read']
        ),
        '{}'::uuid[]
      )),
      'changed_at', now()
    ),
    'change',
    'workspace-live:' || new.workspace_id,
    true
  );
  return null;
end;
$$;

revoke execute on function public.broadcast_sample_data_built() from public, anon, authenticated, service_role;

-- Fires only for the update that stops a build running: to succeeded, failed, or queued. A claim
-- (queued to running) and a reclaim after an expired lease (running to running) send nothing.
create trigger sync_jobs_sample_data_built
  after update of status on public.sync_jobs
  for each row
  when (old.kind = 'sample_data' and old.status = 'running' and new.status <> 'running')
  execute function public.broadcast_sample_data_built();
