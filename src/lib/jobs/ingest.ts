import type { ActivityEvent } from "@/lib/adapters/events";
import type { AdapterMetric } from "@/lib/adapters/metrics";
import type { ProviderId } from "@/lib/adapters/types";
import type { SnapshotInput } from "@/lib/dashboard/aggregate";
import { providerName } from "@/lib/providers";

import type { AccountPatch, EventRow, IncludedAccount, JobStore, SnapshotRow, SyncAccount, SyncConnection } from "./store";

/*
 * Writes one external account's validated sync output (#44, #53).
 *
 * Idempotent by construction, so a retried or repeated sync never duplicates data:
 * - Snapshots upsert on (external_account_id, metric_key, snapshot_date). The latest row per
 *   (external_account_id, metric_key) is the current value; older rows are the daily history.
 * - A snapshot's date is the UTC day it was read, or the past day it states (`forDate`, #706): any
 *   past day on an account's first sync, and a finished day or a finished month on every sync. A
 *   re-sync of a past day upserts on the same key and replaces its row, as a second sync of today
 *   replaces today's row. A finished day restated on a later sync replaces the row of that day with
 *   a newer reading of the same day (GitHub's daily spend per product, which late usage changes).
 *   A finished month replaces the row of its month's last day, the month to date the month's last
 *   sync stored there or a first sync's daily amount of that day, with the month's final reading
 *   (GitHub's previous month, which late usage changes, #732). Only a retried first sync can
 *   restate a daily amount or a point, and one on a later UTC day may replace the first attempt's
 *   live row of a day with that day's past value.
 *   A daily amount or a point is never the latest row: its key has a live reading in the same batch.
 *   The batch is stored newest `snapshot_date` first (newestFirst), in requests that commit on their
 *   own, so a failed request leaves only the newest rows stored: the live rows, then past days back
 *   from the newest without a gap.
 * - Events insert on (workspace_id, dedupe_key). An event already stored only gains a body it was
 *   stored without (#499): a webhook delivery that lacks a detail the poll reads, such as Vercel's
 *   error code, gets it from the next poll. Nothing else of a stored event ever changes.
 * - The cursor, the account's first_synced_at (#677), its events_covered_from (#724), its
 *   last_synced_at (#760), and the end of a failure its last read recorded (last_error_code and
 *   last_error_reference cleared, #761) are stored last, in one update, so a crash before it only
 *   makes the next sync re-read events that the dedupe key then skips, and an account is never
 *   marked covered or synced, or its failure cleared, before its events are stored, nor marked
 *   synced with its failure still on record. events_covered_from is written once: a later report,
 *   such as a read started again after an unreadable cursor, never moves it.
 */

export const ALLOWANCE_RESET_TYPE_ID = "stackdash.allowance_reset";

/** UTC calendar date (YYYY-MM-DD) of an instant: the snapshot day boundary. */
export function utcDate(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Maps the metric union onto usage_snapshots columns. Every nullable column is set, null when the
 * metric has no value for it, so the row is also what the stores read back (`SnapshotInput`).
 */
export function toSnapshotRow(
  metric: AdapterMetric,
  connection: Pick<SyncConnection, "id" | "workspace_id">,
  account: Pick<SyncAccount, "id">,
): SnapshotRow & SnapshotInput {
  const money =
    metric.kind === "verified_spend" ||
    metric.kind === "estimated_spend" ||
    metric.kind === "credit_balance" ||
    metric.kind === "revenue" ||
    metric.kind === "recurring_revenue";
  const timeframe = metric.timeframe;
  return {
    workspace_id: connection.workspace_id,
    connection_id: connection.id,
    external_account_id: account.id,
    metric_key: metric.metricKey,
    kind: metric.kind,
    label: metric.label,
    snapshot_date: metric.forDate ?? utcDate(metric.retrievedAt),
    retrieved_at: metric.retrievedAt.toISOString(),
    value: money ? null : metric.value,
    unit: money ? null : metric.unit,
    amount_minor: money ? metric.amountMinor : null,
    currency: money ? metric.currency : null,
    period_start: timeframe.type === "period" ? timeframe.start.toISOString() : null,
    period_end: timeframe.type === "period" ? timeframe.end.toISOString() : null,
    point_at: timeframe.type === "point" ? timeframe.at.toISOString() : null,
    resets_at: metric.resetsAt?.toISOString() ?? null,
    provenance_source: metric.provenance.source,
    provenance_endpoint: metric.provenance.endpoint ?? null,
    pricing_source: metric.provenance.pricingSource ?? null,
  };
}

/**
 * Prefixed with the provider so two adapters can never collide in a workspace's dedupe space,
 * while two connections to the same provider account share keys and store each event once.
 */
export function adapterEventDedupeKey(provider: ProviderId, dedupeKey: string): string {
  return `${provider}:${dedupeKey}`;
}

export function toEventRow(
  event: ActivityEvent,
  provider: ProviderId,
  connection: Pick<SyncConnection, "id" | "workspace_id">,
  account: Pick<SyncAccount, "id">,
): EventRow {
  return {
    workspace_id: connection.workspace_id,
    connection_id: connection.id,
    external_account_id: account.id,
    provider,
    type_id: event.typeId,
    severity: event.severity,
    title: event.title,
    body: event.body ?? null,
    url: event.url ?? null,
    occurred_at: event.occurredAt.toISOString(),
    dedupe_key: adapterEventDedupeKey(provider, event.dedupeKey),
    attributes: event.attributes ?? null,
  };
}

// Reset events are raised for the allowance itself. A provider that reports only what is left
// (no included_allowance metric) gets them for remaining_allowance instead, so each allowance
// produces one event per rollover rather than one per related metric.
function resetCandidates(metrics: readonly AdapterMetric[]): AdapterMetric[] {
  const included = metrics.filter((metric) => metric.kind === "included_allowance");
  return included.length > 0 ? included : metrics.filter((metric) => metric.kind === "remaining_allowance");
}

/**
 * A billing period rolled over when the stored reset time has passed and the new snapshot resets
 * later. The event is keyed on the account, metric, and old reset time, so it is written exactly
 * once per rollover however many syncs observe it.
 */
export function allowanceResetEvents(input: {
  metrics: readonly AdapterMetric[];
  previousResets: ReadonlyMap<string, string | null>;
  connection: Pick<SyncConnection, "id" | "workspace_id">;
  account: Pick<SyncAccount, "id" | "display_name">;
  providerName: string;
}): EventRow[] {
  const rows: EventRow[] = [];
  for (const metric of resetCandidates(input.metrics)) {
    const previous = input.previousResets.get(metric.metricKey);
    if (previous === undefined || previous === null || metric.resetsAt === undefined) continue;
    const previousAt = new Date(previous);
    if (previousAt.getTime() > metric.retrievedAt.getTime()) continue;
    if (metric.resetsAt.getTime() <= previousAt.getTime()) continue;
    const previousIso = previousAt.toISOString();
    rows.push({
      workspace_id: input.connection.workspace_id,
      connection_id: input.connection.id,
      external_account_id: input.account.id,
      provider: null,
      type_id: ALLOWANCE_RESET_TYPE_ID,
      severity: "info",
      title: `${input.providerName} allowance reset for ${input.account.display_name}`,
      body: `${metric.label} started a new billing period.`,
      url: null,
      occurred_at: previousIso,
      dedupe_key: `allowance_reset:${input.account.id}:${metric.metricKey}:${previousIso}`,
    });
  }
  return rows;
}

// A batch naming the same metric twice would make one upsert touch a row twice, which Postgres
// rejects. The last one wins, as it would across two syncs.
function lastPerConflictKey(rows: readonly SnapshotRow[]): SnapshotRow[] {
  const byKey = new Map<string, SnapshotRow>();
  for (const row of rows) byKey.set(`${row.metric_key}|${row.snapshot_date}`, row);
  return [...byKey.values()];
}

// upsertSnapshots commits its rows in requests, in order, so a failed request leaves the rows before
// it stored until the retry. Newest `snapshot_date` first (a stable sort, live rows before past
// days) means what is stored is always every key's newest rows, whatever order an adapter states.
function newestFirst(rows: SnapshotRow[]): SnapshotRow[] {
  return rows.sort((a, b) => (a.snapshot_date < b.snapshot_date ? 1 : a.snapshot_date > b.snapshot_date ? -1 : 0));
}

export type IngestInput = Readonly<{
  store: JobStore;
  provider: ProviderId;
  connection: Pick<SyncConnection, "id" | "workspace_id">;
  // As the sync listed it: its failure on record (#761) is cleared only when there is one.
  account: SyncAccount & Pick<IncludedAccount, "last_error_code">;
  // Already validated with validateAdapterMetrics/validateAdapterEvents and checked to belong to
  // this account.
  metrics: readonly AdapterMetric[];
  events: readonly ActivityEvent[];
  // Rows StackDash writes for this sync itself, such as the account's first sync summary (#677):
  // stored in the same batch as the adapter's events, each protected by its own dedupe key, so a
  // retry of a sync that failed after this batch never writes one twice.
  extraEvents?: readonly EventRow[];
  cursor: string | undefined;
  // When the sync ran: stored as the account's last_synced_at, which puts it last in the next
  // sync's order (#760), and as its first_synced_at if it has none yet (#677).
  syncedAt: Date;
  // Already checked with eventsCoveredFromProblem: the first UTC day from which the adapter has
  // read every event of the account (#724), stored as events_covered_from if it has none yet.
  eventsCoveredFrom?: string | undefined;
}>;

export async function ingestSyncResult(input: IngestInput): Promise<void> {
  const { store, provider, connection, account } = input;

  // Read before the upsert overwrites today's row with the new period's reset time.
  const previousResets = await store.latestResets(connection.workspace_id, account.id);
  const resetRows = allowanceResetEvents({
    metrics: input.metrics,
    previousResets,
    connection,
    account,
    providerName: providerName(provider),
  });

  // Events go first: if the snapshot upsert then fails, the retry still sees the old reset time
  // and the dedupe key stops the reset event from being written twice.
  await store.insertEvents([
    ...input.events.map((event) => toEventRow(event, provider, connection, account)),
    ...resetRows,
    ...(input.extraEvents ?? []),
  ]);
  await store.upsertSnapshots(newestFirst(lastPerConflictKey(input.metrics.map((metric) => toSnapshotRow(metric, connection, account)))));

  // Last, so an account is marked synced only once its events and snapshots are stored: a sync
  // that fails before this point is retried as the account's first sync again. Every sync moves
  // last_synced_at, so the update always runs, and it ends a failure the account's last read
  // recorded (#761), so the read and its cleared failure land together.
  const patch: AccountPatch = { last_synced_at: input.syncedAt.toISOString() };
  const cursor = input.cursor ?? null;
  if (cursor !== account.sync_cursor) patch.sync_cursor = cursor;
  if (account.first_synced_at === null) patch.first_synced_at = input.syncedAt.toISOString();
  if (account.events_covered_from === null && input.eventsCoveredFrom !== undefined) patch.events_covered_from = input.eventsCoveredFrom;
  if (account.last_error_code !== null) {
    patch.last_error_code = null;
    patch.last_error_reference = null;
  }
  await store.updateAccount(connection.workspace_id, account.id, patch);
}
