-- The monthly trend's rows in one call (#673). The dashboard read usage_snapshot_monthly_latest
-- (last 20261201200000_backfilled_past_days.sql) in pages of 1,000 rows, PostgREST's max_rows
-- (`loadMonthlySnapshots`, src/lib/data/dashboard.ts), and every page ran the function again: the
-- scan, the grouping, one unique key lookup per group, and a sort of every group to keep 1,000 of
-- them. At the 10,000 row cap that is ten requests, one after another, each grouping the whole 13
-- months.
--
-- usage_snapshot_monthly_latest_rows calls it once and returns its newest p_limit rows, by
-- snapshot_date and then id as the pages were, in one row: `rows`, an array of whole
-- usage_snapshots rows, and `complete`, false when usage_snapshot_monthly_latest had more rows
-- than that. max_rows bounds the rows of a response, and this one is a single row, so p_limit
-- (1 to 10,000, the snapshot reads' cap) bounds the array instead. The function reads one row
-- past p_limit to tell a read cut at the cap from one that ends there, so a read of exactly
-- p_limit rows is complete, where a full last page could not say.
--
-- * One row holding the array, not the array alone: PostgREST answers a function that returns
--   one value with `json_agg(value)->0`, which parses the whole body again to take its first
--   element, while a set returning function's rows go through `json_agg` alone. The same reason
--   keeps `.single()` off the call. Timed in psql on the seed below, as PostgREST runs them: 92
--   to 106 ms for the array alone, 76 to 85 ms for one row holding it.
-- * Whole rows, not the 17 columns the dashboard reads: the generated types then describe the
--   array, so nothing parses it at run time and no second list of the columns has to follow
--   SnapshotInput (src/lib/dashboard/aggregate.ts). They carry workspace_id, created_at,
--   updated_at, and provenance_endpoint as well: 7.0 MB for 10,000 rows against 5.3 MB for the
--   ten pages, which selected their columns. A json array of only those 17 columns was 4.8 MB in
--   75 to 92 ms, and would need that column list here and a schema to parse it.
-- * security invoker: the membership check is usage_snapshot_monthly_latest's own, so a
--   non-member gets an empty array, complete, as from the pages.
-- * usage_snapshot_monthly_latest itself is unchanged and stays executable by authenticated, so
--   the deployment before this one keeps paging it until it is replaced.
--
-- Measured on the local stack with the monthly seed of e2e/snapshot-cap.spec.ts (one account,
-- 800 metrics on the first day of each of the trend's 13 months: 10,400 rows, each its own
-- group), as a member. `loadMonthlySnapshots` through PostgREST, nine runs after one to warm up:
-- from 10 requests in 505 to 536 ms (median 525 ms) to 1 request in 117 to 123 ms (median
-- 121 ms). The database's own time, with explain analyze of each statement as PostgREST runs it:
-- from 418 to 422 ms for the ten pages (38 to 47 ms each) to 62 to 75 ms for the call. Both
-- return the same 10,000 rows, newest first, and say the read stopped at the cap. Quoted on #673.

create function public.usage_snapshot_monthly_latest_rows(p_workspace_id uuid, p_since date, p_limit integer)
  returns table (rows public.usage_snapshots[], complete boolean)
  language plpgsql
  stable
  security invoker
  set search_path = ''
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 10000 then
    raise exception 'p_limit must be between 1 and 10000' using errcode = 'invalid_parameter_value';
  end if;
  return query
    select coalesce((array_agg(newest.l order by (newest.l).snapshot_date desc, (newest.l).id))[1:p_limit], '{}'),
      count(*) <= p_limit
    from (
      select l
      from public.usage_snapshot_monthly_latest(p_workspace_id, p_since) l
      order by l.snapshot_date desc, l.id
      limit p_limit + 1
    ) newest;
end;
$$;

revoke execute on function public.usage_snapshot_monthly_latest_rows(uuid, date, integer) from public, anon, authenticated, service_role;
grant execute on function public.usage_snapshot_monthly_latest_rows(uuid, date, integer) to authenticated;
