-- The one-step README badge (#705): publish_readme_badge creates or reuses the project, assigns the
-- accounts, and publishes the metric in one transaction; it refuses a viewer, and writes nothing
-- when the preview it was given is out of date. Rows are seeded as postgres (the migration owner,
-- which bypasses RLS).
begin;

create extension if not exists pgtap with schema extensions;

select plan(30);

-- An owner and a viewer of workspace A, and the owner of workspace B.
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values
  ('a7050001-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'rb-owner-a@example.com', '{"user_name": "rb-owner-a"}', '{"provider": "github", "providers": ["github"]}', now(), now()),
  ('a7050001-0000-4000-8000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'rb-viewer-a@example.com', '{"user_name": "rb-viewer-a"}', '{"provider": "github", "providers": ["github"]}', now(), now()),
  ('b7050001-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'rb-owner-b@example.com', '{"user_name": "rb-owner-b"}', '{"provider": "github", "providers": ["github"]}', now(), now());

insert into public.workspaces (id, name, created_by)
values
  ('a7050002-0000-4000-8000-000000000001', 'Badge A', 'a7050001-0000-4000-8000-000000000001'),
  ('b7050002-0000-4000-8000-000000000001', 'Badge B', 'b7050001-0000-4000-8000-000000000001');

insert into public.workspace_members (workspace_id, user_id, role)
values
  ('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001', 'owner'),
  ('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000002', 'viewer'),
  ('b7050002-0000-4000-8000-000000000001', 'b7050001-0000-4000-8000-000000000001', 'owner');

-- Workspace A already has one project, which holds an account the badge must never move.
insert into public.projects (id, workspace_id, name)
values ('a7050003-0000-4000-8000-000000000001', 'a7050002-0000-4000-8000-000000000001', 'Other product');

insert into public.connections (id, workspace_id, provider, status, display_name, poll_interval_seconds)
values
  ('a7050004-0000-4000-8000-000000000001', 'a7050002-0000-4000-8000-000000000001', 'github', 'active', 'GitHub', 3600),
  ('a7050004-0000-4000-8000-000000000002', 'a7050002-0000-4000-8000-000000000001', 'github', 'revoked', 'Old GitHub', 3600),
  ('a7050004-0000-4000-8000-000000000003', 'a7050002-0000-4000-8000-000000000001', 'vercel', 'active', 'Vercel', 3600),
  ('b7050004-0000-4000-8000-000000000001', 'b7050002-0000-4000-8000-000000000001', 'github', 'active', 'GitHub B', 3600);

-- 1 and 2: unassigned and included. 3: in the other project. 4: on the disconnected connection.
-- 5: excluded. 6: workspace B's. 7: a Vercel account, unassigned.
insert into public.external_accounts (id, workspace_id, connection_id, external_id, display_name, kind, project_id, included)
values
  ('a7050005-0000-4000-8000-000000000001', 'a7050002-0000-4000-8000-000000000001', 'a7050004-0000-4000-8000-000000000001',
   'org-1', 'example-org', 'organization', null, true),
  ('a7050005-0000-4000-8000-000000000002', 'a7050002-0000-4000-8000-000000000001', 'a7050004-0000-4000-8000-000000000001',
   'user-2', 'example-user', 'user', null, true),
  ('a7050005-0000-4000-8000-000000000003', 'a7050002-0000-4000-8000-000000000001', 'a7050004-0000-4000-8000-000000000001',
   'org-3', 'other-org', 'organization', 'a7050003-0000-4000-8000-000000000001', true),
  ('a7050005-0000-4000-8000-000000000004', 'a7050002-0000-4000-8000-000000000001', 'a7050004-0000-4000-8000-000000000002',
   'org-4', 'old-org', 'organization', null, true),
  ('a7050005-0000-4000-8000-000000000005', 'a7050002-0000-4000-8000-000000000001', 'a7050004-0000-4000-8000-000000000001',
   'org-5', 'excluded-org', 'organization', null, false),
  ('b7050005-0000-4000-8000-000000000001', 'b7050002-0000-4000-8000-000000000001', 'b7050004-0000-4000-8000-000000000001',
   'org-b', 'b-org', 'organization', null, true),
  ('a7050005-0000-4000-8000-000000000007', 'a7050002-0000-4000-8000-000000000001', 'a7050004-0000-4000-8000-000000000003',
   'team-7', 'example-team', 'team', null, true);

-- What publishing in workspace A has written so far: projects, assigned accounts, live rows, events.
create function pg_temp.written()
returns text
language sql
as $$
  select format('projects=%s assigned=%s live=%s events=%s',
    (select count(*) from public.projects where workspace_id = 'a7050002-0000-4000-8000-000000000001'),
    (select count(*) from public.external_accounts where workspace_id = 'a7050002-0000-4000-8000-000000000001' and project_id is not null),
    (select count(*) from public.published_metrics where workspace_id = 'a7050002-0000-4000-8000-000000000001' and revoked_at is null),
    (select count(*) from public.activity_events
     where workspace_id = 'a7050002-0000-4000-8000-000000000001' and type_id = 'stackdash.metric_published'))
$$;

-- The project the first publish creates.
create function pg_temp.badge_project()
returns uuid
language sql
as $$
  select id from public.projects where workspace_id = 'a7050002-0000-4000-8000-000000000001' and name = 'Badge A'
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
select is_empty(
  $$
    select v.problem
    from pg_catalog.pg_proc p
    cross join lateral (
      values
        (case when not p.prosecdef then 'not security definer' end),
        (case when not coalesce(p.proconfig && array['search_path=""', 'search_path='], false) then 'search_path not empty' end),
        (case when has_function_privilege('anon', p.oid, 'execute') then 'executable by anon' end),
        (case when has_function_privilege('authenticated', p.oid, 'execute') then 'executable by authenticated' end),
        (case when not has_function_privilege('service_role', p.oid, 'execute') then 'not executable by the service role' end)
    ) as v(problem)
    where p.pronamespace = 'public'::regnamespace and p.proname = 'publish_readme_badge' and v.problem is not null
  $$,
  'publish_readme_badge: security definer, empty search_path, for the service role only');

-- ---------------------------------------------------------------------------
-- Refusals write nothing
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000002',
       array['a7050005-0000-4000-8000-000000000001']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
       'Published GitHub stars', 'Project Badge A. Exact, current.', p_project_name => 'Badge A') $$,
  '42501', null,
  'publish_readme_badge: a viewer is refused');
select throws_ok(
  $$ select public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'b7050001-0000-4000-8000-000000000001',
       array['a7050005-0000-4000-8000-000000000001']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
       'Published GitHub stars', 'Project Badge A. Exact, current.', p_project_name => 'Badge A') $$,
  '42501', null,
  'publish_readme_badge: an owner of another workspace is refused');
select throws_ok(
  $$ select public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
       array[]::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint, 'Published GitHub stars', null) $$,
  '22023', null,
  'publish_readme_badge: neither a project id nor a name is refused');
select throws_ok(
  $$ select public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
       array['a7050005-0000-4000-8000-000000000001']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
       'Published GitHub stars', 'Project Other product. Exact, current.',
       p_project_id => 'a7050003-0000-4000-8000-000000000001', p_project_name => 'Badge A') $$,
  '22023', null,
  'publish_readme_badge: both a project id and a name are refused');
select throws_ok(
  $$ select public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
       array[]::uuid[], '{}', '{github}', true, 'github-stars', 'exact', 0::smallint,
       'Published GitHub stars', 'Project Badge A. Exact, current.', p_project_name => 'Badge A') $$,
  '22023', null,
  'publish_readme_badge: a project to create with its page on is refused');

select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['a7050005-0000-4000-8000-000000000001', 'a7050005-0000-4000-8000-000000000003']::uuid[], '{}', '{github}', false,
    'github-stars', 'exact', 0::smallint, 'Published GitHub stars', 'Project Badge A. Exact, current.', p_project_name => 'Badge A'),
  'accounts_changed',
  'publish_readme_badge: an account in another project is refused');
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['a7050005-0000-4000-8000-000000000004']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
    'Published GitHub stars', 'Project Badge A. Exact, current.', p_project_name => 'Badge A'),
  'accounts_changed',
  'publish_readme_badge: an account of a disconnected connection is refused');
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['a7050005-0000-4000-8000-000000000005']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
    'Published GitHub stars', 'Project Badge A. Exact, current.', p_project_name => 'Badge A'),
  'accounts_changed',
  'publish_readme_badge: an excluded account is refused');
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['b7050005-0000-4000-8000-000000000001']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
    'Published GitHub stars', 'Project Badge A. Exact, current.', p_project_name => 'Badge A'),
  'accounts_changed',
  'publish_readme_badge: another workspace''s account is refused');
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['a7050005-0000-4000-8000-000000000001']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
    'Published GitHub stars', 'Project Other product. Exact, current.', p_project_name => '  OTHER product '),
  'project_changed',
  'publish_readme_badge: a name taken since the preview, ignoring case and spaces, is refused');
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['a7050005-0000-4000-8000-000000000001']::uuid[], '{}', '{github}', false, 'github-stars', 'exact', 0::smallint,
    'Published GitHub stars', 'Project Gone. Exact, current.', p_project_id => 'a7050003-0000-4000-8000-0000000000ff'),
  'not_found',
  'publish_readme_badge: a project that is gone is not found');

select is(pg_temp.written(), 'projects=1 assigned=1 live=0 events=0',
  'publish_readme_badge: nothing was written by any refusal');

-- ---------------------------------------------------------------------------
-- Publishing
-- ---------------------------------------------------------------------------
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['a7050005-0000-4000-8000-000000000001', 'a7050005-0000-4000-8000-000000000002']::uuid[], '{}', '{github}', false,
    'github-stars', 'tens', 7::smallint, 'Published GitHub stars', 'Project Badge A. Rounded down to 10, 7 days late.',
    p_project_name => ' Badge A '),
  'published',
  'publish_readme_badge: an owner publishes into a new project');

select is(
  (select count(*)::int from public.projects where workspace_id = 'a7050002-0000-4000-8000-000000000001' and name = 'Badge A'
     and created_by = 'a7050001-0000-4000-8000-000000000001' and updated_by = 'a7050001-0000-4000-8000-000000000001'),
  1,
  'publish_readme_badge: exactly one project, named without the spaces, created by the owner');
select is(
  (select array_agg(ea.id order by ea.id)::text from public.external_accounts ea where ea.project_id = pg_temp.badge_project()),
  '{a7050005-0000-4000-8000-000000000001,a7050005-0000-4000-8000-000000000002}',
  'publish_readme_badge: both accounts are assigned to it');
select is(
  (select project_id::text from public.external_accounts where id = 'a7050005-0000-4000-8000-000000000003'),
  'a7050003-0000-4000-8000-000000000001',
  'publish_readme_badge: the other project keeps its account');
select is(
  (select format('%s %s %s', pm.metric_id, pm.rounding, pm.delay_days) from public.published_metrics pm
   where pm.project_id = pg_temp.badge_project() and pm.revoked_at is null),
  'github-stars tens 7',
  'publish_readme_badge: one live row with the chosen rounding and delay');
select is(
  (select count(*)::int from public.activity_events
   where workspace_id = 'a7050002-0000-4000-8000-000000000001' and type_id = 'stackdash.metric_published'
     and title = 'Published GitHub stars' and body = 'Project Badge A. Rounded down to 10, 7 days late.'),
  1,
  'publish_readme_badge: one timeline event, with the title and body it was given');

select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array[]::uuid[], array['a7050005-0000-4000-8000-000000000001', 'a7050005-0000-4000-8000-000000000002']::uuid[], '{github}', false,
    'github-stars', 'tens', 7::smallint, 'Published GitHub stars', 'Project Badge A. Rounded down to 10, 7 days late.',
    p_project_id => pg_temp.badge_project()),
  'unchanged',
  'publish_readme_badge: the same publication again changes nothing');
select is(pg_temp.written(), 'projects=2 assigned=3 live=1 events=1',
  'publish_readme_badge: the second call wrote no project, row, or event');

-- ---------------------------------------------------------------------------
-- The reused project changed since the preview
-- ---------------------------------------------------------------------------
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array[]::uuid[], array['a7050005-0000-4000-8000-000000000001']::uuid[], '{github}', false,
    'github-stars', 'exact', 0::smallint, 'Published GitHub stars', 'Project Badge A. Exact, current.',
    p_project_id => pg_temp.badge_project()),
  'accounts_changed',
  'publish_readme_badge: an account the project gained since the preview is refused');
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array[]::uuid[],
    array['a7050005-0000-4000-8000-000000000001', 'a7050005-0000-4000-8000-000000000002', 'a7050005-0000-4000-8000-000000000003']::uuid[],
    '{github}', false, 'github-stars', 'exact', 0::smallint, 'Published GitHub stars', 'Project Badge A. Exact, current.',
    p_project_id => pg_temp.badge_project()),
  'accounts_changed',
  'publish_readme_badge: an account the project lost since the preview is refused');
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array['a7050005-0000-4000-8000-000000000001']::uuid[],
    array['a7050005-0000-4000-8000-000000000001', 'a7050005-0000-4000-8000-000000000002']::uuid[], '{github}', false,
    'github-stars', 'exact', 0::smallint, 'Published GitHub stars', 'Project Badge A. Exact, current.',
    p_project_id => pg_temp.badge_project()),
  'accounts_changed',
  'publish_readme_badge: an account to assign that has a project already is refused');

insert into public.project_pages (project_id, workspace_id, slug, enabled)
select pg_temp.badge_project(), 'a7050002-0000-4000-8000-000000000001', 'badge-a', true;
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array[]::uuid[], array['a7050005-0000-4000-8000-000000000001', 'a7050005-0000-4000-8000-000000000002']::uuid[], '{github}', false,
    'github-stars', 'exact', 0::smallint, 'Published GitHub stars', 'Project Badge A. Exact, current.',
    p_project_id => pg_temp.badge_project()),
  'project_changed',
  'publish_readme_badge: a project page turned on since the preview is refused');

select is(
  (select format('%s %s', pm.rounding, pm.delay_days) from public.published_metrics pm
   where pm.project_id = pg_temp.badge_project() and pm.revoked_at is null),
  'tens 7',
  'publish_readme_badge: no refusal of the reused project changed the live row');
select is(pg_temp.written(), 'projects=2 assigned=3 live=1 events=1',
  'publish_readme_badge: no refusal of the reused project wrote anything');

-- A Vercel account in the project is not one a GitHub metric counts.
update public.external_accounts set project_id = pg_temp.badge_project() where id = 'a7050005-0000-4000-8000-000000000007';
select is(
  public.publish_readme_badge('a7050002-0000-4000-8000-000000000001', 'a7050001-0000-4000-8000-000000000001',
    array[]::uuid[], array['a7050005-0000-4000-8000-000000000001', 'a7050005-0000-4000-8000-000000000002']::uuid[], '{github}', true,
    'github-stars', 'exact', 0::smallint, 'Published GitHub stars', 'Project Badge A. Exact, current.',
    p_project_id => pg_temp.badge_project()),
  'published',
  'publish_readme_badge: new options on the reused project, as the preview showed it, publish again');
select is(
  (select count(*)::int from public.published_metrics pm
   where pm.workspace_id = 'a7050002-0000-4000-8000-000000000001' and pm.revoked_at is null),
  1,
  'publish_readme_badge: the new options replace the live row rather than add one');
select is(
  (select format('%s %s', pm.rounding, pm.delay_days) from public.published_metrics pm
   where pm.workspace_id = 'a7050002-0000-4000-8000-000000000001' and pm.revoked_at is null),
  'exact 0',
  'publish_readme_badge: the live row has the new options');

select * from finish();
rollback;
