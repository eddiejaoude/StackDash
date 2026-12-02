-- The scheduler's heartbeat (20261202160000_scheduler_heartbeat.sql, #762): one row holding when
-- the last job tick started and when the last one finished, written only by record_scheduler_tick
-- and read with the service role. Each time only moves forward, so overlapping ticks and late
-- records never turn it back, and is stored no later than the database's clock, so a caller whose
-- clock runs ahead cannot hold it in the future; a finish records its tick's start as well; a
-- second row cannot exist. Only the service role reaches the table and the function. The row is
-- instance-wide, so the file empties it first; the rollback at the end puts back whatever a tick
-- had written.
begin;

create extension if not exists pgtap with schema extensions;

select plan(29);

-- ---------------------------------------------------------------------------
-- Shape.
-- ---------------------------------------------------------------------------
select col_type_is('public', 'scheduler_heartbeat', 'last_tick_started_at', 'timestamp with time zone',
  'scheduler_heartbeat.last_tick_started_at: a timestamptz');
select col_not_null('public', 'scheduler_heartbeat', 'last_tick_started_at',
  'scheduler_heartbeat.last_tick_started_at: never null, a row exists only once a tick recorded itself');
select col_is_null('public', 'scheduler_heartbeat', 'last_tick_finished_at',
  'scheduler_heartbeat.last_tick_finished_at: null until a tick finishes');
select ok(
  (select c.relrowsecurity from pg_catalog.pg_class c where c.oid = 'public.scheduler_heartbeat'::regclass),
  'scheduler_heartbeat: row level security on');
select is(
  (select count(*)::int from pg_catalog.pg_policies p where p.schemaname = 'public' and p.tablename = 'scheduler_heartbeat'),
  0,
  'scheduler_heartbeat: no policies, so no Data API role but the service role sees a row');

-- ---------------------------------------------------------------------------
-- Who may touch it.
-- ---------------------------------------------------------------------------
select ok(
  not has_table_privilege('anon', 'public.scheduler_heartbeat', 'select, insert, update, delete')
  and not has_table_privilege('authenticated', 'public.scheduler_heartbeat', 'select, insert, update, delete'),
  'scheduler_heartbeat: anon and authenticated hold no privilege on it');
select ok(
  has_table_privilege('service_role', 'public.scheduler_heartbeat', 'select'),
  'scheduler_heartbeat: the service role reads it');
select ok(
  (select not p.prosecdef and coalesce(p.proconfig && array['search_path=""', 'search_path='], false)
   from pg_catalog.pg_proc p where p.oid = 'public.record_scheduler_tick(timestamptz, timestamptz)'::regprocedure),
  'record_scheduler_tick: security invoker with an empty search_path');
select ok(
  has_function_privilege('service_role', 'public.record_scheduler_tick(timestamptz, timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'public.record_scheduler_tick(timestamptz, timestamptz)', 'execute')
  and not has_function_privilege('anon', 'public.record_scheduler_tick(timestamptz, timestamptz)', 'execute'),
  'record_scheduler_tick: only the service role may execute it');

-- ---------------------------------------------------------------------------
-- Records, as the service role calls them (runRecordedTick in src/lib/jobs/runner.ts).
-- ---------------------------------------------------------------------------
delete from public.scheduler_heartbeat;

set local role service_role;

select is_empty($$ select 1 from public.scheduler_heartbeat $$, 'no row before any tick has recorded itself');

select lives_ok($$ select public.record_scheduler_tick('2026-12-02T12:00:00Z') $$, 'a start is recorded');
select results_eq(
  $$ select last_tick_started_at, last_tick_finished_at from public.scheduler_heartbeat $$,
  $$ values ('2026-12-02T12:00:00Z'::timestamptz, null::timestamptz) $$,
  'a start alone: the start, and no finish yet');

select public.record_scheduler_tick('2026-12-02T11:59:00Z');
select is((select last_tick_started_at from public.scheduler_heartbeat), '2026-12-02T12:00:00Z'::timestamptz,
  'a start older than the last one, arriving late, does not turn the heartbeat back');

select public.record_scheduler_tick('2026-12-02T12:00:00Z', '2026-12-02T12:00:05Z');
select results_eq(
  $$ select last_tick_started_at, last_tick_finished_at from public.scheduler_heartbeat $$,
  $$ values ('2026-12-02T12:00:00Z'::timestamptz, '2026-12-02T12:00:05Z'::timestamptz) $$,
  'a finish is recorded beside its start');

-- An earlier tick that ran long finishes after a later one did.
select public.record_scheduler_tick('2026-12-02T11:59:00Z', '2026-12-02T12:00:03Z');
select results_eq(
  $$ select last_tick_started_at, last_tick_finished_at from public.scheduler_heartbeat $$,
  $$ values ('2026-12-02T12:00:00Z'::timestamptz, '2026-12-02T12:00:05Z'::timestamptz) $$,
  'an older finish, arriving late, turns neither time back');

select public.record_scheduler_tick('2026-12-02T12:01:00Z');
select results_eq(
  $$ select last_tick_started_at, last_tick_finished_at from public.scheduler_heartbeat $$,
  $$ values ('2026-12-02T12:01:00Z'::timestamptz, '2026-12-02T12:00:05Z'::timestamptz) $$,
  'the next start moves the start and keeps the last finish, which belongs to the tick before it');

select is((select count(*)::int from public.scheduler_heartbeat), 1, 'every record lands on the one row');

reset role;

-- A tick whose start could not be recorded still shows once it finishes.
delete from public.scheduler_heartbeat;
set local role service_role;
select public.record_scheduler_tick('2026-12-02T12:02:00Z', '2026-12-02T12:02:04Z');
select results_eq(
  $$ select last_tick_started_at, last_tick_finished_at from public.scheduler_heartbeat $$,
  $$ values ('2026-12-02T12:02:00Z'::timestamptz, '2026-12-02T12:02:04Z'::timestamptz) $$,
  'a finish with no start recorded before it records both');

select throws_ok(
  $$ select public.record_scheduler_tick('2026-12-02T12:03:00Z', '2026-12-02T12:02:59Z') $$,
  '22023', 'p_finished_at must not be before p_started_at',
  'a finish before its own start is refused');
select throws_ok(
  $$ select public.record_scheduler_tick(null) $$,
  '22004', 'p_started_at is required',
  'a record without a start is refused');
reset role;

-- ---------------------------------------------------------------------------
-- A caller whose clock runs ahead: each time is stored no later than the database's clock, now(),
-- which stays the same for the whole of this file's transaction.
-- ---------------------------------------------------------------------------
delete from public.scheduler_heartbeat;
set local role service_role;
select public.record_scheduler_tick(now() + interval '1 hour');
select results_eq(
  $$ select last_tick_started_at, last_tick_finished_at from public.scheduler_heartbeat $$,
  $$ values (now(), null::timestamptz) $$,
  'a start stamped an hour ahead is stored at the database''s time, and a start alone still has no finish');
reset role;

-- A minute passes. now() cannot move inside this transaction, so the row moves a minute back.
update public.scheduler_heartbeat set last_tick_started_at = last_tick_started_at - interval '1 minute';
set local role service_role;
select public.record_scheduler_tick(now());
select is((select last_tick_started_at from public.scheduler_heartbeat), now(),
  'a minute later, the next start by a clock that is right moves it on');

select public.record_scheduler_tick(now() + interval '1 hour', now() + interval '1 hour 5 seconds');
select results_eq(
  $$ select last_tick_started_at, last_tick_finished_at from public.scheduler_heartbeat $$,
  $$ values (now(), now()) $$,
  'a finish stamped an hour ahead is stored at the database''s time, and so is the start it carries');
reset role;

select throws_ok(
  $$ insert into public.scheduler_heartbeat (id, last_tick_started_at) values (false, now()) $$,
  '23514', null,
  'scheduler_heartbeat: a second row cannot exist');

-- ---------------------------------------------------------------------------
-- anon and authenticated: neither the table nor the function, through the Data API.
-- ---------------------------------------------------------------------------
set local role anon;
set local request.jwt.claims to '{"role": "anon"}';
select throws_ok($$ select * from public.scheduler_heartbeat $$, '42501', null, 'anon cannot read scheduler_heartbeat');
select throws_ok($$ select public.record_scheduler_tick(now()) $$, '42501', null, 'anon cannot record a tick');
reset role;

set local role authenticated;
set local request.jwt.claims to '{"role": "authenticated", "sub": "c5300001-0000-4000-8000-000000000001"}';
select throws_ok($$ select * from public.scheduler_heartbeat $$, '42501', null, 'a signed-in user cannot read scheduler_heartbeat');
select throws_ok($$ select public.record_scheduler_tick(now()) $$, '42501', null, 'a signed-in user cannot record a tick');
select throws_ok(
  $$ update public.scheduler_heartbeat set last_tick_started_at = now() $$,
  '42501', null,
  'a signed-in user cannot move the heartbeat');
reset role;

select * from finish();
rollback;
