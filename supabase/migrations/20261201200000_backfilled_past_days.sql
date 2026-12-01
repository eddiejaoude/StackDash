-- Backfilled past days (#706). An account's first sync may store a value for each of the 62 UTC
-- days before it (`AdapterMetric.forDate`, src/lib/adapters/backfill.ts), under that day's
-- snapshot_date. Such a row is the only kind stored for a day before the day it was read on:
-- every live reading's snapshot_date is its own retrieval day (src/lib/jobs/ingest.ts). A
-- running total's past day is a daily amount: its period is exactly its snapshot_date's UTC day.
-- Two readers change, with the same arguments, results, and privileges, and one index is added.
--
-- * headline_first_readings (last 20261112100902_headline_first_readings_connection_probe.sql)
--   reads only rows stored on the day they were read, so a connection's first reading stays the
--   first day it was read live. Deploy and signup counts start there (src/lib/dashboard/headline.ts,
--   `eventsOf`), because events are not backfilled further than each adapter's own first sync
--   lookback. Not external_accounts.first_synced_at: an account connected before #677 holds its
--   created_at there (20261201130100_external_account_first_synced_at_backfill.sql).
-- * usage_snapshots_connection_live_date_idx keeps that probe to one index entry. On
--   usage_snapshots_connection_date_idx it walked every backfilled row of a connection before its
--   first live one, and kept doing so for the 13 months retention keeps them: on 73,016 synthetic
--   rows (nine connections read daily for 13 months, eleven connected with 62 backfilled days,
--   25,544 backfilled rows) one call went from 0.07 to 0.13 ms to 3.3 to 3.5 ms. With the partial
--   index it is 0.05 to 0.24 ms. Its predicate is the probe's own filter, so the planner proves it
--   for the function's generic plan too. Every live row is in it, so each sync writes one more
--   index entry per snapshot.
-- * usage_snapshot_monthly_latest (last 20261112095001_usage_snapshot_monthly_latest_lookup.sql)
--   also returns every daily amount in the window, so the monthly trend can sum a backfilled
--   month's days (src/lib/dashboard/trends.ts). A daily amount is its own group in the same hash
--   aggregate, so the window is still scanned once. The latest row per month is then taken over
--   the other rows only, which returns the same row as before: a daily amount is stored for a day
--   before its first sync, so every live row of its month is newer, and a month with no live row
--   returns all of its daily amounts, its latest one included. Its cost grows with the rows it
--   returns: on 43,416 rows with one backfilled connection (744 daily amounts) a call went from
--   20.6 to 21.0 ms to 24.5 to 39.8 ms and from 1,452 to 2,160 rows; on the 73,016 rows above
--   from 25.1 to 26.2 ms to 79.2 to 81.4 ms and from 3,052 to 27,760 rows, which is past the
--   monthly read's 10,000 row cap (`loadMonthlySnapshots`), so the oldest months are left out and
--   the chart says so (#336). Returning daily amounts only for months with no live row cost a sort
--   and was slower (89 to 97 ms for 20,160 rows).
--
-- All measured with explain (analyze, buffers) and quoted on #706.

create index usage_snapshots_connection_live_date_idx on public.usage_snapshots (connection_id, snapshot_date)
  where snapshot_date = (retrieved_at at time zone 'UTC')::date;

create or replace function public.headline_first_readings(p_workspace_id uuid, p_account_ids uuid[], p_on_or_before date)
returns table (connection_id uuid, snapshot_date date)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.has_workspace_role(p_workspace_id, 'viewer') then
    return;
  end if;
  return query
    select c.connection_id, f.snapshot_date
    from (
      select a.connection_id, array_agg(a.id) as account_ids
      from public.external_accounts a
      where a.workspace_id = p_workspace_id
        and a.id = any (p_account_ids)
      group by a.connection_id
    ) c
    cross join lateral (
      select s.snapshot_date
      from public.usage_snapshots s
      where s.connection_id = c.connection_id
        and s.external_account_id = any (c.account_ids)
        and s.snapshot_date <= p_on_or_before
        and s.snapshot_date = (s.retrieved_at at time zone 'UTC')::date
      order by s.snapshot_date
      limit 1
    ) f;
end;
$$;

create or replace function public.usage_snapshot_monthly_latest(p_workspace_id uuid, p_since date)
  returns setof public.usage_snapshots
  language plpgsql
  stable
  security definer
  set search_path = ''
as $$
begin
  if not public.has_workspace_role(p_workspace_id, 'viewer') then
    return;
  end if;
  return query
    select s.*
    from (
      select u.external_account_id, u.metric_key, max(u.snapshot_date) as snapshot_date
      from public.usage_snapshots u
      where u.workspace_id = p_workspace_id
        and u.snapshot_date >= p_since
      group by u.external_account_id, u.metric_key, date_trunc('month', u.snapshot_date::timestamp), u.currency, u.unit,
        case
          when u.snapshot_date < (u.retrieved_at at time zone 'UTC')::date
            and u.period_start = u.snapshot_date::timestamp at time zone 'UTC'
            and u.period_end = (u.snapshot_date + 1)::timestamp at time zone 'UTC'
          then u.snapshot_date
        end
    ) latest
    cross join lateral (
      select r.*
      from public.usage_snapshots r
      where r.external_account_id = latest.external_account_id
        and r.metric_key = latest.metric_key
        and r.snapshot_date = latest.snapshot_date
      limit 1
    ) s;
end;
$$;
