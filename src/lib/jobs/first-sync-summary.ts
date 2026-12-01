import { typeIdsOfCategory, type ActivityEvent, type EventType } from "@/lib/adapters/events";
import type { AdapterMetric } from "@/lib/adapters/metrics";
import { allowanceGroups, allowanceUsage, countedSnapshots } from "@/lib/dashboard/aggregate";
import { formatPercent, formatQuantity, formatUtcDate } from "@/lib/format";

import { toSnapshotRow } from "./ingest";
import type { EventRow, SyncAccount, SyncConnection } from "./store";

/*
 * First sync summary (#677): one `stackdash.first_sync_summary` timeline event per external account
 * on its first sync, saying what that sync found, so a new connection's backfill reads as a stack
 * summary rather than as events arriving one by one.
 *
 * - Counts the backfilled events of the categories the adapter declares (`typeIdsOfCategory`):
 *   deploys, with the failed ones called out, and signups. A category with no events gets no line,
 *   never a count of zero, as the daily summary never shows a missing value as 0.
 * - Each allowance the account reports with a used amount gets its share used, read the way the
 *   dashboard reads it: `countedSnapshots`, then `allowanceGroups` with the used row from
 *   `allowanceUsage`. No run-out projection: one reading has no history to project from.
 * - Nothing to say means no event, as `buildDailySummary` writes none for a workspace with no
 *   connections. The first sync is still final. The first sync signal is the account's
 *   `first_synced_at` column (#677): the sync job builds a summary only while it is null, and sets
 *   it at the end of the first sync, with or without a summary (src/lib/jobs/sync-connection.ts,
 *   src/lib/jobs/ingest.ts).
 * - The dedupe key names the account, and guards only a retried sync: one that stored this event
 *   but failed before setting `first_synced_at` runs as the first sync again and writes nothing new.
 */

export const FIRST_SYNC_SUMMARY_TYPE_ID = "stackdash.first_sync_summary";

type Tally = { count: number; earliest: Date };

function tally(events: readonly ActivityEvent[], typeIds: ReadonlySet<string>): Tally | null {
  let result: Tally | null = null;
  for (const event of events) {
    if (!typeIds.has(event.typeId)) continue;
    if (result === null) result = { count: 1, earliest: event.occurredAt };
    else {
      result.count += 1;
      if (event.occurredAt.getTime() < result.earliest.getTime()) result.earliest = event.occurredAt;
    }
  }
  return result;
}

function eventLines(types: readonly Pick<EventType, "id" | "category">[], events: readonly ActivityEvent[]): string[] {
  const lines: string[] = [];
  const deploys = tally(events, new Set(typeIdsOfCategory(types, ["deploy_succeeded", "deploy_failed"])));
  if (deploys !== null) {
    const failed = tally(events, new Set(typeIdsOfCategory(types, ["deploy_failed"])));
    const noun = deploys.count === 1 ? "deploy" : "deploys";
    const failedNote = failed === null ? "" : ` (${formatQuantity(failed.count, "failed")})`;
    lines.push(`${formatQuantity(deploys.count, noun)} since ${formatUtcDate(deploys.earliest)}${failedNote}.`);
  }
  const signups = tally(events, new Set(typeIdsOfCategory(types, ["signup"])));
  if (signups !== null) {
    const noun = signups.count === 1 ? "signup" : "signups";
    lines.push(`${formatQuantity(signups.count, noun)} since ${formatUtcDate(signups.earliest)}.`);
  }
  return lines;
}

function allowanceLines(
  metrics: readonly AdapterMetric[],
  connection: Pick<SyncConnection, "id" | "workspace_id">,
  account: Pick<SyncAccount, "id">,
  projectedSpend: readonly string[],
): string[] {
  const rows = countedSnapshots(
    metrics.map((metric) => toSnapshotRow(metric, connection, account)),
    projectedSpend,
  );
  const readings: { label: string; line: string }[] = [];
  for (const group of allowanceGroups(rows)) {
    const { included } = group;
    // An allowance of zero (or a nonsense negative one) has no share to report.
    if (included === undefined || included.unit === null || included.value === null || !(included.value > 0)) continue;
    const unit = included.unit;
    const used = allowanceUsage(group, unit);
    if (used === undefined || used.value === null) continue;
    const percent = formatPercent((used.value / included.value) * 100);
    readings.push({
      label: included.label,
      line: `${included.label}: ${percent} used, ${formatQuantity(used.value, unit)} of ${formatQuantity(included.value, unit)}.`,
    });
  }
  return readings.sort((a, b) => a.label.localeCompare(b.label)).map((reading) => reading.line);
}

/**
 * Builds the account's summary event, or null when its first sync found nothing to report. Pure:
 * the caller passes the account's validated sync output, the adapter's declared event types, the
 * declared projections (`declaredProjectedSpend`), and the clock.
 */
export function buildFirstSyncSummary(input: {
  connection: Pick<SyncConnection, "id" | "workspace_id">;
  account: Pick<SyncAccount, "id" | "display_name">;
  providerName: string;
  eventTypes: readonly Pick<EventType, "id" | "category">[];
  events: readonly ActivityEvent[];
  metrics: readonly AdapterMetric[];
  projectedSpend: readonly string[];
  now: Date;
}): EventRow | null {
  const lines = [
    ...eventLines(input.eventTypes, input.events),
    ...allowanceLines(input.metrics, input.connection, input.account, input.projectedSpend),
  ];
  if (lines.length === 0) return null;
  return {
    workspace_id: input.connection.workspace_id,
    connection_id: input.connection.id,
    external_account_id: input.account.id,
    provider: null,
    type_id: FIRST_SYNC_SUMMARY_TYPE_ID,
    severity: "info",
    title: `${input.providerName} first sync summary for ${input.account.display_name}`,
    body: lines.join("\n"),
    url: null,
    occurred_at: input.now.toISOString(),
    dedupe_key: `first_sync_summary:${input.account.id}`,
  };
}
