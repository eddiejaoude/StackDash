-- Event attributes (#155, 20261202140000_activity_event_attributes.sql and its _validate step):
-- activity_events gains a nullable jsonb attributes column whose check constraint, validated for
-- every row, mirrors EventAttributesSchema (src/lib/adapters/events.ts): an object with at most
-- `environment` (production or preview) and `target` (a lowercase name of 1 to 32 characters).
-- insert_activity_events writes the attributes of a new event, stores null for an event without
-- them, and never changes them on a later write of the same event, while a missing body is still
-- filled in. Rows are seeded as postgres (the migration owner, which bypasses RLS).
begin;

create extension if not exists pgtap with schema extensions;

select plan(23);

insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('c1550001-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'event-attributes-owner@example.com', '{"user_name": "event-attributes-owner"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values ('c1550002-0000-4000-8000-000000000001', 'Event attributes', 'c1550001-0000-4000-8000-000000000001');

insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
values ('c1550003-0000-4000-8000-000000000001', 'c1550002-0000-4000-8000-000000000001', 'vercel', 'active', 'Vercel', 3600);

-- One event row as the job store sends it (toEventRow in src/lib/jobs/ingest.ts), with the given
-- attributes; an event without them sends JSON null, as toEventRow does.
create function pg_temp.event_row(p_key text, p_attributes jsonb, p_body text default null) returns jsonb language sql as $$
  select jsonb_build_object(
    'workspace_id', 'c1550002-0000-4000-8000-000000000001',
    'connection_id', 'c1550003-0000-4000-8000-000000000001',
    'provider', 'vercel',
    'type_id', 'vercel.deployment.failed',
    'severity', 'critical',
    'title', 'Production deployment of web failed',
    'body', p_body,
    'occurred_at', '2026-12-02T09:00:00Z',
    'dedupe_key', p_key,
    'attributes', p_attributes
  )
$$;

create function pg_temp.insert_one(p_key text, p_attributes jsonb) returns int language sql as $$
  select public.insert_activity_events(jsonb_build_array(pg_temp.event_row(p_key, p_attributes)))
$$;

create temp view stored as
select dedupe_key, attributes, body
from public.activity_events where workspace_id = 'c1550002-0000-4000-8000-000000000001';

-- ---------------------------------------------------------------------------
-- The column and its constraint
-- ---------------------------------------------------------------------------
select has_column('public', 'activity_events', 'attributes', 'activity_events has an attributes column');
select col_type_is('public', 'activity_events', 'attributes', 'jsonb', 'attributes is jsonb');
select col_is_null('public', 'activity_events', 'attributes', 'attributes is nullable, for events without any');
select ok(
  (select convalidated from pg_constraint
   where conrelid = 'public.activity_events'::regclass and conname = 'activity_events_attributes_allowed'),
  'activity_events_attributes_allowed is validated for every row'
);

-- ---------------------------------------------------------------------------
-- insert_activity_events writes them with a new event and never changes them
-- ---------------------------------------------------------------------------
select is(
  public.insert_activity_events(jsonb_build_array(
    pg_temp.event_row('vercel:dpl_production:ERROR', '{"environment": "production", "target": "production"}'),
    pg_temp.event_row('vercel:dpl_preview:ERROR', '{"environment": "preview"}'),
    pg_temp.event_row('vercel:dpl_none:ERROR', null)
  )),
  3,
  'new events with and without attributes are inserted and counted'
);

select is(
  (select attributes from stored where dedupe_key = 'vercel:dpl_production:ERROR'),
  '{"environment": "production", "target": "production"}'::jsonb,
  'a new event stores its attributes as given'
);

select is(
  (select attributes from stored where dedupe_key = 'vercel:dpl_preview:ERROR'),
  '{"environment": "preview"}'::jsonb,
  'an environment without a target stores no target'
);

select is(
  (select attributes from stored where dedupe_key = 'vercel:dpl_none:ERROR'),
  null,
  'an event without attributes stores null, not a JSON null'
);

select is(
  public.insert_activity_events(jsonb_build_array(
    pg_temp.event_row('vercel:dpl_production:ERROR', '{"environment": "preview", "target": "staging"}', 'Error code: BUILD_FAILED'),
    pg_temp.event_row('vercel:dpl_none:ERROR', '{"environment": "production"}', 'Error code: BUILD_FAILED')
  )),
  0,
  'a later write of stored events counts nothing new'
);

select is(
  (select attributes from stored where dedupe_key = 'vercel:dpl_production:ERROR'),
  '{"environment": "production", "target": "production"}'::jsonb,
  'a later write never replaces stored attributes'
);

select is(
  (select attributes from stored where dedupe_key = 'vercel:dpl_none:ERROR'),
  null,
  'a later write never adds attributes to an event stored without them'
);

select is(
  (select count(*)::int from stored where body = 'Error code: BUILD_FAILED'),
  2,
  'the same later write still fills in the missing bodies'
);

-- ---------------------------------------------------------------------------
-- Boundaries the constraint accepts
-- ---------------------------------------------------------------------------
select is(
  pg_temp.insert_one('vercel:dpl_long_target:READY', jsonb_build_object('target', 'staging-' || repeat('x', 24))),
  1,
  'a target of 32 characters is accepted (boundary)'
);

select is(pg_temp.insert_one('vercel:dpl_empty:READY', '{}'), 1, 'an empty object is accepted (boundary)');

-- ---------------------------------------------------------------------------
-- What the constraint refuses, whichever code writes the row
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_bad_key:READY', '{"environment": "production", "author": "someone@example.com"}') $$,
  '23514'::char(5), null::text, 'a key outside the allow-list is refused'
);
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_bad_env:READY', '{"environment": "staging"}') $$,
  '23514'::char(5), null::text, 'an environment other than production or preview is refused'
);
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_env_case:READY', '{"environment": "Production"}') $$,
  '23514'::char(5), null::text, 'an environment in another case is refused'
);
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_env_bool:READY', '{"environment": true}') $$,
  '23514'::char(5), null::text, 'an environment that is not a string is refused'
);
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_target_case:READY', '{"target": "Staging"}') $$,
  '23514'::char(5), null::text, 'a target with an uppercase letter is refused'
);
select throws_ok(
  format($$ select pg_temp.insert_one('vercel:dpl_target_long:READY', %L) $$, jsonb_build_object('target', 'staging-' || repeat('x', 25))),
  '23514'::char(5), null::text, 'a target of 33 characters is refused (boundary)'
);
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_target_number:READY', '{"target": 5}') $$,
  '23514'::char(5), null::text, 'a target that is not a string is refused'
);
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_target_null:READY', '{"target": null}') $$,
  '23514'::char(5), null::text, 'a target that is JSON null is refused'
);
select throws_ok(
  $$ select pg_temp.insert_one('vercel:dpl_array:READY', '["production"]') $$,
  '23514'::char(5), null::text, 'attributes that are not an object are refused'
);

select * from finish();
rollback;
