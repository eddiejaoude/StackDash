import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { isSimulatedConnection } from "@/lib/adapters/simulated/marker";
import { log } from "@/lib/log/logger";
import { Constants, type Database } from "@/lib/supabase/database.types";
import { ascending, foldByIdChunks, instantMicroseconds, readAllByIdChunks, readAllPages, type PagedRows } from "@/lib/supabase/paging";

import { SNAPSHOT_READ_MAX_ROWS, type SnapshotPoint, type SourceAccount } from "./engine";
import type { HistoryEvent, HistoryStore } from "./history";
import type { DayCount, ProviderCount, YearReviewStore } from "./yearly";

/*
 * The engine's reads for one scope of included accounts, against Supabase: one project, every
 * included account of the workspace (the yearly card #151), or one project's accounts plus the
 * ones with no project yet (the README badge preview, which counts what publishing would assign).
 * Every query is scoped to the workspace and to those accounts explicitly, because the public route
 * runs it with the service role, which bypasses row level security. In the app it runs as the
 * signed-in member, and row level security applies as well.
 */

/**
 * Which included accounts a store reads. `project_or_unassigned` with a null `projectId` reads the
 * accounts with no project only: the preview of a project that does not exist yet.
 */
export type MetricStoreScope =
  | Readonly<{ kind: "project"; projectId: string }>
  | Readonly<{ kind: "workspace" }>
  | Readonly<{ kind: "project_or_unassigned"; projectId: string | null }>;

function scopeLabel(scope: MetricStoreScope): string {
  switch (scope.kind) {
    case "project":
      return ` project ${scope.projectId}`;
    case "workspace":
      return "";
    case "project_or_unassigned":
      return scope.projectId === null ? " unassigned accounts" : ` project ${scope.projectId} and unassigned accounts`;
  }
}

type MetricKind = Database["public"]["Enums"]["metric_kind"];

// Quantities only: even a mistyped metric key in a definition cannot read an amount of money.
const QUANTITY_KINDS: readonly MetricKind[] = ["usage", "included_allowance", "remaining_allowance"];

// Bounds. A project groups a handful of accounts. The account read asks for one row past
// ACCOUNTS_LIMIT, so reaching the bound is seen rather than silently cutting the rest (#220). A
// snapshot read is paged (#209): PostgREST returns at most 1000 rows a request, and a history or
// trend window of many accounts holds more.
export const ACCOUNTS_LIMIT = 200;

// year_review_event_counts returns a row per London day of a window of at most 366 days, and a row
// per provider plus one for events without one, so this many rows always fit one request.
const YEAR_REVIEW_COUNT_ROWS = 366 + Constants.public.Enums.provider_id.length + 1;

// Generated function types mark every returned column non-null; `day` is null on a provider row,
// `provider` on a day row and for events with no provider.
type YearReviewCountRow = Readonly<{ bucket: string; day: string | null; provider: Database["public"]["Enums"]["provider_id"] | null; events: number }>;

/**
 * The scope has more included accounts than ACCOUNTS_LIMIT, so no number may be computed from what
 * the read returned (#220). Public routes answer it as any failed read; the owner's settings page
 * and the README badge page show the metrics as unavailable and say why.
 */
export class AccountBoundError extends Error {
  override readonly name = "AccountBoundError";
}

/**
 * The `or` filter of the `project_or_unassigned` scope. The id goes into the filter's text, where
 * anything but a uuid could add conditions and, under the service role, read another project's
 * accounts, so anything else is refused before a request is made.
 */
function unassignedOrProjectFilter(projectId: string): string {
  // `guid`, not `uuid`: fixtures use hand-written ids that skip the RFC version bits.
  if (!z.guid().safeParse(projectId).success) throw new Error("A metric store's project id must be a uuid");
  return `project_id.is.null,project_id.eq.${projectId}`;
}

/**
 * Events newest first, then the later id: the order of every event read here, which a merge of
 * the reads of lists of accounts must keep (readAllByIdChunks).
 */
function newestEventFirst(a: Readonly<{ id: string; occurred_at: string }>, b: Readonly<{ id: string; occurred_at: string }>): number {
  return instantMicroseconds(b.occurred_at) - instantMicroseconds(a.occurred_at) || ascending(b.id, a.id);
}

export function createSupabaseMetricStore(
  db: SupabaseClient<Database>,
  workspaceId: string,
  scope: MetricStoreScope,
): HistoryStore & YearReviewStore {
  return {
    async accounts(): Promise<SourceAccount[]> {
      const included = db
        .from("external_accounts")
        .select("id, connection_id, events_covered_from, events_history_legacy")
        .eq("workspace_id", workspaceId)
        .eq("included", true);
      const scoped =
        scope.kind === "project"
          ? included.eq("project_id", scope.projectId)
          : scope.kind === "workspace"
            ? included
            : scope.projectId === null
              ? included.is("project_id", null)
              : included.or(unassignedOrProjectFilter(scope.projectId));
      const accounts = await scoped.order("id").limit(ACCOUNTS_LIMIT + 1);
      if (accounts.error) throw new Error("Failed to load the project's accounts", { cause: accounts.error });
      // Every number rests on every included account, so a read that may be missing some publishes
      // nothing (#220).
      if (accounts.data.length > ACCOUNTS_LIMIT) {
        throw new AccountBoundError(
          `Public metrics read at most ${ACCOUNTS_LIMIT} included accounts, and workspace ${workspaceId}${scopeLabel(scope)} has more`,
        );
      }
      if (accounts.data.length === 0) return [];

      // Only the connections of the accounts just read, so this read holds at most as many rows as
      // that one and cannot be cut either. A disconnected (revoked) connection keeps its rows, but
      // the user asked StackDash to stop using them, so its accounts drop out and the metric reads
      // "not connected". The scheduler and the daily summary skip revoked connections the same way
      // (src/lib/jobs/store.ts). Read in lists of ids (foldByIdChunks), so ACCOUNTS_LIMIT distinct
      // connections never put one filter past the gateway's request target limit.
      type ConnectionRow = Pick<Database["public"]["Tables"]["connections"]["Row"], "id" | "provider" | "created_at" | "last_synced_at" | "granted_scopes">;
      const connectionIds = [...new Set(accounts.data.map((account) => account.connection_id))];
      const connections = await foldByIdChunks<ConnectionRow[], ConnectionRow[]>(
        connectionIds,
        async (ids) => {
          const read = await db
            .from("connections")
            .select("id, provider, created_at, last_synced_at, granted_scopes")
            .eq("workspace_id", workspaceId)
            .in("id", ids)
            .neq("status", "revoked")
            .limit(ids.length);
          if (read.error) throw new Error("Failed to load the workspace's connections", { cause: read.error });
          return read.data;
        },
        (rows, reads) => rows.concat(...reads),
        [],
      );
      const byId = new Map(connections.map((connection) => [connection.id, connection]));
      return accounts.data.flatMap((account) => {
        const connection = byId.get(account.connection_id);
        if (connection === undefined) return [];
        return [
          {
            accountId: account.id,
            provider: connection.provider,
            connectionCreatedAt: new Date(connection.created_at),
            eventsHistoryLegacy: account.events_history_legacy,
            eventsCoveredFrom: account.events_covered_from === null ? null : new Date(`${account.events_covered_from}T00:00:00Z`),
            lastSyncedAt: connection.last_synced_at === null ? null : new Date(connection.last_synced_at),
            simulated: isSimulatedConnection(connection),
          },
        ];
      });
    },

    // The reads below narrow to `accountIds`, up to ACCOUNTS_LIMIT of them, so each reads them in
    // lists of ID_FILTER_CHUNK_SIZE (#735): 200 ids would take about 7.8 KB of the request target
    // and, with the other filters, outgrow the gateway's limit. Each read folds its lists into the
    // answer one read of every account would give.

    async snapshots({ accountIds, metricKeys, fromDate, toDate }): Promise<SnapshotPoint[]> {
      if (accountIds.length === 0 || metricKeys.length === 0) return [];
      const readOf = (ids: readonly string[]) =>
        readAllPages(async (from, to) => {
          const { data, error } = await db
            .from("usage_snapshots")
            .select("id, external_account_id, metric_key, snapshot_date, value, period_start, period_end, resets_at, retrieved_at")
            .eq("workspace_id", workspaceId)
            .in("external_account_id", ids)
            .in("metric_key", metricKeys)
            .in("kind", QUANTITY_KINDS)
            .not("value", "is", null)
            .gte("snapshot_date", fromDate)
            .lte("snapshot_date", toDate)
            // Newest first, so a read stopped at the bound loses the oldest days, never today. The
            // id makes the order total. A sync inserting today's rows between two pages shifts the
            // later pages, so a row can come back twice; the engine keeps one reading per account and
            // day (newestByAccount, the baseline lookup in snapshotChange), so a repeat changes no number.
            .order("snapshot_date", { ascending: false })
            .order("id", { ascending: true })
            .range(from, to);
          if (error) throw new Error("Failed to load snapshots for public metrics", { cause: error });
          return data;
        }, SNAPSHOT_READ_MAX_ROWS);
      const { rows, complete } = await readAllByIdChunks(
        accountIds,
        readOf,
        (a, b) => ascending(b.snapshot_date, a.snapshot_date) || ascending(a.id, b.id),
        SNAPSHOT_READ_MAX_ROWS,
      );
      // Callers see the cut by the row count (snapshotsWholeFrom in engine.ts), so the mapping below
      // must keep every row.
      if (!complete) {
        const projectId = scope.kind === "workspace" ? null : scope.projectId;
        log.warn("public_metrics.snapshots_truncated", { workspaceId, scope: scope.kind, projectId, fromDate, toDate, rows: rows.length });
      }
      return rows.map((row) => {
        if (row.value === null) throw new Error("usage_snapshots returned a null value the query excluded");
        return {
          accountId: row.external_account_id,
          metricKey: row.metric_key,
          snapshotDate: row.snapshot_date,
          value: row.value,
          periodStart: row.period_start === null ? null : new Date(row.period_start),
          periodEnd: row.period_end === null ? null : new Date(row.period_end),
          resetsAt: row.resets_at === null ? null : new Date(row.resets_at),
          retrievedAt: new Date(row.retrieved_at),
        };
      });
    },

    async earliestSnapshotDate({ accountIds, metricKey }): Promise<string | null> {
      // The earliest of each list's earliest day.
      return foldByIdChunks<string | null, string | null>(
        accountIds,
        async (ids) => {
          // Served by usage_snapshots_workspace_date_idx (workspace_id, snapshot_date).
          const { data, error } = await db
            .from("usage_snapshots")
            .select("snapshot_date")
            .eq("workspace_id", workspaceId)
            .in("external_account_id", ids)
            .eq("metric_key", metricKey)
            .in("kind", QUANTITY_KINDS)
            .not("value", "is", null)
            .order("snapshot_date", { ascending: true })
            .limit(1);
          if (error) throw new Error("Failed to load the earliest snapshot for public metrics", { cause: error });
          return data[0]?.snapshot_date ?? null;
        },
        (earliest, days) => days.reduce((min, day) => (day !== null && (min === null || day < min) ? day : min), earliest),
        null,
      );
    },

    async countEvents({ accountIds, typeIds, from, to }): Promise<number> {
      if (typeIds.length === 0) return 0;
      // The sum of each list's count: an event has one account, so no list counts another's.
      return foldByIdChunks(
        accountIds,
        async (ids) => {
          // A head request: Postgres counts, no rows travel. Served by activity_events_workspace_timeline_idx.
          const { count, error } = await db
            .from("activity_events")
            .select("id", { count: "exact", head: true })
            .eq("workspace_id", workspaceId)
            .in("external_account_id", ids)
            .in("type_id", typeIds)
            .gte("occurred_at", from.toISOString())
            .lt("occurred_at", to.toISOString());
          if (error) throw new Error("Failed to count events for public metrics", { cause: error });
          if (count === null) throw new Error("Event count missing from the response");
          return count;
        },
        (total, counts) => counts.reduce((sum, count) => sum + count, total),
        0,
      );
    },

    async earliestEvent({ accountIds, typeIds }): Promise<Date | null> {
      if (typeIds.length === 0) return null;
      // The earliest of each list's earliest event, compared to the microsecond.
      const earliest = await foldByIdChunks<string | null, string | null>(
        accountIds,
        async (ids) => {
          const { data, error } = await db
            .from("activity_events")
            .select("occurred_at")
            .eq("workspace_id", workspaceId)
            .in("external_account_id", ids)
            .in("type_id", typeIds)
            .order("occurred_at", { ascending: true })
            .limit(1);
          if (error) throw new Error("Failed to load the earliest event for public metrics", { cause: error });
          return data[0]?.occurred_at ?? null;
        },
        (earliest, firsts) =>
          firsts.reduce((min, at) => (at !== null && (min === null || instantMicroseconds(at) < instantMicroseconds(min)) ? at : min), earliest),
        null,
      );
      return earliest === null ? null : new Date(earliest);
    },

    async recentEvents({ accountIds, typeIds, since, before, limit }) {
      if (typeIds.length === 0) return [];
      // Each list's newest `limit`, merged and cut to the newest `limit` of all.
      const { rows } = await readAllByIdChunks(
        accountIds,
        async (ids) => {
          let query = db
            .from("activity_events")
            .select("id, external_account_id, type_id, occurred_at")
            .eq("workspace_id", workspaceId)
            .in("external_account_id", ids)
            .in("type_id", typeIds)
            .lte("occurred_at", before.toISOString());
          if (since !== undefined) query = query.gte("occurred_at", since.toISOString());
          const { data, error } = await query
            .order("occurred_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(limit);
          if (error) throw new Error("Failed to load recent events for public metrics", { cause: error });
          return { rows: data, complete: data.length < limit };
        },
        newestEventFirst,
        limit,
      );
      return rows.flatMap((row) =>
        row.external_account_id === null ? [] : [{ accountId: row.external_account_id, typeId: row.type_id, occurredAt: new Date(row.occurred_at) }],
      );
    },

    // The history cache (#150) reads a window's events in one call rather than by offset pages,
    // because an offset does not split across the lists of accounts (#735): each list is paged on
    // its own, newest first with the id as the tie-break, so its pages never overlap or skip a row.
    async eventsBefore({ accountIds, typeIds, before, maxRows }): Promise<PagedRows<HistoryEvent>> {
      if (typeIds.length === 0) return { rows: [], complete: true };
      const readOf = (ids: readonly string[]) =>
        readAllPages(async (from, to) => {
          const { data, error } = await db
            .from("activity_events")
            .select("id, external_account_id, type_id, occurred_at")
            .eq("workspace_id", workspaceId)
            .in("external_account_id", ids)
            .in("type_id", typeIds)
            .lte("occurred_at", before.toISOString())
            .order("occurred_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, to);
          if (error) throw new Error("Failed to load events for public metric history", { cause: error });
          return data;
        }, maxRows);
      const { rows, complete } = await readAllByIdChunks(accountIds, readOf, newestEventFirst, maxRows);
      return {
        rows: rows.flatMap((row) =>
          row.external_account_id === null
            ? []
            : [{ id: row.id, accountId: row.external_account_id, typeId: row.type_id, occurredAt: new Date(row.occurred_at) }],
        ),
        complete,
      };
    },

    // The year in review (#262): counted in the database, so a year of events never travels. The
    // measured plans are in 20261111120000_year_review_slides.sql.
    async eventActivity({ accountIds, excludedTypeIds, from, to }) {
      if (accountIds.length === 0) return { days: [], providers: [] };
      const { data, error } = await db
        .rpc("year_review_event_counts", {
          p_workspace_id: workspaceId,
          p_account_ids: [...accountIds],
          p_excluded_type_ids: [...excludedTypeIds],
          p_from: from.toISOString(),
          p_until: to.toISOString(),
        })
        .limit(YEAR_REVIEW_COUNT_ROWS);
      if (error) throw new Error("Failed to count events for the year in review", { cause: error });
      const rows: readonly YearReviewCountRow[] = data;
      const days: DayCount[] = [];
      const providers: ProviderCount[] = [];
      for (const row of rows) {
        if (row.bucket === "day" && row.day !== null) days.push({ day: row.day, events: row.events });
        if (row.bucket === "provider" && row.provider !== null) providers.push({ provider: row.provider, events: row.events });
      }
      return { days, providers };
    },

    async longestRun({ accountIds, successTypeId, failureTypeId, from, to }) {
      if (accountIds.length === 0) return 0;
      const { data, error } = await db.rpc("year_review_longest_run", {
        p_workspace_id: workspaceId,
        p_account_ids: [...accountIds],
        p_success_type_id: successTypeId,
        p_failure_type_id: failureTypeId,
        p_from: from.toISOString(),
        p_until: to.toISOString(),
      });
      if (error) throw new Error("Failed to find the longest run of deployments for the year in review", { cause: error });
      return data;
    },
  };
}
