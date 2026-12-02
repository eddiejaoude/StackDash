import "server-only";

import { cache } from "react";

import { addUtcDays } from "@/lib/alerts/anomaly";
import type { AccountInput, ConnectionInput, ProjectInput, SnapshotInput } from "@/lib/dashboard/aggregate";
import { applyScope, type ScopeFilters } from "@/lib/filters/scope";
import { log } from "@/lib/log/logger";
import { readAllByIdChunks, readAllPages, type PagedRows } from "@/lib/supabase/paging";
import { createClient } from "@/lib/supabase/server";

/** The workspace's connections, included accounts, and projects: what the scope filter offers. */
export type WorkspaceScope = Readonly<{
  connections: ConnectionInput[];
  accounts: AccountInput[];
  projects: ProjectInput[];
}>;

/**
 * A snapshot read's rows, newest first, and the first UTC day from which they are whole (#336): null
 * when the read holds every row from its start. A read stopped at the cap may hold only some rows
 * of its oldest day, so it is whole only from the day after.
 */
export type SnapshotRead = Readonly<{ rows: SnapshotInput[]; completeFrom: string | null }>;

/** `snapshots` are whole from `completeFrom` (`SnapshotRead`), which the dashboard's notice names (#336). */
export type DashboardData = WorkspaceScope & Readonly<{ snapshots: SnapshotInput[]; completeFrom: string | null }>;

// Snapshots are read in pages of PostgREST's row cap (readAllPages), up to a hard cap. The monthly
// trend's rollup (`loadMonthlySnapshots`) has the same cap, but counts one row per account, metric,
// and month, so it is reached only past about 770 account and metric pairs. Its function refuses a
// limit over 10,000 (supabase/migrations/20261202130000_usage_snapshot_monthly_latest_rows.sql), so
// a higher cap needs a migration as well.
const SNAPSHOT_MAX_ROWS = 10_000;

/** A capped read, newest first, as a `SnapshotRead`. A stopped read holds SNAPSHOT_MAX_ROWS rows, so it has an oldest row. */
function snapshotRead({ rows, complete }: PagedRows<SnapshotInput>): SnapshotRead {
  const oldest = rows.at(-1);
  return { rows, completeFrom: complete || oldest === undefined ? null : addUtcDays(oldest.snapshot_date, 1) };
}

// Bounds for the small lists. A workspace in the MVP has a handful of each. The dashboard's "Sync
// now" (#267) queues at most as many connections as it lists.
export const CONNECTIONS_LIMIT = 100;
const ACCOUNTS_LIMIT = 1000;
const PROJECTS_LIMIT = 500;

// granted_scopes says whether the provider simulator made the connection (#131); last_sync_requested_at
// drives the stale notice's Sync now cooldown (#267).
const CONNECTION_COLUMNS =
  "id, provider, display_name, status, last_synced_at, last_sync_requested_at, poll_interval_seconds, granted_scopes";
const ACCOUNT_COLUMNS = "id, connection_id, display_name, project_id";
const PROJECT_COLUMNS = "id, name";
const SNAPSHOT_COLUMNS =
  "connection_id, external_account_id, metric_key, kind, label, snapshot_date, value, unit, amount_minor, currency, period_start, period_end, point_at, resets_at, retrieved_at, provenance_source, pricing_source";

/** Optional narrowing of a snapshot read on top of the workspace and `sinceDate`. */
export type SnapshotReadFilters = Readonly<{
  /** Only rows of these kinds. */
  kinds?: readonly SnapshotInput["kind"][];
  /** Only rows of these metrics. */
  metricKeys?: readonly string[];
  /** Only rows of these accounts, read in lists of ID_FILTER_CHUNK_SIZE so no request URL outgrows the gateway's limit. */
  accountIds?: readonly string[];
  /** Only rows dated before this UTC day. */
  before?: string;
}>;

/** Newest day first, a snapshot read's order; rows of one day keep the order they were read in. */
function newestDayFirst(a: SnapshotInput, b: SnapshotInput): number {
  if (a.snapshot_date === b.snapshot_date) return 0;
  return a.snapshot_date < b.snapshot_date ? 1 : -1;
}

/**
 * The workspace's snapshots dated `sinceDate` or later, newest first, as one paged query on the
 * `(workspace_id, snapshot_date desc)` index, and the first day the read holds in full (#336).
 * `purpose` names the caller in the truncation warning. `accountIds` splits the query into one per
 * list of ids (`readAllByIdChunks`), merged under the same cap.
 */
export async function loadSnapshots(
  workspaceId: string,
  sinceDate: string,
  purpose: string,
  { kinds, metricKeys, accountIds, before }: SnapshotReadFilters = {},
): Promise<SnapshotRead> {
  const supabase = await createClient();
  const readOf = (ids: readonly string[] | undefined) =>
    readAllPages(async (from, to) => {
      let query = supabase
        .from("usage_snapshots")
        .select(SNAPSHOT_COLUMNS)
        .eq("workspace_id", workspaceId)
        .gte("snapshot_date", sinceDate);
      if (kinds !== undefined) query = query.in("kind", kinds);
      if (metricKeys !== undefined) query = query.in("metric_key", metricKeys);
      if (ids !== undefined) query = query.in("external_account_id", ids);
      if (before !== undefined) query = query.lt("snapshot_date", before);
      const { data, error } = await query
        .order("snapshot_date", { ascending: false })
        .order("id", { ascending: true })
        .range(from, to);
      if (error) throw new Error("Failed to load usage snapshots", { cause: error });
      return data;
    }, SNAPSHOT_MAX_ROWS);
  const read =
    accountIds === undefined
      ? await readOf(undefined)
      : await readAllByIdChunks<SnapshotInput>(accountIds, readOf, newestDayFirst, SNAPSHOT_MAX_ROWS);
  // Newest first, so what was left out is the oldest history; current values are still shown, and
  // the dashboard names the day from which each part is whole (#336).
  if (!read.complete) log.warn("dashboard.snapshots_truncated", { workspaceId, purpose, rows: read.rows.length });
  return snapshotRead(read);
}

/**
 * Each account's latest snapshot per metric, currency or unit, and UTC month from `sinceDate`, newest
 * first: everything the monthly trend sums (#317), and the first day the read holds in full (#336).
 * Grouped in the database (`usage_snapshot_monthly_latest`), so the read grows with months, not
 * days, and a long history no longer pushes the oldest months past the cap. One call groups once
 * and returns the newest SNAPSHOT_MAX_ROWS rows in one response (`usage_snapshot_monthly_latest_rows`,
 * #673), with whether it left any out, so a read of exactly SNAPSHOT_MAX_ROWS rows is complete. The
 * function reads nothing for a non-member.
 */
export async function loadMonthlySnapshots(workspaceId: string, sinceDate: string): Promise<SnapshotRead> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("usage_snapshot_monthly_latest_rows", {
    p_workspace_id: workspaceId,
    p_since: sinceDate,
    p_limit: SNAPSHOT_MAX_ROWS,
  });
  if (error) throw new Error("Failed to load the monthly snapshots", { cause: error });
  // The function returns one row whatever the workspace holds. Not `.single()`: PostgREST answers
  // that by parsing the whole body again to take its first element.
  const [read] = data;
  if (read === undefined) throw new Error("The monthly snapshots read returned no row");
  // Newest first, so what was left out is the oldest months.
  if (!read.complete) log.warn("dashboard.snapshots_truncated", { workspaceId, purpose: "monthly trend", rows: read.rows.length });
  return snapshotRead(read);
}

/**
 * Every snapshot of the dashboard window starting at `sinceDate`, unscoped, read once per request
 * (#263). The dashboard's cards and the daily trend charts both need these rows, so
 * `getDashboardData` and `getTrendData` share this one read instead of each issuing their own; the
 * key is the primitive pair, so callers must pass the same `snapshotWindowStart(now)` string.
 * Callers must not mutate the returned rows, which every caller in the request shares.
 */
export const loadDashboardSnapshots = cache(
  (workspaceId: string, sinceDate: string): Promise<SnapshotRead> => loadSnapshots(workspaceId, sinceDate, "dashboard"),
);

/**
 * Connections, the accounts included in the workspace's views, and projects, unfiltered. Row level
 * security limits every query to members; the explicit workspace filter keeps each one on its
 * index. Call only after `requireWorkspace` has confirmed membership.
 */
export const getWorkspaceScope = cache(async (workspaceId: string): Promise<WorkspaceScope> => {
  const supabase = await createClient();
  const [connections, accounts, projects] = await Promise.all([
    supabase
      .from("connections")
      .select(CONNECTION_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(CONNECTIONS_LIMIT),
    supabase
      .from("external_accounts")
      .select(ACCOUNT_COLUMNS)
      .eq("workspace_id", workspaceId)
      .eq("included", true)
      .order("display_name", { ascending: true })
      .order("id", { ascending: true })
      .limit(ACCOUNTS_LIMIT),
    supabase
      .from("projects")
      .select(PROJECT_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("name", { ascending: true })
      .limit(PROJECTS_LIMIT),
  ]);
  if (connections.error) throw new Error("Failed to load connections", { cause: connections.error });
  if (accounts.error) throw new Error("Failed to load external accounts", { cause: accounts.error });
  if (projects.error) throw new Error("Failed to load projects", { cause: projects.error });
  return { connections: connections.data, accounts: accounts.data, projects: projects.data };
});

/**
 * The ids of the workspace's included accounts first synced on or after the UTC day `day`, or not
 * yet (#706): the only accounts that can hold a first sync's past days dated `day` or later, since
 * every past day falls before its account's first sync. A first sync stores its rows before it
 * sets `first_synced_at` (`ingestSyncResult`), so an account whose first sync stopped in between
 * holds past days with none set until its retry. An account connected before #677 holds its
 * `created_at` there, from before it could store any past day. Call only after `requireWorkspace`
 * has confirmed membership.
 */
export async function getAccountsFirstSyncedFrom(workspaceId: string, day: string): Promise<string[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("external_accounts")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("included", true)
    .or(`first_synced_at.is.null,first_synced_at.gte."${day}T00:00:00.000Z"`)
    .order("id", { ascending: true })
    .limit(ACCOUNTS_LIMIT);
  if (error) throw new Error("Failed to load the accounts first synced since a day", { cause: error });
  return data.map((account) => account.id);
}

/**
 * Everything the dashboard reduces, narrowed to `scope`: connections, included accounts, projects
 * (all of them, for names), and snapshots dated `sinceDate` or later (see `snapshotWindowStart`),
 * whole from `completeFrom`. The read is the whole workspace's, so a narrower scope is whole from
 * the same day. The snapshots come from `loadDashboardSnapshots`, so the trend charts reuse them
 * without a second query (#263). Call only after `requireWorkspace` has confirmed membership.
 */
export async function getDashboardData(workspaceId: string, sinceDate: string, scope: ScopeFilters): Promise<DashboardData> {
  const [workspaceScope, { rows, completeFrom }] = await Promise.all([
    getWorkspaceScope(workspaceId),
    loadDashboardSnapshots(workspaceId, sinceDate),
  ]);
  return { ...applyScope({ ...workspaceScope, snapshots: rows }, scope), projects: workspaceScope.projects, completeFrom };
}
