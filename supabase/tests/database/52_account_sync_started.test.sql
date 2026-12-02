-- When a sync last started reading each account (20261202150100_account_sync_started.sql, #760):
-- external_accounts gains a nullable last_sync_started_at that members read and nobody writes
-- through the Data API, null for every account until the sync job writes it. Rows are seeded as
-- postgres (the migration owner, which bypasses RLS), and the rollback removes them.
begin;

create extension if not exists pgtap with schema extensions;

select plan(4);

insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('c5200001-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'account-sync-started-owner@example.com', '{"user_name": "account-sync-started-owner"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values ('c5200002-0000-4000-8000-000000000001', 'Read order team', 'c5200001-0000-4000-8000-000000000001');

insert into public.workspace_members (workspace_id, user_id, role)
values ('c5200002-0000-4000-8000-000000000001', 'c5200001-0000-4000-8000-000000000001', 'owner');

insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
values ('c5200003-0000-4000-8000-000000000001', 'c5200002-0000-4000-8000-000000000001', 'fake', 'active', 'Read order', 3600);

insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind)
values ('c5200005-0000-4000-8000-000000000001', 'c5200002-0000-4000-8000-000000000001', 'c5200003-0000-4000-8000-000000000001',
  'fake-acct-1', 'X1', 'team');

select col_type_is('public', 'external_accounts', 'last_sync_started_at', 'timestamp with time zone',
  'external_accounts.last_sync_started_at: a timestamptz');
select col_is_null('public', 'external_accounts', 'last_sync_started_at',
  'external_accounts.last_sync_started_at: nullable');
select is(
  (select last_sync_started_at from public.external_accounts where id = 'c5200005-0000-4000-8000-000000000001'),
  null::timestamptz,
  'external_accounts.last_sync_started_at: null for an account no sync has started, whatever wrote the row');
select ok(
  has_column_privilege('authenticated', 'public.external_accounts', 'last_sync_started_at', 'select')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'last_sync_started_at', 'update')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'last_sync_started_at', 'insert')
  and not has_column_privilege('anon', 'public.external_accounts', 'last_sync_started_at', 'select'),
  'external_accounts.last_sync_started_at: members read it, nobody writes it through the Data API, and anon cannot read it');

select * from finish();

rollback;
