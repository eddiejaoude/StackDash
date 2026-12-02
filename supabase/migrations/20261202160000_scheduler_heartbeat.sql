-- The scheduler's heartbeat (#762): when the last job tick started and when the last one finished.
-- Nothing recorded a tick but a log line (src/app/api/jobs/tick/route.ts), so the instance overview
-- judged the scheduler by the oldest runnable job (admin_job_health in
-- 20261112101200_super_admin_overview.sql). Only a tick queues scheduled work, so a scheduler that
-- never called the tick left nothing waiting and read as running. Every tick now records itself
-- through record_scheduler_tick (runRecordedTick in src/lib/jobs/runner.ts): its start before any
-- of its work, and its finish once the work is done. The instance overview and GET /api/health
-- read the row with the service role (src/lib/jobs/heartbeat.ts).
--
-- One row, not one per tick: both readers need only the latest start and finish, and a row every
-- tick overwrites needs no retention purge. The primary key is a boolean that can only be true, so
-- a second row cannot exist. No row means no tick has recorded itself yet.
--
-- Service role only, like credential_refresh_locks: RLS on, no policies, no grants to anon or
-- authenticated.
--
-- Expand only: a new table and function. The previous deployment records nothing, so between the
-- migration and the promote no new start is recorded and, after 5 minutes, the overview and the
-- health route report the scheduler stopped; the first tick of the promoted deployment clears it.

create table public.scheduler_heartbeat (
  id boolean primary key default true constraint scheduler_heartbeat_one_row check (id),
  last_tick_started_at timestamptz not null,
  last_tick_finished_at timestamptz
);

comment on table public.scheduler_heartbeat is
  'The job tick''s heartbeat (#762): one row holding when the last tick started and when the last one finished. Written only by record_scheduler_tick.';

alter table public.scheduler_heartbeat enable row level security;
revoke all on table public.scheduler_heartbeat from anon, authenticated;

-- ── record_scheduler_tick ───────────────────────────────────────────────────────
-- Records a tick's start (no p_finished_at) or its finish, which carries the tick's start as well,
-- so a tick whose start could not be recorded still shows once it finishes. Each time only ever
-- moves forward: ticks overlap (a tick may run 120 seconds and pg_cron starts one every minute),
-- and a record that arrives late must not turn the heartbeat back. Both times come from the
-- caller's clock, so each is stored no later than the database's own (now()): a time stamped by a
-- clock running ahead would otherwise hold the heartbeat in the future, and the scheduler reading
-- as running, until real time caught up with it, since no later record moves it back. Security
-- invoker: only the service role may call it, and the service role already holds every privilege
-- it uses.

create function public.record_scheduler_tick(p_started_at timestamptz, p_finished_at timestamptz default null)
  returns void
  language plpgsql
  volatile
  set search_path = ''
as $$
begin
  if p_started_at is null then
    raise exception 'p_started_at is required' using errcode = 'null_value_not_allowed';
  end if;
  if p_finished_at < p_started_at then
    raise exception 'p_finished_at must not be before p_started_at' using errcode = 'invalid_parameter_value';
  end if;

  -- least() skips a null, so a start alone keeps no finish rather than gaining now() as one.
  insert into public.scheduler_heartbeat as h (id, last_tick_started_at, last_tick_finished_at)
  values (true, least(p_started_at, now()), case when p_finished_at is not null then least(p_finished_at, now()) end)
  on conflict (id) do update
    set last_tick_started_at = greatest(h.last_tick_started_at, excluded.last_tick_started_at),
        last_tick_finished_at = greatest(h.last_tick_finished_at, excluded.last_tick_finished_at);
end;
$$;

revoke execute on function public.record_scheduler_tick(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.record_scheduler_tick(timestamptz, timestamptz) to service_role;
