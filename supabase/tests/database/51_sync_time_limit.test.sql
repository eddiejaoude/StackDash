-- A sync inside its tick's time limit (20261202150000_sync_time_limit.sql, #760):
-- external_accounts gains a nullable last_synced_at that members read and nobody writes through the
-- Data API, null for every account until the sync job writes it. A claim leaves started_at null, so
-- once a lease expires the claims tell a job its tick never started from one it started: a job
-- never started goes back to the queue with its attempt and is claimed again, its final attempt
-- included; a started `sync` is neither claimed again nor failed out but handed over by
-- claim_sync_overruns, longest expired first, with a fresh lease and its attempts and start kept,
-- once; a started job of any other kind is claimed again or failed out with lease_expired, as
-- before. claim_webhook_jobs keeps a never started webhook job's attempt the same way. Only the
-- service role reaches claim_sync_overruns. Rows are seeded as postgres (the migration owner,
-- which bypasses RLS). The claims reach every due job in the database, so every check filters to
-- these ids, which run and expire in 1970, ahead of anything else, and the rollback returns the
-- rest.
begin;

create extension if not exists pgtap with schema extensions;

select plan(22);

insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('c5100001-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'sync-time-limit-owner@example.com', '{"user_name": "sync-time-limit-owner"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values ('c5100002-0000-4000-8000-000000000001', 'Time limit team', 'c5100001-0000-4000-8000-000000000001');

insert into public.workspace_members (workspace_id, user_id, role)
values ('c5100002-0000-4000-8000-000000000001', 'c5100001-0000-4000-8000-000000000001', 'owner');

-- One connection per sync job: sync_jobs_one_open_sync_per_connection allows one open sync each.
insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
select ('c5100003-0000-4000-8000-00000000000' || n)::uuid, 'c5100002-0000-4000-8000-000000000001', 'fake', 'active',
  'Time limit C' || n, 3600
from generate_series(1, 6) as n;

insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind)
values ('c5100005-0000-4000-8000-000000000001', 'c5100002-0000-4000-8000-000000000001', 'c5100003-0000-4000-8000-000000000001',
  'fake-acct-1', 'X1', 'team');

-- ---------------------------------------------------------------------------
-- external_accounts.last_synced_at, and who may touch it.
-- ---------------------------------------------------------------------------
select col_type_is('public', 'external_accounts', 'last_synced_at', 'timestamp with time zone',
  'external_accounts.last_synced_at: a timestamptz');
select col_is_null('public', 'external_accounts', 'last_synced_at',
  'external_accounts.last_synced_at: nullable');
select is(
  (select last_synced_at from public.external_accounts where id = 'c5100005-0000-4000-8000-000000000001'),
  null::timestamptz,
  'external_accounts.last_synced_at: null for an account no sync has completed, whatever wrote the row');
select ok(
  has_column_privilege('authenticated', 'public.external_accounts', 'last_synced_at', 'select')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'last_synced_at', 'update')
  and not has_column_privilege('authenticated', 'public.external_accounts', 'last_synced_at', 'insert')
  and not has_column_privilege('anon', 'public.external_accounts', 'last_synced_at', 'select'),
  'external_accounts.last_synced_at: members read it, nobody writes it through the Data API, and anon cannot read it');

-- ---------------------------------------------------------------------------
-- claim_sync_overruns: security invoker, empty search_path, service role only.
-- ---------------------------------------------------------------------------
select ok(
  (select not p.prosecdef and coalesce(p.proconfig && array['search_path=""', 'search_path='], false)
   from pg_catalog.pg_proc p where p.oid = 'public.claim_sync_overruns(integer, integer)'::regprocedure),
  'claim_sync_overruns: security invoker with an empty search_path, like the claims');
select ok(
  has_function_privilege('service_role', 'public.claim_sync_overruns(integer, integer)', 'execute')
  and not has_function_privilege('authenticated', 'public.claim_sync_overruns(integer, integer)', 'execute')
  and not has_function_privilege('anon', 'public.claim_sync_overruns(integer, integer)', 'execute'),
  'claim_sync_overruns: only the service role may execute it');

-- ---------------------------------------------------------------------------
-- claim_sync_jobs.
-- ---------------------------------------------------------------------------
insert into public.sync_jobs (id, workspace_id, connection_id, kind, status, run_after, attempts, max_attempts, started_at, locked_until)
values
  -- J1 queued and due.
  ('c5100004-0000-4000-8000-000000000001', 'c5100002-0000-4000-8000-000000000001', 'c5100003-0000-4000-8000-000000000001',
   'sync', 'queued', '1970-01-01T00:00:00Z', 0, 5, null, null),
  -- J2 a sync its tick claimed and never started, lease expired.
  ('c5100004-0000-4000-8000-000000000002', 'c5100002-0000-4000-8000-000000000001', 'c5100003-0000-4000-8000-000000000002',
   'sync', 'running', '1970-01-01T00:00:00Z', 1, 5, null, '1970-01-01T00:02:00Z'),
  -- J3 a daily summary claimed for its final attempt and never started, lease expired.
  ('c5100004-0000-4000-8000-000000000003', 'c5100002-0000-4000-8000-000000000001', null,
   'daily_summary', 'running', '1970-01-01T00:00:00Z', 5, 5, null, '1970-01-01T00:02:00Z'),
  -- J4 a sync that started and was cut off, lease expired with attempts left.
  ('c5100004-0000-4000-8000-000000000004', 'c5100002-0000-4000-8000-000000000001', 'c5100003-0000-4000-8000-000000000004',
   'sync', 'running', '1970-01-01T00:00:00Z', 2, 5, '1970-01-01T00:01:00Z', '1970-01-01T00:03:00Z'),
  -- J5 a sync that started on its final attempt and was cut off.
  ('c5100004-0000-4000-8000-000000000005', 'c5100002-0000-4000-8000-000000000001', 'c5100003-0000-4000-8000-000000000005',
   'sync', 'running', '1970-01-01T00:00:00Z', 5, 5, '1970-01-01T00:01:00Z', '1970-01-01T00:02:00Z'),
  -- J6 a sync running on a lease that still holds.
  ('c5100004-0000-4000-8000-000000000006', 'c5100002-0000-4000-8000-000000000001', 'c5100003-0000-4000-8000-000000000006',
   'sync', 'running', '1970-01-01T00:00:00Z', 1, 5, now(), now() + interval '1 hour'),
  -- J7 a retention job that started, lease expired with attempts left.
  ('c5100004-0000-4000-8000-000000000007', null, null,
   'retention', 'running', '1970-01-01T00:00:00Z', 2, 5, '1970-01-01T00:01:00Z', '1970-01-01T00:02:00Z'),
  -- J8 a daily summary that started on its final attempt, lease expired.
  ('c5100004-0000-4000-8000-000000000008', 'c5100002-0000-4000-8000-000000000001', null,
   'daily_summary', 'running', '1970-01-01T00:00:00Z', 5, 5, '1970-01-01T00:01:00Z', '1970-01-01T00:02:00Z');

create temporary table first_claim on commit drop as select * from public.claim_sync_jobs(100, 60);

select results_eq(
  $$ select id from first_claim where id::text like 'c5100004-%' order by id $$,
  $$ values ('c5100004-0000-4000-8000-000000000001'::uuid), ('c5100004-0000-4000-8000-000000000002'::uuid),
            ('c5100004-0000-4000-8000-000000000003'::uuid), ('c5100004-0000-4000-8000-000000000007'::uuid) $$,
  'claim_sync_jobs: claims the due job, the jobs never started, and the started retention job, and no started sync');

select results_eq(
  $$ select status::text, attempts, started_at, locked_until from public.sync_jobs where id = 'c5100004-0000-4000-8000-000000000001' $$,
  $$ values ('running'::text, 1, null::timestamptz, now() + interval '60 seconds') $$,
  'claim_sync_jobs: a claimed job is leased with one more attempt and not started: started_at waits for the tick');

select results_eq(
  $$ select status::text, attempts, started_at from public.sync_jobs where id = 'c5100004-0000-4000-8000-000000000002' $$,
  $$ values ('running'::text, 1, null::timestamptz) $$,
  'claim_sync_jobs: a sync its tick never started is claimed again with the attempt it had, not one more');

select results_eq(
  $$ select status::text, attempts, error_code from public.sync_jobs where id = 'c5100004-0000-4000-8000-000000000003' $$,
  $$ values ('running'::text, 5, null::text) $$,
  'claim_sync_jobs: a job never started on its final attempt is claimed again, not failed (boundary: last attempt)');

select results_eq(
  $$ select id, status::text, attempts, locked_until, error_code from public.sync_jobs
     where id in ('c5100004-0000-4000-8000-000000000004', 'c5100004-0000-4000-8000-000000000005',
                  'c5100004-0000-4000-8000-000000000006')
     order by id $$,
  $$ values
       ('c5100004-0000-4000-8000-000000000004'::uuid, 'running'::text, 2, '1970-01-01T00:03:00Z'::timestamptz, null::text),
       ('c5100004-0000-4000-8000-000000000005'::uuid, 'running'::text, 5, '1970-01-01T00:02:00Z'::timestamptz, null::text),
       ('c5100004-0000-4000-8000-000000000006'::uuid, 'running'::text, 1, now() + interval '1 hour', null::text) $$,
  'claim_sync_jobs: a started sync whose lease expired is neither claimed again nor failed, its final attempt included, and a held lease is left alone');

select results_eq(
  $$ select status::text, attempts, started_at from public.sync_jobs where id = 'c5100004-0000-4000-8000-000000000007' $$,
  $$ values ('running'::text, 3, null::timestamptz) $$,
  'claim_sync_jobs: a started job of another kind whose lease expired is claimed again with one more attempt, as before');

select results_eq(
  $$ select status::text, error_code, locked_until, finished_at from public.sync_jobs where id = 'c5100004-0000-4000-8000-000000000008' $$,
  $$ values ('failed'::text, 'lease_expired'::text, null::timestamptz, now()) $$,
  'claim_sync_jobs: a started job of another kind whose lease expired on its final attempt is failed with lease_expired, as before');

-- ---------------------------------------------------------------------------
-- claim_sync_overruns.
-- ---------------------------------------------------------------------------
-- J9 a sync its tick never started, its lease expired before any other here: not an overrun.
insert into public.sync_jobs (id, workspace_id, connection_id, kind, status, run_after, attempts, max_attempts, started_at, locked_until)
values ('c5100004-0000-4000-8000-000000000009', 'c5100002-0000-4000-8000-000000000001', 'c5100003-0000-4000-8000-000000000003',
  'sync', 'running', '1970-01-01T00:00:00Z', 1, 5, null, '1970-01-01T00:01:00Z');

select results_eq(
  $$ select id, status::text, attempts, started_at, locked_until from public.claim_sync_overruns(1, 60) $$,
  $$ values ('c5100004-0000-4000-8000-000000000005'::uuid, 'running'::text, 5, '1970-01-01T00:01:00Z'::timestamptz,
             now() + interval '60 seconds') $$,
  'claim_sync_overruns: hands over the started sync expired longest, with a fresh lease, its attempts and start kept, and never one not started (boundary: limit 1)');

select results_eq(
  $$ select id from public.claim_sync_overruns(100, 60) where id::text like 'c5100004-%' $$,
  $$ values ('c5100004-0000-4000-8000-000000000004'::uuid) $$,
  'claim_sync_overruns: the next call hands over the other overrun, not the one whose fresh lease holds, nor a running sync whose lease holds');

select is_empty(
  $$ select id from public.claim_sync_overruns(100, 60) where id::text like 'c5100004-%' $$,
  'claim_sync_overruns: while their fresh leases hold, no overrun is handed over twice');

select results_eq(
  $$ select status::text, attempts, started_at from public.sync_jobs where id = 'c5100004-0000-4000-8000-000000000009' $$,
  $$ values ('running'::text, 1, null::timestamptz) $$,
  'claim_sync_overruns: leaves a sync never started as it found it, for claim_sync_jobs to queue again');

select throws_ok($$ select * from public.claim_sync_overruns(0, 60) $$, '22023'::char(5), null::text,
  'claim_sync_overruns: a limit below 1 is refused (boundary: limit 0)');
select throws_ok($$ select * from public.claim_sync_overruns(1, 0) $$, '22023'::char(5), null::text,
  'claim_sync_overruns: a lease below 1 second is refused (boundary: lease 0)');

-- ---------------------------------------------------------------------------
-- claim_webhook_jobs.
-- ---------------------------------------------------------------------------
select ok(
  public.record_webhook_delivery('fake', 'c51-never-started', '{"kind": "events", "externalAccountId": "fake-acct-1", "events": []}'::jsonb)
  and public.record_webhook_delivery('fake', 'c51-started-final', '{"kind": "events", "externalAccountId": "fake-acct-1", "events": []}'::jsonb),
  'webhook fixture: two deliveries, each with its webhook job');

-- One claimed by a tick that never started it; one started on its final attempt. Both expired.
update public.sync_jobs j
set status = 'running', run_after = '1970-01-01T00:00:00Z', attempts = 1, started_at = null, locked_until = '1970-01-01T00:02:00Z'
from public.webhook_deliveries d
where d.id = j.webhook_delivery_id and d.provider = 'fake' and d.delivery_id = 'c51-never-started';
update public.sync_jobs j
set status = 'running', run_after = '1970-01-01T00:00:00Z', attempts = 5, started_at = '1970-01-01T00:01:00Z',
    locked_until = '1970-01-01T00:02:00Z'
from public.webhook_deliveries d
where d.id = j.webhook_delivery_id and d.provider = 'fake' and d.delivery_id = 'c51-started-final';

create temporary table webhook_claim on commit drop as select * from public.claim_webhook_jobs(100, 60);

select results_eq(
  $$ select j.status::text, j.attempts, j.started_at, exists (select 1 from webhook_claim c where c.id = j.id)
     from public.sync_jobs j
     join public.webhook_deliveries d on d.id = j.webhook_delivery_id
     where d.provider = 'fake' and d.delivery_id = 'c51-never-started' $$,
  $$ values ('running'::text, 1, null::timestamptz, true) $$,
  'claim_webhook_jobs: a webhook job its tick never started is claimed again with the attempt it had');

select results_eq(
  $$ select j.status::text, j.error_code from public.sync_jobs j
     join public.webhook_deliveries d on d.id = j.webhook_delivery_id
     where d.provider = 'fake' and d.delivery_id = 'c51-started-final' $$,
  $$ values ('failed'::text, 'lease_expired'::text) $$,
  'claim_webhook_jobs: a started webhook job whose lease expired on its final attempt is failed with lease_expired, as before');

select * from finish();

rollback;
