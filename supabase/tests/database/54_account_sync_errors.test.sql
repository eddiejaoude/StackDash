-- An account that cannot be read no longer stops its connection (20261202161000_account_sync_errors.sql,
-- #761): external_accounts gains last_error_code, last_error_reference, and not_covered_since,
-- nullable, which members read and nobody writes through the Data API. mark_accounts_not_covered
-- marks the connection's accounts a reconnect's grant did not list, as of the grant, keeps the time
-- of an account already marked, never touches another connection's accounts, and is the service
-- role's alone. list_webhook_targets then leaves a marked account out of the targets of a delivery
-- naming it, and still matches its connection by installation. Rows are seeded as postgres (the
-- migration owner, which bypasses RLS), and the rollback removes them.
begin;

create extension if not exists pgtap with schema extensions;

select plan(20);

insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('c5400001-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'account-sync-errors-owner@example.com', '{"user_name": "account-sync-errors-owner"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values ('c5400002-0000-4000-8000-000000000001', 'Account errors team', 'c5400001-0000-4000-8000-000000000001');

insert into public.workspace_members (workspace_id, user_id, role)
values ('c5400002-0000-4000-8000-000000000001', 'c5400001-0000-4000-8000-000000000001', 'owner');

-- The connection a reconnect regrants, under an installation, and another one with an account of
-- the same external id.
insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds, external_installation_id)
values
  ('c5400003-0000-4000-8000-000000000001', 'c5400002-0000-4000-8000-000000000001', 'fake', 'active', 'Regranted', 3600, 'inst-regranted'),
  ('c5400003-0000-4000-8000-000000000002', 'c5400002-0000-4000-8000-000000000001', 'fake', 'active', 'Other', 3600, null);

insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind, not_covered_since)
values
  ('c5400005-0000-4000-8000-000000000001', 'c5400002-0000-4000-8000-000000000001', 'c5400003-0000-4000-8000-000000000001',
   'acct-listed', 'Listed', 'team', null),
  ('c5400005-0000-4000-8000-000000000002', 'c5400002-0000-4000-8000-000000000001', 'c5400003-0000-4000-8000-000000000001',
   'acct-dropped', 'Dropped', 'team', null),
  ('c5400005-0000-4000-8000-000000000003', 'c5400002-0000-4000-8000-000000000001', 'c5400003-0000-4000-8000-000000000001',
   'acct-dropped-earlier', 'Dropped earlier', 'team', '2026-11-01T00:00:00Z'),
  ('c5400005-0000-4000-8000-000000000004', 'c5400002-0000-4000-8000-000000000001', 'c5400003-0000-4000-8000-000000000002',
   'acct-dropped', 'Dropped elsewhere', 'team', null);

-- ---------------------------------------------------------------------------
-- The columns, and who may touch them.
-- ---------------------------------------------------------------------------
select col_type_is('public', 'external_accounts', 'last_error_code', 'text',
  'external_accounts.last_error_code: text');
select col_type_is('public', 'external_accounts', 'last_error_reference', 'text',
  'external_accounts.last_error_reference: text');
select col_type_is('public', 'external_accounts', 'not_covered_since', 'timestamp with time zone',
  'external_accounts.not_covered_since: a timestamptz');
select col_is_null('public', 'external_accounts', 'last_error_code',
  'external_accounts.last_error_code: nullable, null while the latest read completed');
select col_is_null('public', 'external_accounts', 'last_error_reference',
  'external_accounts.last_error_reference: nullable');
select col_is_null('public', 'external_accounts', 'not_covered_since',
  'external_accounts.not_covered_since: nullable, null while the grant covers the account');
select ok(
  (select bool_and(
     has_column_privilege('authenticated', 'public.external_accounts', name, 'select')
     and not has_column_privilege('authenticated', 'public.external_accounts', name, 'update')
     and not has_column_privilege('authenticated', 'public.external_accounts', name, 'insert')
     and not has_column_privilege('anon', 'public.external_accounts', name, 'select'))
   from unnest(array['last_error_code', 'last_error_reference', 'not_covered_since']) as name),
  'external_accounts: members read the three columns, nobody writes them through the Data API, and anon cannot read them');

-- ---------------------------------------------------------------------------
-- mark_accounts_not_covered: security invoker, empty search_path, service role only.
-- ---------------------------------------------------------------------------
select ok(
  (select not p.prosecdef and coalesce(p.proconfig && array['search_path=""', 'search_path='], false)
   from pg_catalog.pg_proc p where p.oid = 'public.mark_accounts_not_covered(uuid, uuid, text[], timestamptz)'::regprocedure),
  'mark_accounts_not_covered: security invoker with an empty search_path');
select ok(
  has_function_privilege('service_role', 'public.mark_accounts_not_covered(uuid, uuid, text[], timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'public.mark_accounts_not_covered(uuid, uuid, text[], timestamptz)', 'execute')
  and not has_function_privilege('anon', 'public.mark_accounts_not_covered(uuid, uuid, text[], timestamptz)', 'execute'),
  'mark_accounts_not_covered: only the service role may execute it');

-- ---------------------------------------------------------------------------
-- A reconnect whose grant lists one of the connection's three accounts.
-- ---------------------------------------------------------------------------
select is(
  public.mark_accounts_not_covered('c5400002-0000-4000-8000-000000000001', 'c5400003-0000-4000-8000-000000000001',
    array['acct-listed'], '2026-12-02T18:00:00Z'),
  1,
  'mark_accounts_not_covered: marks the one account the grant left out that was still covered');
select is(
  (select not_covered_since from public.external_accounts where id = 'c5400005-0000-4000-8000-000000000001'),
  null::timestamptz,
  'mark_accounts_not_covered: an account the grant lists stays covered');
select is(
  (select not_covered_since from public.external_accounts where id = 'c5400005-0000-4000-8000-000000000002'),
  '2026-12-02T18:00:00Z'::timestamptz,
  'mark_accounts_not_covered: an account the grant left out is not covered as of the grant');
select is(
  (select not_covered_since from public.external_accounts where id = 'c5400005-0000-4000-8000-000000000003'),
  '2026-11-01T00:00:00Z'::timestamptz,
  'mark_accounts_not_covered: an account already marked keeps when it was first found not covered');
select is(
  (select not_covered_since from public.external_accounts where id = 'c5400005-0000-4000-8000-000000000004'),
  null::timestamptz,
  'mark_accounts_not_covered: another connection''s account with the same external id is left alone');

-- ---------------------------------------------------------------------------
-- A grant that lists no account, and a call missing an argument.
-- ---------------------------------------------------------------------------
select is(
  public.mark_accounts_not_covered('c5400002-0000-4000-8000-000000000001', 'c5400003-0000-4000-8000-000000000001',
    array[]::text[], '2026-12-02T19:00:00Z'),
  1,
  'mark_accounts_not_covered: a grant that lists no account marks every account still covered');
select is(
  (select not_covered_since from public.external_accounts where id = 'c5400005-0000-4000-8000-000000000001'),
  '2026-12-02T19:00:00Z'::timestamptz,
  'mark_accounts_not_covered: the last covered account is marked as of that grant');
select throws_ok(
  $$ select public.mark_accounts_not_covered('c5400002-0000-4000-8000-000000000001', 'c5400003-0000-4000-8000-000000000001', null, now()) $$,
  '22023'::char(5), null::text,
  'mark_accounts_not_covered: refuses a call without the listed ids rather than quietly marking nothing');

-- ---------------------------------------------------------------------------
-- list_webhook_targets: a delivery naming an account reaches it only where the grant covers it.
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select connection_id, account_id from public.list_webhook_targets('fake', 'acct-dropped') $$,
  $$ values ('c5400003-0000-4000-8000-000000000002'::uuid, 'c5400005-0000-4000-8000-000000000004'::uuid) $$,
  'list_webhook_targets: an account the grant no longer covers is no target, and another connection''s covered account with that id still is');
select is_empty(
  $$ select * from public.list_webhook_targets('fake', 'acct-dropped-earlier') $$,
  'list_webhook_targets: events or an uninstall naming only a not covered account reach no connection');
select results_eq(
  $$ select connection_id, account_id from public.list_webhook_targets('fake', p_installation_id => 'inst-regranted') $$,
  $$ values ('c5400003-0000-4000-8000-000000000001'::uuid, null::uuid) $$,
  'list_webhook_targets: an uninstall naming the installation still reaches its connection, whatever its accounts'' coverage');

select * from finish();

rollback;
