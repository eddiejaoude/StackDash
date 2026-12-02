-- Events covered from (#724). An account's first sync reads 62 days of events, the depth #706 reads
-- usage and spend to (BACKFILL_DAYS in src/lib/adapters/backfill.ts), in the adapter's bounded
-- pages, so a busy account catches up over several syncs. The headline's deploy and signup counts
-- and the public metrics' event counts need to know when that read has reached its start.
--
-- * external_accounts.events_covered_from: the first UTC day from which every event the account's
--   adapter polls is stored. The sync job writes it once (ingestSyncResult in
--   src/lib/jobs/ingest.ts), in the same update as the account's sync cursor, from the first sync
--   whose adapter reports that its event read reached its start without stopping at a page cap: the
--   first sync's backfillFrom, or the day a later sync caught up from. Supabase is covered from the
--   day of its first sync only when that sync's read starts at 00:00 UTC, as auth log retention
--   allows on Pro and above, and Stripe from the first whole day its
--   30 days of events reach back to. Null until then, and for an account first synced before this
--   change, which counts as before: from its first live day on the dashboard, and in public metrics
--   as events_history_legacy below says. Never the oldest stored event for a later account: a quiet
--   project has no early events, and a read cut at a page cap stores the newest events of each list
--   it reads, not every list's oldest ones.
--   Expand step only. Members read it with the rest of the account row (table-wide select,
--   20261031090100_integrations.sql); nobody writes it through the Data API: authenticated keeps
--   update (included, project_id) and nothing else.
-- * external_accounts.events_history_legacy: true for every account whose first sync had completed
--   (first_synced_at set) when this migration ran, false for every other and for every account
--   added after it. Such an account was read by adapters that report no coverage, 7 or 30 days
--   back, and its later syncs read on from its cursor, so it has no coverage day unless a lost
--   cursor makes one read back again. Its public metrics' event counts keep the history start they
--   had, the earlier of its connection's creation and its oldest stored event (eventHistoryStart in
--   src/lib/public-metrics/engine.ts), so the 30 day counts it shows stay (decided on #724). That
--   event can make a read cut at a page cap look complete, a risk these accounts already carried.
--   A marker set here rather than a time in code, because no time written in the code can know
--   when this runs in production: one before the deploy gives every account first synced in
--   between the stricter rule and takes its counts away, one after it gives accounts the new
--   adapters read the old rule. This runs in the release that brings those adapters, before its
--   deployment is promoted (docs/operations/deploy.md), so the only account it misses is one the
--   previous deployment first syncs in between, or while this update runs: it keeps false, and its
--   counts wait for its connection's creation, which understates, never overstates.
--   Nothing writes it after this migration; nobody can through the Data API (authenticated keeps
--   update (included, project_id) and nothing else), and members read it with the rest of the row.
--   Setting it moves the set rows' updated_at (external_accounts_set_updated_at), which nothing
--   reads, and the table sends no live refresh (20261122210934_live_refresh_broadcast.sql).
-- * headline_first_readings (last 20261201200000_backfilled_past_days.sql) also returns
--   events_from, the first UTC day a connection's deploy and signup counts start
--   (src/lib/dashboard/headline.ts, `eventsOf`): once every one of its accounts passed in is
--   covered on or before the day, the latest of their events_covered_from, or its first live
--   reading when that is earlier; otherwise its first live reading. The counts are per connection,
--   so one account still catching up, or first synced before this change, keeps the connection on
--   its first live reading: counted from a covered account's day, its short previous window would
--   overstate the change. A connection covered from before the day now has a row even when it was
--   first read live after it, with a null snapshot_date. snapshot_date keeps its meaning, the first
--   live reading, which the money figures' comparison dates still read (#689): an account covered
--   for events has not read its spend any further back. A result column cannot be added by create
--   or replace, so the function is dropped and created again in this transaction, with the same
--   arguments and privileges. Code that reads only the two old columns keeps working; a row with a
--   null snapshot_date exists only once this change's sync has written events_covered_from.
--   The coverage dates come from the external_accounts rows the function already groups, so the
--   probe on usage_snapshots_connection_date_idx is unchanged.

alter table public.external_accounts add column events_covered_from date;

comment on column public.external_accounts.events_covered_from is
  'First UTC day from which every event the account''s adapter polls is stored (#724). Written once by the sync job when the adapter reports its event read reached its start without stopping at a page cap; null until then.';

alter table public.external_accounts add column events_history_legacy boolean not null default false;

comment on column public.external_accounts.events_history_legacy is
  'True for an account first synced before events_covered_from was recorded (#724): its public event counts keep the earlier of its connection''s creation and its oldest stored event as their history start. Set once by the migration that adds it; false for every later account.';

update public.external_accounts set events_history_legacy = true where first_synced_at is not null;

drop function public.headline_first_readings(uuid, uuid[], date);

create function public.headline_first_readings(p_workspace_id uuid, p_account_ids uuid[], p_on_or_before date)
returns table (connection_id uuid, snapshot_date date, events_from date)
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
    select c.connection_id, f.snapshot_date, least(f.snapshot_date, c.events_covered_from)
    from (
      select a.connection_id, array_agg(a.id) as account_ids,
        -- Counted, not bool_and, which would skip an account with no coverage at all.
        case when count(*) = count(*) filter (where a.events_covered_from <= p_on_or_before)
          then max(a.events_covered_from) end as events_covered_from
      from public.external_accounts a
      where a.workspace_id = p_workspace_id
        and a.id = any (p_account_ids)
      group by a.connection_id
    ) c
    left join lateral (
      select s.snapshot_date
      from public.usage_snapshots s
      where s.connection_id = c.connection_id
        and s.external_account_id = any (c.account_ids)
        and s.snapshot_date <= p_on_or_before
        and s.snapshot_date = (s.retrieved_at at time zone 'UTC')::date
      order by s.snapshot_date
      limit 1
    ) f on true
    where f.snapshot_date is not null
      or c.events_covered_from is not null;
end;
$$;

-- Supabase's default privileges grant execute on every new public function to anon, authenticated,
-- and service_role, so all three are revoked before authenticated gets it back.
revoke execute on function public.headline_first_readings(uuid, uuid[], date)
  from public, anon, authenticated, service_role;
grant execute on function public.headline_first_readings(uuid, uuid[], date) to authenticated;
