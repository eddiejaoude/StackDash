import "server-only";

import { laterCompleteFrom } from "@/lib/dashboard/aggregate";
import type { DateRange, EventCount, HeadlineEvents, HeadlineEventTypes, HeadlineWindows } from "@/lib/dashboard/headline";
import { applyScope, type ScopeFilters } from "@/lib/filters/scope";
import { createClient } from "@/lib/supabase/server";

import { getAccountsFirstSyncedFrom, getWorkspaceScope, loadSnapshots, type SnapshotRead } from "./dashboard";

const DAY_MS = 86_400_000;

const MONEY_KINDS = ["revenue", "verified_spend", "estimated_spend"] as const;

const NO_ROWS: SnapshotRead = { rows: [], completeFrom: null };

/**
 * The snapshot rows the headline's money and daily signup totals read, narrowed to `scope`: the
 * money kinds and the declared daily totals, from the day before the previous window (that day's
 * reading is where the window's first amount starts) to today. Read on their own rather than from
 * the trend history, so the allowance and usage rows that make up most of a busy workspace's
 * history do not count toward the read cap.
 *
 * A week's money also needs the days before that, from the first day of its UTC month, of each
 * account first synced in them or later (#706): a running total read after a first sync's daily
 * amounts is netted against every day of its month (`buildMoneySeries`). Those days are a third
 * read, run beside the others once the accounts are known (`getAccountsFirstSyncedFrom`), and
 * skipped when there is none. Every other account's rows there change no figure, so they are not
 * read: the money read reaches its cap no sooner than without past days, and the past days have a
 * cap of their own.
 *
 * Each read keeps its own cap (`loadSnapshots`, 10,000 rows each, newest first): past it the
 * oldest days are left out, with a `dashboard.snapshots_truncated` warning, and `completeFrom`, the
 * latest of the reads' first whole days, is what the dashboard's notice names (#336). A cut inside
 * the previous window leaves it unavailable and the figures without their comparison. A cut in a
 * week's past days keeps the whole span of the running total read after them, so the window that
 * holds that span's edge is unavailable for its connection. Call only after `requireWorkspace` has
 * confirmed membership.
 */
export async function getHeadlineSnapshots(
  workspaceId: string,
  scope: ScopeFilters,
  windows: HeadlineWindows,
  eventTypes: HeadlineEventTypes,
): Promise<SnapshotRead> {
  const since = new Date(Date.parse(`${windows.previous.start}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
  const monthStart = `${since.slice(0, 7)}-01`;
  const pastDays = async (): Promise<SnapshotRead> => {
    if (windows.kind !== "week" || monthStart === since) return NO_ROWS;
    const accountIds = await getAccountsFirstSyncedFrom(workspaceId, monthStart);
    if (accountIds.length === 0) return NO_ROWS;
    return loadSnapshots(workspaceId, monthStart, "headline money past days", { kinds: MONEY_KINDS, accountIds, before: since });
  };
  const [workspaceScope, money, moneyBefore, dailyTotals] = await Promise.all([
    getWorkspaceScope(workspaceId),
    loadSnapshots(workspaceId, since, "headline money", { kinds: MONEY_KINDS }),
    pastDays(),
    eventTypes.signupDailyTotals.length === 0
      ? NO_ROWS
      : loadSnapshots(workspaceId, since, "headline signups", { kinds: ["usage"], metricKeys: eventTypes.signupDailyTotals }),
  ]);
  return {
    // Newest first: the past days all fall before `since`.
    rows: applyScope({ ...workspaceScope, snapshots: [...money.rows, ...moneyBefore.rows, ...dailyTotals.rows] }, scope).snapshots,
    completeFrom: laterCompleteFrom(laterCompleteFrom(money.completeFrom, moneyBefore.completeFrom), dailyTotals.completeFrom),
  };
}

/** A `headline_first_readings` row. Generated function types mark every returned column non-null. */
type FirstReadingRow = Readonly<{
  connection_id: string;
  // Null for a connection whose events are covered from before the day it was first read live (#724).
  snapshot_date: string | null;
  events_from: string;
}>;

/**
 * Signup and deploy counts per connection and event type for both headline windows, and each
 * connection's oldest reading and the day its events count from, for the included accounts the
 * scope leaves in view. One `headline_event_counts` call per window, each summing the daily event
 * rollup behind one membership check and returning at most one row per connection and type, and
 * one `headline_first_readings` call for every connection's oldest reading and events start on or
 * before the current window's first day, all run together. The rollup's days are UTC days, as the
 * windows' are, so a window's count is the same as counting its events. The oldest reading is read
 * on its own rather than from the trend history, whose newest first page cap would otherwise move
 * it forward in a busy workspace. Call only after `requireWorkspace` has confirmed membership.
 */
export async function getHeadlineEvents(
  workspaceId: string,
  scope: ScopeFilters,
  windows: HeadlineWindows,
  eventTypes: HeadlineEventTypes,
): Promise<HeadlineEvents> {
  const { accounts } = applyScope({ ...(await getWorkspaceScope(workspaceId)), snapshots: [] }, scope);
  if (accounts.length === 0) return { current: [], previous: [], firstReadings: new Map(), eventsFrom: new Map() };
  const accountIds = accounts.map((account) => account.id);
  const supabase = await createClient();
  const count = async (range: DateRange): Promise<EventCount[]> => {
    const { data, error } = await supabase.rpc("headline_event_counts", {
      p_workspace_id: workspaceId,
      p_account_ids: accountIds,
      p_type_ids: [...eventTypes.signups, ...eventTypes.deploys],
      p_start: range.start,
      p_end: range.end,
    });
    if (error) throw new Error("Failed to count activity events", { cause: error });
    return data;
  };
  // Only "on or before the current window's first day" matters, so later readings are not read.
  const firstReadings = async (): Promise<readonly FirstReadingRow[]> => {
    const { data, error } = await supabase.rpc("headline_first_readings", {
      p_workspace_id: workspaceId,
      p_account_ids: accountIds,
      p_on_or_before: windows.current.start,
    });
    if (error) throw new Error("Failed to read the connections' first snapshots", { cause: error });
    return data;
  };
  const [current, previous, readings] = await Promise.all([count(windows.current), count(windows.previous), firstReadings()]);
  return {
    current,
    previous,
    firstReadings: new Map(readings.flatMap((row) => (row.snapshot_date === null ? [] : [[row.connection_id, row.snapshot_date] as const]))),
    eventsFrom: new Map(readings.map((row) => [row.connection_id, row.events_from])),
  };
}
