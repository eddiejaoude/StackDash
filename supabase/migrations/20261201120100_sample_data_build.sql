-- Sample data built by a queued job (#676). "Explore with sample data" used to replay its history
-- inside the Server Action's request, which kept it to the current week. The action now connects
-- the simulated providers and queues one `sample_data` job, which replays three weeks on a tick
-- (src/lib/jobs/sample-data.ts).
--
-- 1. sample_data_requests holds what a build replays up to: the instant the user asked for it. One
--    row per workspace, deleted once the build is done. sync_jobs has no payload column beyond one
--    connection id, and the build covers every simulated connection of the workspace.
-- 2. sync_jobs_one_open_sample_data_per_workspace: at most one build queued or running per
--    workspace. A dedupe key would stay on the finished row until retention purges it (30 days),
--    so a workspace that deleted its simulated connections and added sample data again within
--    that time would get no build; an index over open jobs only frees the slot once the build ends.
-- 3. enqueue_sample_data_build queues the job and stores its request in one transaction, so the
--    job can never be claimed before its request exists.
-- 4. claim_sync_jobs holds every other job of a workspace while its build is open. Connecting
--    queues each connection's initial sync (completeConnection) before the build is queued, and a
--    live sync at the present moves the account cursors past the days the replay has yet to read,
--    so the replay would store those days' readings but none of their events. Held jobs wait in
--    the queue and run on the first tick after the build, continuing from the cursors it leaves.
--    The hold also keeps alert_dispatch from emailing alerts the replay triggers before the build
--    marks them sent. Only the build's own claim lifts it: a build that fails for good, or whose
--    lease expires on its final attempt, is no longer open, so nothing is held forever.
--
-- Expand only: a new table, index, check, and function, and claim_sync_jobs keeps its signature,
-- so code that does not know them keeps working.

-- ── sample_data_requests ────────────────────────────────────────────────────────

create table public.sample_data_requests (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  -- The replay ends here and starts SAMPLE_DATA_HISTORY_DAYS London days before it.
  requested_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- Service role only, as credential_refresh_locks: RLS on, no policies, no grants.
alter table public.sample_data_requests enable row level security;
revoke all on table public.sample_data_requests from anon, authenticated;

-- ── sync_jobs: sample_data rules ────────────────────────────────────────────────

-- A build belongs to one workspace.
alter table public.sync_jobs
  add constraint sync_jobs_sample_data_has_workspace check (kind <> 'sample_data' or workspace_id is not null);

-- One open build per workspace. Also the index claim_sync_jobs reads to hold a workspace's jobs.
create unique index sync_jobs_one_open_sample_data_per_workspace
  on public.sync_jobs (workspace_id)
  where kind = 'sample_data' and status in ('queued', 'running');

-- ── enqueue_sample_data_build ───────────────────────────────────────────────────
-- Queues the workspace's build and records when it was asked for. While a build is open and has
-- not been attempted yet, it takes the new request instead of a second build: its replay then ends
-- where the newest connections were made for (a workspace that deleted its sample connections
-- before any tick and added them again). Returns false, changing nothing, once the open build has
-- been attempted, because its replay is already under way to its own request. A request left by a
-- build that failed for good is replaced. Service role only; the caller authorizes the user for
-- the workspace.

create function public.enqueue_sample_data_build(p_workspace_id uuid, p_requested_at timestamptz)
  returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  v_job_id uuid;
  v_attempts int;
begin
  if p_workspace_id is null or p_requested_at is null then
    raise exception 'p_workspace_id and p_requested_at are required' using errcode = 'invalid_parameter_value';
  end if;

  -- Locked, so claim_sync_jobs (for update skip locked) cannot start the build while its request
  -- changes; a claim that got there first has made it running, which this then reads.
  select j.id, j.attempts
  into v_job_id, v_attempts
  from public.sync_jobs j
  where j.workspace_id = p_workspace_id
    and j.kind = 'sample_data'
    and j.status in ('queued', 'running')
  for update;

  if v_job_id is null then
    insert into public.sync_jobs (workspace_id, kind)
    values (p_workspace_id, 'sample_data')
    on conflict (workspace_id) where kind = 'sample_data' and status in ('queued', 'running') do nothing
    returning id into v_job_id;
    -- Another call queued it in the meantime, and its request stands.
    if v_job_id is null then
      return false;
    end if;
  elsif v_attempts > 0 then
    return false;
  end if;

  insert into public.sample_data_requests (workspace_id, requested_at)
  values (p_workspace_id, p_requested_at)
  on conflict (workspace_id) do update set requested_at = excluded.requested_at, created_at = now();
  return true;
end;
$$;

revoke execute on function public.enqueue_sample_data_build(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.enqueue_sample_data_build(uuid, timestamptz) to service_role;

-- ── claim_sync_jobs ─────────────────────────────────────────────────────────────
-- As in 20261115090300_webhook_claim_allowance.sql, except that a job of a workspace with an open
-- `sample_data` job is not claimed (4 above), unless it is that build. Instance-wide jobs
-- (workspace_id null) are never held. Security invoker: only the service role may call it, and the
-- service role already owns every write it makes. Jobs that have used all attempts are never
-- claimed; one whose lease expired on its final attempt is marked failed so it stops looking busy,
-- which also lifts a hold it kept.

create or replace function public.claim_sync_jobs(p_limit int, p_lease_seconds int)
  returns setof public.sync_jobs
  language plpgsql
  volatile
  set search_path = ''
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'p_limit must be between 1 and 100' using errcode = 'invalid_parameter_value';
  end if;
  if p_lease_seconds is null or p_lease_seconds < 1 or p_lease_seconds > 3600 then
    raise exception 'p_lease_seconds must be between 1 and 3600' using errcode = 'invalid_parameter_value';
  end if;

  update public.sync_jobs j
  set status = 'failed',
      locked_until = null,
      finished_at = now(),
      error_code = coalesce(j.error_code, 'lease_expired')
  where j.kind <> 'webhook'
    and j.status = 'running'
    and j.locked_until < now()
    and j.attempts >= j.max_attempts;

  return query
  with candidates as (
    select c.id
    from public.sync_jobs c
    where c.kind <> 'webhook'
      and c.attempts < c.max_attempts
      and (
        (c.status = 'queued' and c.run_after <= now())
        or (c.status = 'running' and c.locked_until < now())
      )
      and (
        c.kind = 'sample_data'
        or c.workspace_id is null
        or not exists (
          select 1
          from public.sync_jobs b
          where b.workspace_id = c.workspace_id
            and b.kind = 'sample_data'
            and b.status in ('queued', 'running')
        )
      )
    order by c.run_after, c.id
    limit p_limit
    for update skip locked
  )
  update public.sync_jobs j
  set status = 'running',
      locked_until = now() + make_interval(secs => p_lease_seconds),
      attempts = j.attempts + 1,
      started_at = now(),
      finished_at = null
  from candidates
  where j.id = candidates.id
  returning j.*;
end;
$$;

revoke execute on function public.claim_sync_jobs(int, int) from public, anon, authenticated;
grant execute on function public.claim_sync_jobs(int, int) to service_role;
