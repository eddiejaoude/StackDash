-- Activation figures for the super admin page (#639, the in-house option chosen on that issue): how
-- long people who signed up recently took to reach a first connection and a first alert rule.
-- Grant model: see 20261031090000_tenancy.sql; shaped like 20261112101200_super_admin_overview.sql.
--
-- Security definer with an empty search_path, executable by the service role only. The app calls it
-- from src/lib/data/admin.ts after requireSuperAdmin() has checked the signed-in user. It returns
-- counts and percentile durations: no email, name, or user id.
--
-- Every milestone is already a timestamped row, so nothing new is recorded:
--
-- * Signing up is auth.users.created_at: GitHub OAuth is the only way in, so it is the first sign-in.
--   Super admins (is_super_admin_user, the one definition of an operator in the database) and the
--   local demo account (app_metadata.stackdash_demo = true, DEMO_USER_MARKER in
--   src/lib/demo/sign-in.ts) are left out.
-- * A real connection is one that is not pending and does not hold the simulated providers' scope
--   (simulated:read, SIMULATED_SCOPE in src/lib/adapters/simulated/marker.ts), so sample data and
--   the demo seed never count. A revoked connection still counts: the person did connect.
-- * First connection: the earliest created_at of a real connection the person created.
-- * First alert rule: rules belong to a workspace, not a person. For each membership, the latest of
--   when the person joined, the workspace's first rule, and its first real connection; then the
--   earliest of those. So an invited member is counted from the day they joined, and a rule in a
--   workspace with only simulated connections, which watches made up data, never counts.
--
-- Known gaps: a deleted connection or rule leaves no row, so it is not counted. A super admin who has
-- not opened an admin page since super_admins was added has no row there yet and is counted. Someone
-- who signed up recently may still get there, so a short period reads low. With one person reached,
-- each percentile is that person's own time, and the same page's Workspaces panel lists personal
-- workspaces newest first, so a super admin can tell whose time it is; with two, the 75th and 90th
-- percentiles lie between their two times. Nothing is held back below a minimum number of people.

create function public.admin_activation(p_days integer)
  returns table (
    milestone text,
    signed_up bigint,
    reached bigint,
    reached_within_day bigint,
    p50_seconds bigint,
    p75_seconds bigint,
    p90_seconds bigint
  )
  language sql
  stable
  security definer
  set search_path = ''
as $$
  with cohort as (
    -- The period is clamped to 1..366 days, and a missing one is 30.
    select u.id, u.created_at
    from auth.users u
    where u.created_at >= now() - make_interval(days => least(greatest(coalesce(p_days, 30), 1), 366))
      and not public.is_super_admin_user(u.id)
      and (u.raw_app_meta_data -> 'stackdash_demo') is distinct from 'true'::jsonb
  ),
  -- Not materialized, so both lookups below keep their index: connections_created_by_idx and
  -- connections_workspace_provider_idx (20261031090100_integrations.sql).
  real_connections as not materialized (
    select c.workspace_id, c.created_by, c.created_at
    from public.connections c
    where c.status <> 'pending'
      and not (c.granted_scopes @> array['simulated:read'])
  ),
  reached_at as (
    select
      u.id,
      u.created_at,
      (select min(c.created_at) from real_connections c where c.created_by = u.id) as first_connection_at,
      (
        -- greatest() ignores nulls, so the two `is not null` conditions are what keep a workspace
        -- without a rule or without a real connection from counting.
        select min(greatest(m.created_at, w.first_rule_at, w.first_real_at))
        from public.workspace_members m
        cross join lateral (
          select
            (select min(a.created_at) from public.alert_rules a where a.workspace_id = m.workspace_id) as first_rule_at,
            (select min(c.created_at) from real_connections c where c.workspace_id = m.workspace_id) as first_real_at
        ) w
        where m.user_id = u.id
          and w.first_rule_at is not null
          and w.first_real_at is not null
      ) as first_alert_rule_at
    from cohort u
  ),
  elapsed as (
    select r.id, 'first_connection' as milestone, extract(epoch from r.first_connection_at - r.created_at)::double precision as seconds
    from reached_at r
    union all
    select r.id, 'first_alert_rule', extract(epoch from r.first_alert_rule_at - r.created_at)::double precision
    from reached_at r
  )
  -- Both milestones always come back, in this order, even for a period nobody signed up in.
  select
    k.milestone,
    count(e.id),
    count(e.seconds),
    count(*) filter (where e.seconds <= 86400),
    round(percentile_cont(0.5) within group (order by e.seconds))::bigint,
    round(percentile_cont(0.75) within group (order by e.seconds))::bigint,
    round(percentile_cont(0.9) within group (order by e.seconds))::bigint
  from (values (1, 'first_connection'), (2, 'first_alert_rule')) k (position, milestone)
  left join elapsed e on e.milestone = k.milestone
  group by k.position, k.milestone
  order by k.position;
$$;

revoke execute on function public.admin_activation(integer) from public, anon, authenticated;
grant execute on function public.admin_activation(integer) to service_role;
