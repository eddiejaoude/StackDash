-- Activation figures (20261201183900_admin_activation.sql): service role only, and exact counts and
-- percentiles for a cohort of fixtures. Every existing account is moved out of every period inside
-- this transaction (rolled back below), so only the fixtures sign up in a period. Nothing triggers
-- on an update of auth.users, only on insert and delete (20261031090000_tenancy.sql).
--
-- Fixture offsets are in hours and minutes, never days, so a daylight saving change in the
-- session's time zone cannot move them.
begin;

create extension if not exists pgtap with schema extensions;

select plan(13);

-- ---------------------------------------------------------------------------
-- Shape: security definer, empty search_path, service role only.
-- ---------------------------------------------------------------------------
select ok(
  (select p.prosecdef and coalesce(p.proconfig && array['search_path=""', 'search_path='], false)
   from pg_catalog.pg_proc p where p.oid = 'public.admin_activation(integer)'::regprocedure),
  'admin_activation: security definer with an empty search_path');
select ok(has_function_privilege('service_role', 'public.admin_activation(integer)', 'execute'),
  'admin_activation: the service role can execute it');
select ok(not has_function_privilege('authenticated', 'public.admin_activation(integer)', 'execute'),
  'admin_activation: a signed-in user cannot execute it, whatever their workspace role');
select ok(not has_function_privilege('anon', 'public.admin_activation(integer)', 'execute'),
  'admin_activation: anon cannot execute it');

-- ---------------------------------------------------------------------------
-- Fixtures. Each new account also gets a personal workspace and its owner membership from
-- handle_auth_user_created, stamped now(); those memberships are moved to the sign-up time.
--
-- A, 10 days ago: real Vercel at +2 h and a rule at +72 h in the personal workspace. Owner of W
--    from +24 h, where A adds a real GitHub connection at +25 h and a rule at +96 h.
-- B, 5 days ago: a simulated connection at +1 h and a rule at +2 h, and a real pending one at +3 h.
-- C, 4 days ago: a real revoked connection at +48 h, no rule.
-- D, 3 days ago: no connection, joins W as a viewer at +6 h.
-- S, 40 hours ago: a super admin, real connection at +1 minute.
-- M, 36 hours ago: the demo account, real connection at +1 minute.
-- O, 40 days ago: real connection at +240 h.
-- L, 380 days ago: real connection at +1 h, outside the longest period.
-- ---------------------------------------------------------------------------
update auth.users set created_at = now() - interval '400 days';

create temp table signups (label text primary key, id uuid not null, signed_up_at timestamptz not null) on commit drop;
insert into signups values
  ('A', 'a6390001-0000-4000-8000-000000000000', now() - interval '10 days'),
  ('B', 'a6390002-0000-4000-8000-000000000000', now() - interval '5 days'),
  ('C', 'a6390003-0000-4000-8000-000000000000', now() - interval '4 days'),
  ('D', 'a6390004-0000-4000-8000-000000000000', now() - interval '3 days'),
  ('S', 'a6390005-0000-4000-8000-000000000000', now() - interval '40 hours'),
  ('M', 'a6390006-0000-4000-8000-000000000000', now() - interval '36 hours'),
  ('O', 'a6390007-0000-4000-8000-000000000000', now() - interval '40 days'),
  ('L', 'a6390008-0000-4000-8000-000000000000', now() - interval '380 days');

insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
select s.id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'activation-' || lower(s.label) || '@example.com',
       jsonb_build_object('user_name', 'activation-' || lower(s.label)),
       case when s.label = 'M'
         then '{"provider": "github", "providers": ["github"], "stackdash_demo": true}'::jsonb
         else '{"provider": "github", "providers": ["github"]}'::jsonb
       end,
       s.signed_up_at, s.signed_up_at
from signups s;

update public.workspace_members m set created_at = s.signed_up_at from signups s where m.user_id = s.id;

insert into public.super_admins (user_id, email) select s.id, 'activation-s@example.com' from signups s where s.label = 'S';

create temp table personal on commit drop as
select s.label, w.id as workspace_id
from signups s join public.workspaces w on w.created_by = s.id and w.is_personal;

-- W, shared, created by A at +24 h; D joins at +6 h of their own sign-up.
insert into public.workspaces (id, name, created_by, created_at)
select 'a63900a0-0000-4000-8000-000000000000', 'Activation team', s.id, s.signed_up_at + interval '24 hours'
from signups s where s.label = 'A';
insert into public.workspace_members (workspace_id, user_id, role, created_at)
select 'a63900a0-0000-4000-8000-000000000000', s.id, v.role::public.workspace_role, s.signed_up_at + v.joined_after
from (values ('A', 'owner', interval '24 hours'), ('D', 'viewer', interval '6 hours')) as v (label, role, joined_after)
join signups s on s.label = v.label;

insert into public.connections (workspace_id, provider, status, display_name, poll_interval_seconds, granted_scopes, created_by, created_at)
select coalesce(p.workspace_id, 'a63900a0-0000-4000-8000-000000000000'), v.provider::public.provider_id,
       v.status::public.connection_status, v.display_name, 3600, v.scopes::text[], s.id, s.signed_up_at + v.after_signup
from (values
  ('A', 'personal', 'vercel', 'active', 'Vercel', '{}', interval '2 hours'),
  ('A', 'shared', 'github', 'active', 'GitHub', '{}', interval '25 hours'),
  ('B', 'personal', 'supabase', 'active', 'Sample Supabase', '{simulated:read}', interval '1 hour'),
  ('B', 'personal', 'github', 'pending', 'GitHub', '{}', interval '3 hours'),
  ('C', 'personal', 'vercel', 'revoked', 'Vercel', '{}', interval '48 hours'),
  ('S', 'personal', 'vercel', 'active', 'Vercel', '{}', interval '1 minute'),
  ('M', 'personal', 'vercel', 'active', 'Vercel', '{}', interval '1 minute'),
  ('O', 'personal', 'vercel', 'active', 'Vercel', '{}', interval '240 hours'),
  ('L', 'personal', 'vercel', 'active', 'Vercel', '{}', interval '1 hour')
) as v (label, place, provider, status, display_name, scopes, after_signup)
join signups s on s.label = v.label
left join personal p on p.label = v.label and v.place = 'personal';

insert into public.alert_rules (workspace_id, kind, scope, threshold_amount_minor, currency, created_by, created_at)
select coalesce(p.workspace_id, 'a63900a0-0000-4000-8000-000000000000'), 'spend_amount', 'workspace', 10000, 'USD',
       s.id, s.signed_up_at + v.after_signup
from (values
  ('A', 'personal', interval '72 hours'),
  ('A', 'shared', interval '96 hours'),
  ('B', 'personal', interval '2 hours')
) as v (label, place, after_signup)
join signups s on s.label = v.label
left join personal p on p.label = v.label and v.place = 'personal';

-- ---------------------------------------------------------------------------
-- Figures. Columns: milestone, signed up, reached, reached within a day, then the 50th, 75th, and
-- 90th percentile seconds among those who reached it.
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select * from public.admin_activation(30) $$,
  $$ values
    ('first_connection'::text, 4::bigint, 2::bigint, 1::bigint, 90000::bigint, 131400::bigint, 156240::bigint),
    ('first_alert_rule'::text, 4::bigint, 2::bigint, 1::bigint, 140400::bigint, 199800::bigint, 235440::bigint) $$,
  'admin_activation(30): A, B, C, and D; A connects at +2 h and C at +48 h, revoked or not; A has a rule at +72 h and D at +6 h');

select results_eq(
  $$ select * from public.admin_activation(null) $$,
  $$ select * from public.admin_activation(30) $$,
  'admin_activation: a missing period is 30 days');

select results_eq(
  $$ select * from public.admin_activation(7) $$,
  $$ values
    ('first_connection'::text, 3::bigint, 1::bigint, 0::bigint, 172800::bigint, 172800::bigint, 172800::bigint),
    ('first_alert_rule'::text, 3::bigint, 1::bigint, 1::bigint, 21600::bigint, 21600::bigint, 21600::bigint) $$,
  'admin_activation(7): B''s simulated and pending connections never count, nor its rule beside only a simulated connection; D, invited, counts from joining W, not from W''s older rule');

select results_eq(
  $$ select * from public.admin_activation(90) $$,
  $$ values
    ('first_connection'::text, 5::bigint, 3::bigint, 1::bigint, 172800::bigint, 518400::bigint, 725760::bigint),
    ('first_alert_rule'::text, 5::bigint, 2::bigint, 1::bigint, 140400::bigint, 199800::bigint, 235440::bigint) $$,
  'admin_activation(90): O joins the cohort and connects at +240 h, with no rule');

select results_eq(
  $$ select * from public.admin_activation(1000) $$,
  $$ select * from public.admin_activation(366) $$,
  'admin_activation: a period over 366 days is lowered to 366, so L at 380 days stays out');

-- S and M both signed up inside two days and connected a real provider a minute later.
select results_eq(
  $$ select * from public.admin_activation(2) $$,
  $$ values
    ('first_connection'::text, 0::bigint, 0::bigint, 0::bigint, null::bigint, null::bigint, null::bigint),
    ('first_alert_rule'::text, 0::bigint, 0::bigint, 0::bigint, null::bigint, null::bigint, null::bigint) $$,
  'admin_activation(2): a super admin and the demo account are not counted, and a period with nobody still returns both rows');

delete from public.super_admins where user_id = 'a6390005-0000-4000-8000-000000000000';
update auth.users set raw_app_meta_data = raw_app_meta_data - 'stackdash_demo' where id = 'a6390006-0000-4000-8000-000000000000';

select results_eq(
  $$ select * from public.admin_activation(2) $$,
  $$ values
    ('first_connection'::text, 2::bigint, 2::bigint, 2::bigint, 60::bigint, 60::bigint, 60::bigint),
    ('first_alert_rule'::text, 2::bigint, 0::bigint, 0::bigint, null::bigint, null::bigint, null::bigint) $$,
  'admin_activation(2): the same two accounts count once they are no longer a super admin or the demo account');

-- N signed up 12 hours ago: inside a one day period, outside a zero day one.
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at)
values ('a6390009-0000-4000-8000-000000000000', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
        'activation-n@example.com', '{"user_name": "activation-n"}', '{"provider": "github", "providers": ["github"]}',
        now() - interval '12 hours', now() - interval '12 hours');

select results_eq(
  $$ select milestone, signed_up from public.admin_activation(0) $$,
  $$ values ('first_connection'::text, 1::bigint), ('first_alert_rule'::text, 1::bigint) $$,
  'admin_activation: a period of zero days is raised to one');

-- ---------------------------------------------------------------------------
-- As a signed-in workspace owner: no access.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims to '{"sub": "a6390001-0000-4000-8000-000000000000", "role": "authenticated"}';

select throws_ok(
  $$ select * from public.admin_activation(30) $$,
  '42501',
  null,
  'admin_activation: a workspace owner is refused');

reset request.jwt.claims;
reset role;

select * from finish();
rollback;
