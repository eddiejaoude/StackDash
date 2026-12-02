-- A sync inside its tick's time limit (#760). The tick route is stopped at 120 seconds
-- (maxDuration in src/app/api/jobs/tick/route.ts), and a job is claimed for the same 120 second
-- lease (TICK_LEASE_SECONDS in src/lib/jobs/runner.ts). A sync read every included account with no
-- time check, in the same order every time, so a connection with more accounts than fit was cut
-- off at the same account on every run: the accounts after it never synced, and after the job's
-- last attempt claim_sync_jobs marked only the job `lease_expired`, leaving the connection `active`
-- and due, so the next tick queued it again. The runner now passes each sync a deadline (no account
-- starts once less than one adapter timeout of the lease is left), and this migration gives it the
-- rest:
--
-- 1. external_accounts.last_synced_at: when the account's latest sync completed, written by the
--    sync job (ingestSyncResult in src/lib/jobs/ingest.ts) in the same update as its sync cursor,
--    after its events and snapshots are stored. Null until then. A sync reads its accounts oldest
--    first, null first (listIncludedAccounts in src/lib/jobs/store.ts), so one stopped at its
--    deadline starts the next run with the accounts it did not reach, and a connection with more
--    included accounts than one sync reads (200) now reaches every one of them across runs.
--    No backfill: every account starts null, so the first sync after this change reads them in
--    the old order, and the ones it reaches leave the rest first in line. No index: the read is one
--    connection's included accounts through external_accounts_workspace_connection_idx, at most
--    a few hundred rows (CONNECTION_ACCOUNTS_MAX in src/lib/data/connections.ts) sorted in memory,
--    while an index on a column every sync rewrites would stop those updates being HOT, the reason
--    20261201200000_backfilled_past_days.sql gives for adding none either. Members read it with
--    the rest of the account row (table-wide select, 20261031090100_integrations.sql); nobody
--    writes it through the Data API: authenticated keeps update (included, project_id) and nothing
--    else. Writing it moves updated_at (external_accounts_set_updated_at), which nothing reads, and
--    the table sends no live refresh (20261122210934_live_refresh_broadcast.sql).
--
-- 2. sync_jobs.started_at is when the tick started the job's current attempt: the runner sets it
--    as it starts the job (startJob in src/lib/jobs/store.ts), no longer the claim. A claimed job
--    the tick never started keeps it null, so once its lease expires the claim functions tell the
--    two apart:
--    - Never started (its tick was stopped, or died, before a worker reached it): back to the
--      queue with the attempt the claim took, as the runner's own release does, and claimed again
--      by the same call when it is due. Every kind, in claim_sync_jobs and claim_webhook_jobs.
--    - A `sync` that started: an overrun. claim_sync_jobs neither claims it again nor fails it out
--      any more; claim_sync_overruns hands it to the next tick, which settles it as a failed
--      attempt through handleFailure (settleSyncOverrun in src/lib/jobs/sync-connection.ts): the
--      connection records `lease_expired` and stays active while the job has attempts left,
--      retried with backoff, and the job's last attempt, or any attempt of a connection already
--      failed, leaves it `failed` with one stackdash.sync_failed event and the hourly retry. That
--      settlement stays in the app rather than here because the event's words and the provider
--      names in them live there (src/lib/providers.ts is their one home).
--    - Any other kind that started: as before, claimed again until its final attempt, which is
--      failed with `lease_expired`.
--
-- 3. claim_sync_overruns(limit, lease_seconds): the `sync` jobs whose lease expired after they
--    started, longest expired first, each with a fresh lease so no other tick settles it as well,
--    and its attempts and started_at as they were. Settling one ends its lease: retryJob queues it
--    again and failJob finishes it. A tick that dies while settling leaves the lease to expire, and
--    the next tick settles it again: the event's dedupe key holds one event per episode.
--
-- Expand only: a new column and function, and claim_sync_jobs and claim_webhook_jobs keep their
-- signatures. Two mixed windows, both closed by promoting the code that calls this:
-- - The previous deployment against this schema (between the migration and the promote, or after
--   an Instant Rollback): it never sets started_at, so each job of it whose lease expires goes
--   back to the queue without spending an attempt and is never settled as an overrun: a sync it
--   cuts off is retried every couple of minutes, as before, without ever failing out.
-- - A sync started by this release whose lease expires while the previous deployment serves:
--   nothing settles it until this release runs again, and its connection syncs nothing meanwhile,
--   its open job holding sync_jobs_one_open_sync_per_connection.

-- ── external_accounts.last_synced_at ────────────────────────────────────────────

alter table public.external_accounts add column last_synced_at timestamptz;

comment on column public.external_accounts.last_synced_at is
  'When the account''s latest sync completed (#760), written with its sync cursor; null until then. Syncs read a connection''s accounts oldest first, null first.';

comment on column public.sync_jobs.started_at is
  'When the tick started the job''s current attempt (#760), set by the runner as it starts the job; null while the job is queued, or claimed and not started.';

-- ── claim_sync_jobs ─────────────────────────────────────────────────────────────
-- As in 20261201120100_sample_data_build.sql, with 2 above: a claimed job leaves started_at null,
-- a job whose lease expired before it started goes back to the queue with its attempt, and a
-- started `sync` whose lease expired is left to claim_sync_overruns. Security invoker: only the
-- service role may call it, and the service role already owns every write it makes.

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

  -- Claimed and never started: back in the queue with the attempt the claim took, so the
  -- candidates below claim it again when it is due.
  update public.sync_jobs j
  set status = 'queued',
      locked_until = null,
      attempts = greatest(j.attempts - 1, 0)
  where j.kind <> 'webhook'
    and j.status = 'running'
    and j.locked_until < now()
    and j.started_at is null;

  -- Started, with its final attempt's lease expired: failed so it stops looking busy, which also
  -- lifts a sample data hold it kept. Not a sync: claim_sync_overruns hands those to the tick.
  update public.sync_jobs j
  set status = 'failed',
      locked_until = null,
      finished_at = now(),
      error_code = coalesce(j.error_code, 'lease_expired')
  where j.kind not in ('webhook', 'sync')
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
        or (c.status = 'running' and c.locked_until < now() and c.kind <> 'sync')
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
      started_at = null,
      finished_at = null
  from candidates
  where j.id = candidates.id
  returning j.*;
end;
$$;

revoke execute on function public.claim_sync_jobs(int, int) from public, anon, authenticated;
grant execute on function public.claim_sync_jobs(int, int) to service_role;

-- ── claim_sync_overruns ─────────────────────────────────────────────────────────
-- 3 above. Reads the running rows through sync_jobs_status_run_after_idx, as the claims do: a few
-- at a time, at most the tick's claims. Security invoker, service role only, like the claims.

create function public.claim_sync_overruns(p_limit int, p_lease_seconds int)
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

  return query
  with overruns as (
    select o.id
    from public.sync_jobs o
    where o.kind = 'sync'
      and o.status = 'running'
      and o.locked_until < now()
      and o.started_at is not null
    order by o.locked_until, o.id
    limit p_limit
    for update skip locked
  )
  update public.sync_jobs j
  set locked_until = now() + make_interval(secs => p_lease_seconds)
  from overruns
  where j.id = overruns.id
  returning j.*;
end;
$$;

revoke execute on function public.claim_sync_overruns(int, int) from public, anon, authenticated;
grant execute on function public.claim_sync_overruns(int, int) to service_role;

-- ── claim_webhook_jobs ──────────────────────────────────────────────────────────
-- As in 20261115090300_webhook_claim_allowance.sql, with 2 above for `webhook` jobs: a claimed job
-- leaves started_at null, and one whose lease expired before it started goes back to the queue
-- with its attempt.

create or replace function public.claim_webhook_jobs(p_limit int, p_lease_seconds int)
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
  set status = 'queued',
      locked_until = null,
      attempts = greatest(j.attempts - 1, 0)
  where j.kind = 'webhook'
    and j.status = 'running'
    and j.locked_until < now()
    and j.started_at is null;

  update public.sync_jobs j
  set status = 'failed',
      locked_until = null,
      finished_at = now(),
      error_code = coalesce(j.error_code, 'lease_expired')
  where j.kind = 'webhook'
    and j.status = 'running'
    and j.locked_until < now()
    and j.attempts >= j.max_attempts;

  return query
  with candidates as (
    select c.id
    from public.sync_jobs c
    where c.kind = 'webhook'
      and c.attempts < c.max_attempts
      and (
        (c.status = 'queued' and c.run_after <= now())
        or (c.status = 'running' and c.locked_until < now())
      )
    order by c.run_after, c.id
    limit p_limit
    for update skip locked
  )
  update public.sync_jobs j
  set status = 'running',
      locked_until = now() + make_interval(secs => p_lease_seconds),
      attempts = j.attempts + 1,
      started_at = null,
      finished_at = null
  from candidates
  where j.id = candidates.id
  returning j.*;
end;
$$;

revoke execute on function public.claim_webhook_jobs(int, int) from public, anon, authenticated;
grant execute on function public.claim_webhook_jobs(int, int) to service_role;
