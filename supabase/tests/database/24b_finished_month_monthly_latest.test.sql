-- A finished month beside a first sync's daily amounts in the monthly trend rollup
-- (usage_snapshot_monthly_latest, last 20261201200000_backfilled_past_days.sql, #732). An account
-- first synced in a month's first 3 days stores what its month to date gained on each day of the
-- month before (daily amounts, #706). A later sync in those 3 days states that month's final total
-- on its last day (a finished month: a period of the whole month, read once it ended), in place of
-- the last day's daily amount. The month then holds daily amounts from the 1st to the 30th and the
-- finished month on the 31st, and the function returns both: the month to date the daily amounts
-- make through the 30th, and the finished month as stored. The monthly trend plots the newer of
-- the two, the finished month (src/lib/adapters/github/index.test.ts). With a day missing among the
-- daily amounts, the first day's daily amount comes back alone beside the finished month. The
-- function's other cases are in 24_usage_snapshot_monthly_latest.test.sql.
begin;

create extension if not exists pgtap with schema extensions;

select plan(2);

-- Fixtures as postgres: a member, one workspace with one account.
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('b7320001-0000-4000-8000-000000000000', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'finished-month-member@example.com', '{"user_name": "finished-month-member"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values ('b73200a0-0000-4000-8000-000000000000', 'Finished month team', 'b7320001-0000-4000-8000-000000000000');

insert into public.workspace_members (workspace_id, user_id, role)
values ('b73200a0-0000-4000-8000-000000000000', 'b7320001-0000-4000-8000-000000000000', 'viewer')
on conflict do nothing;

insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
values ('b73200c0-0000-4000-8000-000000000000', 'b73200a0-0000-4000-8000-000000000000', 'fake', 'active',
        'Finished month connection', 3600);

insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind)
values ('b73200e1-0000-4000-8000-000000000000', 'b73200a0-0000-4000-8000-000000000000',
        'b73200c0-0000-4000-8000-000000000000', 'ext-finished-month', 'Finished month account', 'team');

-- First read at 08:00 on 2026-11-02: what each spend metric's month to date gained on each day of
-- October to the 30th, $1.00 a day, with 2026-10-15 missing for the other spend (daily amounts).
-- A sync at 08:00 on 2026-11-03 stated October's final totals on the 31st, with the late usage,
-- in place of that day's daily amounts.
insert into public.usage_snapshots (workspace_id, connection_id, external_account_id, metric_key, kind, label,
  snapshot_date, amount_minor, currency, period_start, period_end, retrieved_at, provenance_source)
select 'b73200a0-0000-4000-8000-000000000000', 'b73200c0-0000-4000-8000-000000000000', 'b73200e1-0000-4000-8000-000000000000',
  m.metric_key, 'verified_spend', m.label, d::date, 100, 'USD',
  d::timestamp at time zone 'UTC', (d::date + 1)::timestamp at time zone 'UTC', '2026-11-02T08:00:00Z', 'provider_api'
from (values ('fake.spend.month', 'Spend this month'), ('fake.spend.other', 'Other spend')) as m(metric_key, label)
cross join generate_series('2026-10-01'::date, '2026-10-30'::date, '1 day') d
where not (m.metric_key = 'fake.spend.other' and d = '2026-10-15');

insert into public.usage_snapshots (workspace_id, connection_id, external_account_id, metric_key, kind, label,
  snapshot_date, amount_minor, currency, period_start, period_end, retrieved_at, provenance_source)
select 'b73200a0-0000-4000-8000-000000000000', 'b73200c0-0000-4000-8000-000000000000', 'b73200e1-0000-4000-8000-000000000000',
  m.metric_key, 'verified_spend', m.label, '2026-10-31', m.amount_minor, 'USD',
  '2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-03T08:00:00Z', 'provider_api'
from (values ('fake.spend.month', 'Spend this month', 3150), ('fake.spend.other', 'Other spend', 2950)) as m(metric_key, label, amount_minor);

set local role authenticated;
set local request.jwt.claims to '{"sub": "b7320001-0000-4000-8000-000000000000", "role": "authenticated"}';

select results_eq(
  $$
    select l.snapshot_date, l.period_start, l.period_end, l.amount_minor, l.retrieved_at
    from public.usage_snapshot_monthly_latest('b73200a0-0000-4000-8000-000000000000', '2026-10-01') l
    where l.metric_key = 'fake.spend.month'
    order by 1
  $$,
  $$
    values
      ('2026-10-30'::date, '2026-10-01T00:00:00Z'::timestamptz, '2026-10-31T00:00:00Z'::timestamptz, 3000::bigint, '2026-11-02T08:00:00Z'::timestamptz),
      ('2026-10-31'::date, '2026-10-01T00:00:00Z'::timestamptz, '2026-11-01T00:00:00Z'::timestamptz, 3150::bigint, '2026-11-03T08:00:00Z'::timestamptz)
  $$,
  'usage_snapshot_monthly_latest: daily amounts from the 1st to the 30th and a finished month on the 31st return the month to date through the 30th and the finished month as stored');

select results_eq(
  $$
    select l.snapshot_date, l.period_start, l.period_end, l.amount_minor, l.retrieved_at
    from public.usage_snapshot_monthly_latest('b73200a0-0000-4000-8000-000000000000', '2026-10-01') l
    where l.metric_key = 'fake.spend.other'
    order by 1
  $$,
  $$
    values
      ('2026-10-01'::date, '2026-10-01T00:00:00Z'::timestamptz, '2026-10-02T00:00:00Z'::timestamptz, 100::bigint, '2026-11-02T08:00:00Z'::timestamptz),
      ('2026-10-31'::date, '2026-10-01T00:00:00Z'::timestamptz, '2026-11-01T00:00:00Z'::timestamptz, 2950::bigint, '2026-11-03T08:00:00Z'::timestamptz)
  $$,
  'usage_snapshot_monthly_latest: with a day missing among the daily amounts, the first day''s daily amount comes back alone beside the finished month');

select * from finish();
rollback;
