-- The monthly trend's rows in one call (20261202130000_usage_snapshot_monthly_latest_rows.sql,
-- #673): usage_snapshot_monthly_latest_rows returns usage_snapshot_monthly_latest's newest p_limit
-- rows, by snapshot_date and then id, as one array of whole rows in one row, with complete false
-- only when it left a row out. Just under, at, and over the dashboard's 10,000 row cap, a limit
-- outside 1 to 10,000, an empty read, and a non-member, who reads an empty array.
begin;

create extension if not exists pgtap with schema extensions;

select plan(15);

-- Fixtures as postgres: a member and an outsider, one workspace with one account.
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('b6730001-0000-4000-8000-000000000000', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'monthly-rows-member@example.com', '{"user_name": "monthly-rows-member"}', '{"provider": "github", "providers": ["github"]}', now(), now()),
  ('b6730002-0000-4000-8000-000000000000', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'monthly-rows-outsider@example.com', '{"user_name": "monthly-rows-outsider"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values ('b67300a0-0000-4000-8000-000000000000', 'Monthly rows team', 'b6730001-0000-4000-8000-000000000000');

insert into public.workspace_members (workspace_id, user_id, role)
values ('b67300a0-0000-4000-8000-000000000000', 'b6730001-0000-4000-8000-000000000000', 'viewer')
on conflict do nothing;

insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
values ('b67300c0-0000-4000-8000-000000000000', 'b67300a0-0000-4000-8000-000000000000', 'fake', 'active',
        'Monthly rows connection', 3600);

insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind)
values ('b67300e1-0000-4000-8000-000000000000', 'b67300a0-0000-4000-8000-000000000000',
        'b67300c0-0000-4000-8000-000000000000', 'ext-monthly-rows', 'Wide account', 'team');

-- Metrics p_from to p_to, one row each on p_day, read that day: every metric is its own group, so
-- usage_snapshot_monthly_latest returns one row per row inserted.
create function pg_temp.metric_rows(p_from int, p_to int, p_day date) returns void language sql as $$
  insert into public.usage_snapshots (workspace_id, connection_id, external_account_id, metric_key, kind, label,
    snapshot_date, value, unit, point_at, retrieved_at, provenance_source)
  select 'b67300a0-0000-4000-8000-000000000000', 'b67300c0-0000-4000-8000-000000000000',
    'b67300e1-0000-4000-8000-000000000000', format('fake.metric_%s.count', lpad(i::text, 5, '0')), 'usage',
    format('Metric %s', i), p_day, i, 'requests', p_day::timestamp at time zone 'UTC', p_day::timestamp at time zone 'UTC',
    'provider_api'
  from generate_series(p_from, p_to) i;
$$;

-- What the member reads: how many rows, whether that is all, and the dates of the first and last.
create function pg_temp.read_summary(p_since date, p_limit int)
returns table (row_count int, complete boolean, first_day date, last_day date)
language sql as $$
  select cardinality(r.rows), r.complete, (r.rows[1]).snapshot_date, (r.rows[cardinality(r.rows)]).snapshot_date
  from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', p_since, p_limit) r;
$$;

-- 9,999 rows: 5,000 on 2026-11-02 and 4,999 on 2026-10-15.
select pg_temp.metric_rows(0, 4999, '2026-11-02');
select pg_temp.metric_rows(5000, 9998, '2026-10-15');

-- ---------------------------------------------------------------------------
-- Shape: security invoker with an empty search_path, members only.
-- ---------------------------------------------------------------------------
select is_empty(
  $$
    select p.oid::regprocedure::text || ': ' || v.problem
    from pg_catalog.pg_proc p
    cross join lateral (
      values
        (case when p.prosecdef then 'security definer' end),
        (case when not coalesce(p.proconfig && array['search_path=""', 'search_path='], false) then 'search_path not empty' end),
        (case when has_function_privilege('anon', p.oid, 'execute') then 'executable by anon' end),
        (case when has_function_privilege('service_role', p.oid, 'execute') then 'executable by service_role' end),
        (case when not has_function_privilege('authenticated', p.oid, 'execute') then 'not executable by authenticated' end)
    ) as v(problem)
    where p.oid = 'public.usage_snapshot_monthly_latest_rows(uuid, date, integer)'::regprocedure
      and v.problem is not null
  $$,
  'usage_snapshot_monthly_latest_rows: security invoker, empty search_path, executable by authenticated only');

set local role authenticated;
set local request.jwt.claims to '{"sub": "b6730001-0000-4000-8000-000000000000", "role": "authenticated"}';

-- ---------------------------------------------------------------------------
-- Just under, at, and over the 10,000 row cap.
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select * from pg_temp.read_summary('2025-11-01', 10000) $$,
  $$ values (9999, true, '2026-11-02'::date, '2026-10-15'::date) $$,
  'usage_snapshot_monthly_latest_rows: 9,999 rows under a limit of 10,000 come back newest first, complete');

reset role;
select pg_temp.metric_rows(9999, 9999, '2026-09-20');
set local role authenticated;

select results_eq(
  $$ select * from pg_temp.read_summary('2025-11-01', 10000) $$,
  $$ values (10000, true, '2026-11-02'::date, '2026-09-20'::date) $$,
  'usage_snapshot_monthly_latest_rows: exactly 10,000 rows at a limit of 10,000 are complete, the oldest included');

reset role;
select pg_temp.metric_rows(10000, 10000, '2026-08-10');
set local role authenticated;

select results_eq(
  $$ select * from pg_temp.read_summary('2025-11-01', 10000) $$,
  $$ values (10000, false, '2026-11-02'::date, '2026-09-20'::date) $$,
  'usage_snapshot_monthly_latest_rows: over 10,000 rows it returns the newest 10,000 and says the read is not complete');

select results_eq(
  $$ select * from pg_temp.read_summary('2025-11-01', 1) $$,
  $$ values (1, false, '2026-11-02'::date, '2026-11-02'::date) $$,
  'usage_snapshot_monthly_latest_rows: a limit of 1 returns the newest row and says more remain');

-- ---------------------------------------------------------------------------
-- The rows are usage_snapshot_monthly_latest's, whole, in the order the pages read them.
-- ---------------------------------------------------------------------------
select is(
  (
    select array_agg(r.id order by r.ordinality)
    from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2025-11-01', 10000) f
    cross join lateral unnest(f.rows) with ordinality r
  ),
  (
    select array_agg(l.id order by l.snapshot_date desc, l.id)
    from (
      select m.id, m.snapshot_date
      from public.usage_snapshot_monthly_latest('b67300a0-0000-4000-8000-000000000000', '2025-11-01') m
      order by m.snapshot_date desc, m.id
      limit 10000
    ) l
  ),
  'usage_snapshot_monthly_latest_rows: usage_snapshot_monthly_latest''s rows by snapshot_date, newest first, then id');

select results_eq(
  $$
    select r.*
    from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2026-10-01', 3) f
    cross join lateral unnest(f.rows) with ordinality r
    order by r.ordinality
  $$,
  $$
    select m.*, row_number() over (order by m.snapshot_date desc, m.id)
    from public.usage_snapshot_monthly_latest('b67300a0-0000-4000-8000-000000000000', '2026-10-01') m
    order by m.snapshot_date desc, m.id
    limit 3
  $$,
  'usage_snapshot_monthly_latest_rows: each row comes back whole, with every column');

-- A whole month of daily amounts, which usage_snapshot_monthly_latest returns as one row it builds
-- (the month to date, 20261201200000_backfilled_past_days.sql) and not as a stored row: the array
-- holds that built row, so its sum would be lost if the rows were read again from the table by id.
reset role;
insert into public.usage_snapshots (workspace_id, connection_id, external_account_id, metric_key, kind, label,
  snapshot_date, amount_minor, currency, period_start, period_end, retrieved_at, provenance_source)
select 'b67300a0-0000-4000-8000-000000000000', 'b67300c0-0000-4000-8000-000000000000',
  'b67300e1-0000-4000-8000-000000000000', 'fake.spend.month', 'verified_spend', 'Spend this month', d::date, 100, 'USD',
  d::timestamp at time zone 'UTC', (d::date + 1)::timestamp at time zone 'UTC', '2026-11-02T09:00:00Z', 'provider_api'
from generate_series('2026-10-01'::date, '2026-10-31'::date, '1 day') d;
set local role authenticated;

select results_eq(
  $$
    select r.*
    from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2026-10-01', 10000) f
    cross join lateral unnest(f.rows) r
    where r.metric_key = 'fake.spend.month'
  $$,
  $$
    select m.*
    from public.usage_snapshot_monthly_latest('b67300a0-0000-4000-8000-000000000000', '2026-10-01') m
    where m.metric_key = 'fake.spend.month' and m.amount_minor = 3100
      and m.period_start = '2026-10-01T00:00:00Z'
  $$,
  'usage_snapshot_monthly_latest_rows: a month of daily amounts comes back as usage_snapshot_monthly_latest''s summed row');

-- ---------------------------------------------------------------------------
-- Limits, an empty read, and readers.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select * from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2025-11-01', 0) $$,
  '22023', 'p_limit must be between 1 and 10000',
  'usage_snapshot_monthly_latest_rows: a limit of 0 is refused');

select throws_ok(
  $$ select * from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2025-11-01', 10001) $$,
  '22023', 'p_limit must be between 1 and 10000',
  'usage_snapshot_monthly_latest_rows: a limit over 10,000 is refused');

select throws_ok(
  $$ select * from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2025-11-01', null) $$,
  '22023', 'p_limit must be between 1 and 10000',
  'usage_snapshot_monthly_latest_rows: a null limit is refused');

select results_eq(
  $$ select cardinality(r.rows), r.rows is null, r.complete from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2026-11-03', 10000) r $$,
  $$ values (0, false, true) $$,
  'usage_snapshot_monthly_latest_rows: no row from p_since returns one row with an empty array, not null, complete');

set local request.jwt.claims to '{"sub": "b6730002-0000-4000-8000-000000000000", "role": "authenticated"}';

select results_eq(
  $$ select cardinality(r.rows), r.complete from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2025-11-01', 10000) r $$,
  $$ values (0, true) $$,
  'usage_snapshot_monthly_latest_rows: a non-member reads an empty array');

reset role;
reset request.jwt.claims;

set local role anon;
select throws_ok(
  $$ select * from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2025-11-01', 10000) $$,
  '42501'::char(5), null::text,
  'usage_snapshot_monthly_latest_rows: anon cannot call it');
reset role;

set local role service_role;
select throws_ok(
  $$ select * from public.usage_snapshot_monthly_latest_rows('b67300a0-0000-4000-8000-000000000000', '2025-11-01', 10000) $$,
  '42501'::char(5), null::text,
  'usage_snapshot_monthly_latest_rows: the service role cannot call it');
reset role;

select * from finish();
rollback;
