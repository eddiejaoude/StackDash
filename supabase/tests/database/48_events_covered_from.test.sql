-- Events covered from (20261202120000_events_covered_from.sql, #724): external_accounts gains a
-- nullable events_covered_from date that members read and nobody writes through the Data API, and
-- an events_history_legacy flag, read and protected the same way, that the migration sets for every
-- account already first synced when it runs and leaves false for every other and every later one.
-- headline_first_readings returns each connection's events_from: once every account passed in is
-- covered on or before the day, the latest of their events_covered_from, or the first live reading
-- when that is earlier; otherwise the first live reading. A connection covered by then has a row
-- even when its first live reading came later; a coverage date after the day counts for nothing;
-- snapshot_date stays the first live reading.
begin;

create extension if not exists pgtap with schema extensions;

select plan(25);

-- Fixtures as postgres: a viewer of workspace W and an outsider who owns W2.
-- W: C1 with X1 (covered from 2026-09-08, read live from 2026-11-09) and X2 (not covered, read live
-- from 2026-10-01); C2 with X3 (covered from 2026-09-08, read live only from 2026-11-11); C3 with X4
-- (covered from 2026-11-10, read live from 2026-11-10); C4 with X5 (read live from 2026-09-01,
-- covered only from 2026-10-20); C5 with X6 (neither); C7 with X8 (covered from 2026-09-08) and X9
-- (covered from 2026-10-15), neither read live. W2: C6 with X7 (covered from 2026-09-08).
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('e7240001-0000-4000-8000-000000000000', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'covered-viewer@example.com', '{"user_name": "covered-viewer"}', '{"provider": "github", "providers": ["github"]}', now(), now()),
  ('e7240002-0000-4000-8000-000000000000', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'covered-outsider@example.com', '{"user_name": "covered-outsider"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values
  ('e72400a0-0000-4000-8000-000000000000', 'Covered team', 'e7240001-0000-4000-8000-000000000000'),
  ('e72400b0-0000-4000-8000-000000000000', 'Other covered team', 'e7240002-0000-4000-8000-000000000000');

insert into public.workspace_members (workspace_id, user_id, role)
values
  ('e72400a0-0000-4000-8000-000000000000', 'e7240001-0000-4000-8000-000000000000', 'viewer'),
  ('e72400b0-0000-4000-8000-000000000000', 'e7240002-0000-4000-8000-000000000000', 'owner');

insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
values
  ('e72400c1-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'fake', 'active', 'Covered C1', 3600),
  ('e72400c2-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'fake', 'active', 'Covered C2', 3600),
  ('e72400c3-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'fake', 'active', 'Covered C3', 3600),
  ('e72400c4-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'fake', 'active', 'Covered C4', 3600),
  ('e72400c5-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'fake', 'active', 'Covered C5', 3600),
  ('e72400c6-0000-4000-8000-000000000000', 'e72400b0-0000-4000-8000-000000000000', 'fake', 'active', 'Covered C6', 3600),
  ('e72400c7-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'fake', 'active', 'Covered C7', 3600);

insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind, events_covered_from)
values
  ('e72400e1-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c1-0000-4000-8000-000000000000', 'x1', 'X1', 'team', '2026-09-08'),
  ('e72400e2-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c1-0000-4000-8000-000000000000', 'x2', 'X2', 'team', null),
  ('e72400e3-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c2-0000-4000-8000-000000000000', 'x3', 'X3', 'team', '2026-09-08'),
  ('e72400e4-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c3-0000-4000-8000-000000000000', 'x4', 'X4', 'team', '2026-11-10'),
  ('e72400e5-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c4-0000-4000-8000-000000000000', 'x5', 'X5', 'team', '2026-10-20'),
  ('e72400e6-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c5-0000-4000-8000-000000000000', 'x6', 'X6', 'team', null),
  ('e72400e7-0000-4000-8000-000000000000', 'e72400b0-0000-4000-8000-000000000000', 'e72400c6-0000-4000-8000-000000000000', 'x7', 'X7', 'team', '2026-09-08'),
  ('e72400e8-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c7-0000-4000-8000-000000000000', 'x8', 'X8', 'team', '2026-09-08'),
  ('e72400e9-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c7-0000-4000-8000-000000000000', 'x9', 'X9', 'team', '2026-10-15');

-- Live readings: each stored on the UTC day it was read.
insert into public.usage_snapshots (workspace_id, connection_id, external_account_id, metric_key, kind, label,
  snapshot_date, value, unit, point_at, retrieved_at, provenance_source)
select v.workspace_id::uuid, v.connection_id::uuid, v.account_id::uuid, 'fake.requests.count', 'usage', 'Requests',
  v.day::date, 1, 'requests', v.day::timestamptz, v.day::timestamptz, 'provider_api'
from (values
  ('e72400a0-0000-4000-8000-000000000000', 'e72400c1-0000-4000-8000-000000000000', 'e72400e1-0000-4000-8000-000000000000', '2026-11-09'),
  ('e72400a0-0000-4000-8000-000000000000', 'e72400c1-0000-4000-8000-000000000000', 'e72400e2-0000-4000-8000-000000000000', '2026-10-01'),
  ('e72400a0-0000-4000-8000-000000000000', 'e72400c2-0000-4000-8000-000000000000', 'e72400e3-0000-4000-8000-000000000000', '2026-11-11'),
  ('e72400a0-0000-4000-8000-000000000000', 'e72400c3-0000-4000-8000-000000000000', 'e72400e4-0000-4000-8000-000000000000', '2026-11-10'),
  ('e72400a0-0000-4000-8000-000000000000', 'e72400c4-0000-4000-8000-000000000000', 'e72400e5-0000-4000-8000-000000000000', '2026-09-01'),
  ('e72400b0-0000-4000-8000-000000000000', 'e72400c6-0000-4000-8000-000000000000', 'e72400e7-0000-4000-8000-000000000000', '2026-11-09')
) as v (workspace_id, connection_id, account_id, day);

-- X1 and X5 had completed a first sync; the rest had not.
update public.external_accounts set first_synced_at = '2026-09-01T10:00:00Z'
where id in ('e72400e1-0000-4000-8000-000000000000', 'e72400e5-0000-4000-8000-000000000000');

-- The migration ran before these fixtures existed, so its events_history_legacy statements run
-- again on them, as postgres, as if they stood before it: the column is dropped in this
-- transaction, and the statements the Supabase CLI recorded for the migration whose SQL names it,
-- not counting comment lines (the CLI keeps the migration's header with its first statement), run
-- in their order. This breaks if a later migration makes something depend on the column; replay
-- that migration's statements too then. The replay expects exactly three statements, in this order:
-- the alter table that adds the column, the comment on column, and the update that sets it. Fewer,
-- more, or different ones (a squash that folds this migration into another, a `supabase migration
-- repair`, or a migration applied by hand rather than by the CLI) raise "events coverage replay"
-- before any test runs. After a squash, replace the replay with the three statements written out
-- here, copied from the migration, rather than reading them from schema_migrations.
alter table public.external_accounts drop column events_history_legacy;
do $$
declare
  v_statements text[];
  v_kinds text[];
  v_statement text;
begin
  select coalesce(array_agg(u.statement order by u.position), '{}'),
    coalesce(array_agg(substring(lower(btrim(regexp_replace(u.statement, '^\s*--.*$', '', 'gn'))) from
      '^(alter table|comment on column|update)') order by u.position), '{}')
  into v_statements, v_kinds
  from supabase_migrations.schema_migrations m
  cross join lateral unnest(m.statements) with ordinality as u (statement, position)
  where m.version = '20261202120000'
    and regexp_replace(u.statement, '^\s*--.*$', '', 'gn') like '%events_history_legacy%';

  if v_kinds is distinct from array['alter table', 'comment on column', 'update'] then
    raise exception 'events coverage replay: expected the alter table, comment on column and update statements recorded for migration 20261202120000 in supabase_migrations.schema_migrations, found % statement(s) starting %',
      cardinality(v_statements), v_kinds::text
      using hint = 'The migration was squashed, repaired, or applied by hand. See the comment above this block.';
  end if;

  foreach v_statement in array v_statements loop
    execute v_statement;
  end loop;
end;
$$;

-- X10 on C5, added after the migration and first synced since.
insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind, first_synced_at)
values ('e72400ea-0000-4000-8000-000000000000', 'e72400a0-0000-4000-8000-000000000000', 'e72400c5-0000-4000-8000-000000000000',
  'x10', 'X10', 'team', '2026-12-03T10:00:00Z');

-- ---------------------------------------------------------------------------
-- The column and who may touch it; the function's shape after it was created again.
-- ---------------------------------------------------------------------------
select col_type_is('public', 'external_accounts', 'events_covered_from', 'date', 'external_accounts.events_covered_from: a date');
select col_is_null('public', 'external_accounts', 'events_covered_from', 'external_accounts.events_covered_from: nullable, null until covered');
select ok(
  has_column_privilege('authenticated', 'public.external_accounts', 'events_covered_from', 'select')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'events_covered_from', 'update')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'events_covered_from', 'insert')
  and not has_column_privilege('anon', 'public.external_accounts', 'events_covered_from', 'select'),
  'external_accounts.events_covered_from: members read it; the Data API cannot write it, and anon cannot read it');

select col_type_is('public', 'external_accounts', 'events_history_legacy', 'boolean', 'external_accounts.events_history_legacy: a boolean');
select col_not_null('public', 'external_accounts', 'events_history_legacy', 'external_accounts.events_history_legacy: never null');
select col_default_is('public', 'external_accounts', 'events_history_legacy', 'false', 'external_accounts.events_history_legacy: false unless the migration set it');
select ok(
  has_column_privilege('authenticated', 'public.external_accounts', 'events_history_legacy', 'select')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'events_history_legacy', 'update')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'events_history_legacy', 'insert')
  and not has_column_privilege('anon', 'public.external_accounts', 'events_history_legacy', 'select'),
  'external_accounts.events_history_legacy: members read it; the Data API cannot write it, and anon cannot read it');

select results_eq(
  $$
    select id, events_history_legacy from public.external_accounts
    where id in ('e72400e1-0000-4000-8000-000000000000', 'e72400e2-0000-4000-8000-000000000000',
      'e72400e5-0000-4000-8000-000000000000', 'e72400e6-0000-4000-8000-000000000000')
    order by id
  $$,
  $$
    values
      ('e72400e1-0000-4000-8000-000000000000'::uuid, true),
      ('e72400e2-0000-4000-8000-000000000000'::uuid, false),
      ('e72400e5-0000-4000-8000-000000000000'::uuid, true),
      ('e72400e6-0000-4000-8000-000000000000'::uuid, false)
  $$,
  'events_history_legacy: the migration sets it for every account first synced by then, and leaves one never synced false');

select is(
  (select events_history_legacy from public.external_accounts where id = 'e72400ea-0000-4000-8000-000000000000'),
  false,
  'events_history_legacy: an account added after the migration stays false once first synced');

select is_empty(
  $$
    select v.problem
    from pg_catalog.pg_proc p
    cross join lateral (
      values
        (case when not p.prosecdef then 'security invoker' end),
        (case when not coalesce(p.proconfig && array['search_path=""', 'search_path='], false) then 'search_path not empty' end),
        (case when has_function_privilege('anon', p.oid, 'execute') then 'executable by anon' end),
        (case when has_function_privilege('service_role', p.oid, 'execute') then 'executable by service_role' end),
        (case when not has_function_privilege('authenticated', p.oid, 'execute') then 'not executable by authenticated' end)
    ) as v(problem)
    where p.oid = 'public.headline_first_readings(uuid, uuid[], date)'::regprocedure
      and v.problem is not null
  $$,
  'headline_first_readings: still security definer, empty search_path, executable by authenticated only');

set local role authenticated;
set local request.jwt.claims to '{"sub": "e7240001-0000-4000-8000-000000000000", "role": "authenticated"}';

-- ---------------------------------------------------------------------------
-- events_from: the latest coverage date once every account is covered, or the first live reading.
-- ---------------------------------------------------------------------------
select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e1-0000-4000-8000-000000000000', 'e72400e2-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  $$ values ('e72400c1-0000-4000-8000-000000000000'::uuid, '2026-10-01'::date, '2026-10-01'::date) $$,
  'headline_first_readings: an account not covered yet keeps its connection''s events on the first live reading, beside a covered one');

select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e2-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  $$ values ('e72400c1-0000-4000-8000-000000000000'::uuid, '2026-10-01'::date, '2026-10-01'::date) $$,
  'headline_first_readings: with the covered account out of view, events start at the first live reading');

select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e3-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  $$ values ('e72400c2-0000-4000-8000-000000000000'::uuid, null::date, '2026-09-08'::date) $$,
  'headline_first_readings: a connection covered by the day has a row with no first live reading yet');

select is_empty(
  $$
    select 1 from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e4-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  'headline_first_readings: a coverage date after the day counts for nothing');

select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e4-0000-4000-8000-000000000000']::uuid[], '2026-11-10')
  $$,
  $$ values ('e72400c3-0000-4000-8000-000000000000'::uuid, '2026-11-10'::date, '2026-11-10'::date) $$,
  'headline_first_readings: a coverage date on the day itself counts');

select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e5-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  $$ values ('e72400c4-0000-4000-8000-000000000000'::uuid, '2026-09-01'::date, '2026-09-01'::date) $$,
  'headline_first_readings: a first live reading before the coverage date stays where events start');

select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e8-0000-4000-8000-000000000000', 'e72400e9-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  $$ values ('e72400c7-0000-4000-8000-000000000000'::uuid, null::date, '2026-10-15'::date) $$,
  'headline_first_readings: with every account covered, events start at the latest of their coverage dates');

select is_empty(
  $$
    select 1 from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e8-0000-4000-8000-000000000000', 'e72400e9-0000-4000-8000-000000000000']::uuid[], '2026-10-14')
  $$,
  'headline_first_readings: an account covered only after the day leaves its connection uncovered, however early another is');

select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000', array[
      'e72400e1-0000-4000-8000-000000000000', 'e72400e2-0000-4000-8000-000000000000',
      'e72400e3-0000-4000-8000-000000000000', 'e72400e4-0000-4000-8000-000000000000',
      'e72400e5-0000-4000-8000-000000000000', 'e72400e6-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
    order by connection_id
  $$,
  $$
    values
      ('e72400c1-0000-4000-8000-000000000000'::uuid, '2026-10-01'::date, '2026-10-01'::date),
      ('e72400c2-0000-4000-8000-000000000000'::uuid, null::date, '2026-09-08'::date),
      ('e72400c4-0000-4000-8000-000000000000'::uuid, '2026-09-01'::date, '2026-09-01'::date)
  $$,
  'headline_first_readings: many connections in one call; none for one with neither a reading nor coverage by then');

select is_empty(
  $$
    select 1 from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e6-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  'headline_first_readings: a connection with neither a live reading nor coverage reads nothing');

-- ---------------------------------------------------------------------------
-- Non-members read nothing; the outsider reads its own workspace.
-- ---------------------------------------------------------------------------
select is_empty(
  $$
    select 1 from public.headline_first_readings('e72400b0-0000-4000-8000-000000000000',
      array['e72400e7-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  'headline_first_readings: a viewer of another workspace reads none of its coverage');

select is_empty(
  $$
    select 1 from public.headline_first_readings('e72400a0-0000-4000-8000-000000000000',
      array['e72400e7-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  'headline_first_readings: an account of another workspace passed for this one reads nothing');

set local request.jwt.claims to '{"sub": "e7240002-0000-4000-8000-000000000000", "role": "authenticated"}';

select results_eq(
  $$
    select connection_id, snapshot_date, events_from
    from public.headline_first_readings('e72400b0-0000-4000-8000-000000000000',
      array['e72400e7-0000-4000-8000-000000000000']::uuid[], '2026-11-09')
  $$,
  $$ values ('e72400c6-0000-4000-8000-000000000000'::uuid, '2026-11-09'::date, '2026-09-08'::date) $$,
  'headline_first_readings: the outsider reads its own workspace''s coverage');

select throws_ok(
  $$ update public.external_accounts set events_history_legacy = true where id = 'e72400e7-0000-4000-8000-000000000000' $$,
  '42501'::char(5), null::text,
  'events_history_legacy: even an owner cannot write it through the Data API');

reset role;
reset request.jwt.claims;

set local role anon;
select throws_ok(
  $$ select public.headline_first_readings('e72400a0-0000-4000-8000-000000000000', array[]::uuid[], '2026-11-09') $$,
  '42501'::char(5), null::text,
  'headline_first_readings: anon still cannot call it');
reset role;

select * from finish();
rollback;
