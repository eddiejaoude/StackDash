-- Backfilled past days (#706). An account's first sync may store a value for each of the 62 UTC
-- days before it (`AdapterMetric.forDate`, src/lib/adapters/backfill.ts), under that day's
-- snapshot_date. Such a row is the only kind stored for a day before the day it was read on:
-- every live reading's snapshot_date is its own retrieval day (src/lib/jobs/ingest.ts). A
-- running total's past day is a daily amount: its period is exactly its snapshot_date's UTC day.
-- Two readers change, with the same arguments, results, and privileges.
--
-- * headline_first_readings (last 20261112100902_headline_first_readings_connection_probe.sql)
--   reads only rows stored on the day they were read, so a connection's first reading stays the
--   first day it was read live. Deploy and signup counts start there (src/lib/dashboard/headline.ts,
--   `eventsOf`), because events are not backfilled further than each adapter's own first sync
--   lookback. Not external_accounts.first_synced_at: an account connected before #677 holds its
--   created_at there (20261201130100_external_account_first_synced_at_backfill.sql).
--   On usage_snapshots_connection_date_idx the probe now walks a backfilled connection's past days
--   before its first live row, at most 62 days times its metrics: on 73,016 synthetic rows (nine
--   connections read daily for 13 months, eleven connected with 62 past days, 25,544 past day
--   rows) one call went from 0.08 to 0.12 ms to 4.0 to 5.8 ms, inside the 100 ms budget for an
--   interactive read. No index is added for it: a partial index whose predicate names retrieved_at
--   makes every later sync of a day, an upsert that moves retrieved_at (`upsertSnapshots`,
--   src/lib/jobs/store.ts), a non-HOT update that writes an entry in every index of the table
--   (1,000 of 1,000 updates HOT without it, 0 with it).
-- * usage_snapshot_monthly_latest (last 20261112095001_usage_snapshot_monthly_latest_lookup.sql)
--   also returns, per account, metric, currency or unit, and UTC month, one row for a first
--   sync's daily amounts, so the monthly trend can show a backfilled month (src/lib/dashboard/
--   trends.ts). When the month's daily amounts run from its first day with none missing, the row
--   is the last day's, with period_start moved to the month's first day and amount_minor and value
--   summed: the month to date they make through that day. When a day is missing, it is the first
--   day's own row, the month to date through the first day only. A month whose first day has no
--   daily amount (the part month before the first sync's backfillFrom, or before p_since) returns
--   none. The latest row per month is taken over the other rows only, which returns the same row
--   as before: a daily amount is stored for a day before its first sync, so every live row of its
--   month is newer. The daily amounts are grouped in the same scan and hash aggregate as the other
--   rows, so the rows returned grow by at most one per backfilled metric and month, not one per
--   day. The trend reads it in pages of 1,000 rows (`loadMonthlySnapshots`), each running the
--   function again. On 43,416 synthetic rows with one connection backfilled (744 past day rows)
--   the whole read went from 2 pages, 1,452 rows, 23 to 24 ms to 2 pages, 1,440 rows, 30 to 32 ms;
--   on the 73,016 rows above from 4 pages, 3,052 rows, 89 to 95 ms to 4 pages, 3,040 rows, 128 to
--   135 ms: the time is the scan and grouping every page repeats, about 22 ms before and 32 ms
--   now, not the rows returned. That is past the 100 ms target for an interactive read, and
--   grouping once per read instead of once per page is #673. Returning every daily amount instead
--   took 10 pages and stopped at the 10,000 row cap (797 to 808 ms).
--
-- All measured with explain (analyze, buffers) and quoted on #706.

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
    select (picked.s).*
    from (
      select u.external_account_id, u.metric_key, g.month, g.daily_amount,
        min(u.snapshot_date) as first_day, max(u.snapshot_date) as last_day, count(*) as days,
        sum(u.amount_minor)::bigint as amount_minor, sum(u.value) as value
      from public.usage_snapshots u
      cross join lateral (
        select date_trunc('month', u.snapshot_date::timestamp) as month,
          coalesce(
            u.snapshot_date < (u.retrieved_at at time zone 'UTC')::date
              and u.period_start = u.snapshot_date::timestamp at time zone 'UTC'
              and u.period_end = (u.snapshot_date + 1)::timestamp at time zone 'UTC',
            false) as daily_amount
      ) g
      where u.workspace_id = p_workspace_id
        and u.snapshot_date >= p_since
      group by u.external_account_id, u.metric_key, g.month, u.currency, u.unit, g.daily_amount
    ) grouped
    cross join lateral (
      -- Daily amounts are whole from the month's first day through their last day when there is
      -- one for every day in between (one row per account, metric, and day).
      select grouped.daily_amount and grouped.days = extract(day from grouped.last_day) as whole
    ) month_to_date
    cross join lateral (
      select r
      from public.usage_snapshots r
      where r.external_account_id = grouped.external_account_id
        and r.metric_key = grouped.metric_key
        and r.snapshot_date = case
          when grouped.daily_amount and not month_to_date.whole then grouped.first_day
          else grouped.last_day
        end
      limit 1
    ) found
    cross join lateral (
      select case
        when month_to_date.whole then jsonb_populate_record(found.r, jsonb_build_object(
          'period_start', grouped.month at time zone 'UTC',
          'amount_minor', grouped.amount_minor,
          'value', grouped.value))
        else found.r
      end as s
      offset 0
    ) picked
    where not grouped.daily_amount
      or grouped.first_day = grouped.month::date;
end;
$$;
