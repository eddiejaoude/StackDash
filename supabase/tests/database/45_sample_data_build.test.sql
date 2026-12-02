-- Sample data built by a queued job (#676): sample_data_requests is service only;
-- enqueue_sample_data_build queues one build per workspace while one is open, with its request,
-- moves the request of an open build no tick has attempted, refuses one already attempted, and
-- queues again once the last one finished; claim_sync_jobs holds a workspace's other jobs while
-- its build is open and lets them go once it is not, whether it succeeded, failed, or its lease
-- expired on its final attempt; a build always names its workspace; only the service role reaches
-- the function. Rows are seeded as postgres (the migration owner, which bypasses RLS).
-- claim_sync_jobs claims due jobs across the database, so every check filters to these ids, and
-- the rollback returns anything else it claimed.
begin;

create extension if not exists pgtap with schema extensions;

select plan(27);

insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('c4500001-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'sample-data-owner@example.com', '{"user_name": "sample-data-owner"}', '{"provider": "github", "providers": ["github"]}', now(), now());

-- W gets sample data; V is another workspace whose jobs are never held by W's build.
insert into public.workspaces (id, name, created_by)
values
  ('c4500002-0000-4000-8000-000000000001', 'Sample data W', 'c4500001-0000-4000-8000-000000000001'),
  ('c4500002-0000-4000-8000-000000000002', 'Sample data V', 'c4500001-0000-4000-8000-000000000001');

insert into public.workspace_members (workspace_id, user_id, role)
values
  ('c4500002-0000-4000-8000-000000000001', 'c4500001-0000-4000-8000-000000000001', 'owner'),
  ('c4500002-0000-4000-8000-000000000002', 'c4500001-0000-4000-8000-000000000001', 'owner');

insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
values
  ('c4500003-0000-4000-8000-000000000001', 'c4500002-0000-4000-8000-000000000001', 'vercel', 'active', 'Vercel W', 60),
  ('c4500003-0000-4000-8000-000000000002', 'c4500002-0000-4000-8000-000000000002', 'vercel', 'active', 'Vercel V', 60);

-- ── sample_data_requests: service only ──────────────────────────────────────────
select is(
  (select relrowsecurity from pg_class where oid = 'public.sample_data_requests'::regclass),
  true,
  'sample_data_requests has row level security on'
);

-- ── enqueue_sample_data_build ───────────────────────────────────────────────────
select is(
  public.enqueue_sample_data_build('c4500002-0000-4000-8000-000000000001', timestamptz '2026-11-26 14:23:17+00'),
  true,
  'an empty queue takes the workspace''s build'
);

select results_eq(
  $$ select kind::text, status::text, connection_id, attempts from public.sync_jobs
     where workspace_id = 'c4500002-0000-4000-8000-000000000001' $$,
  $$ values ('sample_data', 'queued', null::uuid, 0) $$,
  'it is one queued sample_data job for the workspace, naming no connection'
);

select is(
  (select requested_at from public.sample_data_requests where workspace_id = 'c4500002-0000-4000-8000-000000000001'),
  timestamptz '2026-11-26 14:23:17+00',
  'with its request, in the same call'
);

select is(
  public.enqueue_sample_data_build('c4500002-0000-4000-8000-000000000001', timestamptz '2026-11-26 14:30:00+00'),
  true,
  'a second request while the build is queued and unattempted is taken (boundary: two submits)'
);

select is(
  (select count(*)::int from public.sync_jobs where workspace_id = 'c4500002-0000-4000-8000-000000000001'),
  1,
  'by the open build, with no second build'
);

select is(
  (select requested_at from public.sample_data_requests where workspace_id = 'c4500002-0000-4000-8000-000000000001'),
  timestamptz '2026-11-26 14:30:00+00',
  'whose replay now ends at the later request'
);

select throws_ok(
  $$ insert into public.sync_jobs (kind) values ('sample_data') $$,
  '23514',
  null,
  'a build without a workspace is refused'
);

select throws_ok(
  $$ select public.enqueue_sample_data_build('c4500002-0000-4000-8000-000000000001', null) $$,
  '22023',
  null,
  'a build without a request time is refused (boundary: null)'
);

-- ── claim_sync_jobs: the hold ───────────────────────────────────────────────────
-- Due long ago, so they come first in the claim's run_after order. The build itself is not due
-- yet, so only the hold decides whether W's sync is claimed.
update public.sync_jobs
set run_after = now() + interval '1 hour'
where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data';

insert into public.sync_jobs (id, workspace_id, connection_id, kind, run_after)
values
  ('c4500004-0000-4000-8000-000000000001', 'c4500002-0000-4000-8000-000000000001', 'c4500003-0000-4000-8000-000000000001', 'sync',
   timestamptz '1970-01-01 00:00:00+00'),
  ('c4500004-0000-4000-8000-000000000002', 'c4500002-0000-4000-8000-000000000001', null, 'alert_dispatch',
   timestamptz '1970-01-01 00:00:00+00'),
  ('c4500004-0000-4000-8000-000000000003', 'c4500002-0000-4000-8000-000000000002', 'c4500003-0000-4000-8000-000000000002', 'sync',
   timestamptz '1970-01-01 00:00:00+00');

create temp table first_claim as select * from public.claim_sync_jobs(100, 60);

select results_eq(
  $$ select id from first_claim where id::text like 'c4500004-%' order by id $$,
  $$ values ('c4500004-0000-4000-8000-000000000003'::uuid) $$,
  'while W''s build is queued, W''s sync and alert dispatch wait, and V''s sync is claimed'
);

-- The build is due and claimed, so it is running: the hold stays.
update public.sync_jobs
set run_after = timestamptz '1970-01-01 00:00:00+00'
where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data';

create temp table second_claim as select * from public.claim_sync_jobs(100, 60);

select results_eq(
  $$ select kind::text from second_claim where workspace_id = 'c4500002-0000-4000-8000-000000000001' $$,
  $$ values ('sample_data') $$,
  'the build itself is claimed, and nothing else of W'
);

select is_empty(
  $$ select id from public.claim_sync_jobs(100, 60) where id::text like 'c4500004-%' $$,
  'while the build is running, W''s jobs still wait'
);

select is(
  public.enqueue_sample_data_build('c4500002-0000-4000-8000-000000000001', timestamptz '2026-11-26 14:40:00+00'),
  false,
  'once the build has been attempted, a new request is refused'
);

select is(
  (select requested_at from public.sample_data_requests where workspace_id = 'c4500002-0000-4000-8000-000000000001'),
  timestamptz '2026-11-26 14:30:00+00',
  'and the request its replay is under way to is left as it was'
);

-- ── claim_sync_jobs: an expired lease ───────────────────────────────────────────
-- The tick started the build (started_at, 20261202150000_sync_time_limit.sql) and died while it ran.
update public.sync_jobs
set started_at = now() - interval '1 minute', locked_until = now() - interval '1 second'
where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data';

create temp table retry_claim as select * from public.claim_sync_jobs(100, 60);

select results_eq(
  $$ select kind::text, attempts from retry_claim where workspace_id = 'c4500002-0000-4000-8000-000000000001' $$,
  $$ values ('sample_data', 2) $$,
  'a build whose lease expired with attempts left is claimed again, and W''s jobs still wait'
);

update public.sync_jobs
set attempts = max_attempts, started_at = now() - interval '1 minute', locked_until = now() - interval '1 second'
where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data';

create temp table final_claim as select * from public.claim_sync_jobs(100, 60);

select results_eq(
  $$ select status::text, error_code from public.sync_jobs
     where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data' $$,
  $$ values ('failed', 'lease_expired') $$,
  'a build whose lease expired on its final attempt is failed (boundary: last attempt)'
);

select results_eq(
  $$ select id from final_claim where workspace_id = 'c4500002-0000-4000-8000-000000000001' order by id $$,
  $$ values ('c4500004-0000-4000-8000-000000000001'::uuid), ('c4500004-0000-4000-8000-000000000002'::uuid) $$,
  'and the same call claims W''s held jobs, so the failure lands before the candidates are read'
);

-- ── claim_sync_jobs: a build that succeeded ─────────────────────────────────────
update public.sync_jobs
set status = 'queued', attempts = 0, locked_until = null, started_at = null
where id in ('c4500004-0000-4000-8000-000000000001', 'c4500004-0000-4000-8000-000000000002');

select is(
  public.enqueue_sample_data_build('c4500002-0000-4000-8000-000000000001', timestamptz '2026-11-28 10:00:00+00'),
  true,
  'a workspace whose build failed for good gets a new one'
);

select is(
  (select requested_at from public.sample_data_requests where workspace_id = 'c4500002-0000-4000-8000-000000000001'),
  timestamptz '2026-11-28 10:00:00+00',
  'and its request replaces the one the failed build left'
);

update public.sync_jobs
set status = 'succeeded', finished_at = now(), locked_until = null
where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data' and status = 'queued';

select results_eq(
  $$ select id from public.claim_sync_jobs(100, 60) where id::text like 'c4500004-%' order by id $$,
  $$ values ('c4500004-0000-4000-8000-000000000001'::uuid), ('c4500004-0000-4000-8000-000000000002'::uuid) $$,
  'once the build succeeded, W''s held jobs are claimed'
);

-- ── After a finished build ──────────────────────────────────────────────────────
select is(
  public.enqueue_sample_data_build('c4500002-0000-4000-8000-000000000001', timestamptz '2026-12-01 09:00:00+00'),
  true,
  'a workspace whose last build finished gets a new one (boundary: sample data added again)'
);

select is(
  (select requested_at from public.sample_data_requests where workspace_id = 'c4500002-0000-4000-8000-000000000001'),
  timestamptz '2026-12-01 09:00:00+00',
  'and the new request replaces one an earlier build left'
);

-- ── claim_sync_jobs: a build that failed ────────────────────────────────────────
update public.sync_jobs
set status = 'queued', attempts = 0, locked_until = null, started_at = null
where id in ('c4500004-0000-4000-8000-000000000001', 'c4500004-0000-4000-8000-000000000002');

update public.sync_jobs
set run_after = now() + interval '1 hour'
where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data' and status = 'queued';

select is_empty(
  $$ select id from public.claim_sync_jobs(100, 60) where id::text like 'c4500004-%' $$,
  'while the new build is queued, W''s jobs wait again'
);

update public.sync_jobs
set status = 'failed', finished_at = now(), locked_until = null, error_code = 'sync_running'
where workspace_id = 'c4500002-0000-4000-8000-000000000001' and kind = 'sample_data' and status = 'queued';

select results_eq(
  $$ select id from public.claim_sync_jobs(100, 60) where id::text like 'c4500004-%' order by id $$,
  $$ values ('c4500004-0000-4000-8000-000000000001'::uuid), ('c4500004-0000-4000-8000-000000000002'::uuid) $$,
  'once a build has failed for good, W''s held jobs are claimed'
);

-- ── Who may call it ─────────────────────────────────────────────────────────────
set local role anon;
select throws_ok(
  $$ select requested_at from public.sample_data_requests $$,
  '42501',
  null,
  'a signed-out visitor cannot read sample data requests'
);
reset role;

set local role authenticated;
select throws_ok(
  $$ select public.enqueue_sample_data_build('c4500002-0000-4000-8000-000000000002', now()) $$,
  '42501',
  null,
  'a signed-in user cannot queue a build'
);
select throws_ok(
  $$ select requested_at from public.sample_data_requests $$,
  '42501',
  null,
  'a signed-in user cannot read sample data requests'
);
reset role;

select * from finish();
rollback;
