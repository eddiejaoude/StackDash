import "server-only";

import { z } from "zod";

import { ActivityEventSchema } from "@/lib/adapters/events";
import { SIMULATED_SCOPE } from "@/lib/adapters/simulated/marker";
import { connectionModes, ProviderIdSchema, type ConnectionMode, type OAuthCredential, type ProviderId, type WebhookOutcome } from "@/lib/adapters/types";
import { ANOMALY_KINDS, type AnomalyMute, type AnomalyRow } from "@/lib/alerts/anomaly";
import type { SnapshotInput } from "@/lib/dashboard/aggregate";
import {
  acquireCredentialRefreshLock,
  loadCredential,
  releaseCredentialRefreshLock,
  saveCredential,
} from "@/lib/data/credentials";
import { log } from "@/lib/log/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { purgeOrphanedObjects, purgeStagedAttachments } from "@/lib/support/attachment-store";
import type { Json, Tables, TablesInsert, TablesUpdate } from "@/lib/supabase/database.types";
import { foldByIdChunks, readAllPages } from "@/lib/supabase/paging";

/*
 * Persistence for the job system (#44). The runner, scheduler, and retention job only talk to a
 * `JobStore`, so the same logic runs against Postgres in production (this file) and against
 * `memory-store.ts` in unit tests. Every method here runs with the service role: callers are the
 * tick route (authenticated by CRON_SECRET) and `queue.ts` (called by Server Actions after
 * `requireWorkspaceAction`). Every row-level method takes the workspace id and scopes by it.
 */

export type SyncConnection = Pick<
  Tables<"connections">,
  | "id"
  | "workspace_id"
  | "provider"
  | "status"
  | "display_name"
  | "authorized_account_label"
  | "poll_interval_seconds"
  | "consecutive_failures"
  | "missing_scopes"
  | "external_installation_id"
  | "mode"
>;

export type SyncAccount = Pick<
  Tables<"external_accounts">,
  "id" | "external_id" | "display_name" | "sync_cursor" | "first_synced_at" | "events_covered_from"
>;

// An account as listIncludedAccounts lists it: with when its latest read started (#760), so a sync
// can tell whether every included account has been started once, and the code its latest read
// failed with (#761), so a read that completes clears only a failure there is.
export type IncludedAccount = SyncAccount & Pick<Tables<"external_accounts">, "last_sync_started_at" | "last_error_code">;

// What a sync writes back to an account: its cursor, when its first sync completed (#677), the
// first day its events are all read from (#724), when its latest read started and completed
// (#760), and why its latest read failed and whether the grant covers it (#761).
export type AccountPatch = Pick<
  TablesUpdate<"external_accounts">,
  | "sync_cursor"
  | "first_synced_at"
  | "events_covered_from"
  | "last_synced_at"
  | "last_sync_started_at"
  | "last_error_code"
  | "last_error_reference"
  | "not_covered_since"
>;

/**
 * Where a connection's round of account reads stands (#760), over its included accounts the grant
 * covers (#761). `readSince`: when the account read longest ago completed that read, so every such
 * account has been read since; null while one has never completed a read. `unstarted`: whether the
 * account next in line has never been started, so the first round of reads has not reached it yet.
 */
export type AccountRound = Readonly<{ readSince: string | null; unstarted: boolean }>;

export type ConnectionPatch = Pick<
  TablesUpdate<"connections">,
  | "status"
  | "next_sync_at"
  | "last_synced_at"
  | "consecutive_failures"
  | "last_error_code"
  | "last_error_reference"
  | "missing_scopes"
  | "external_installation_id"
  | "mode"
>;

export type ClaimedJob = Pick<
  Tables<"sync_jobs">,
  "id" | "workspace_id" | "connection_id" | "kind" | "attempts" | "max_attempts" | "created_at" | "dedupe_key" | "webhook_delivery_id"
>;

// What claimJobs and claimWebhookJobs read back of each claimed row.
const CLAIMED_JOB_COLUMNS = "id, workspace_id, connection_id, kind, attempts, max_attempts, created_at, dedupe_key, webhook_delivery_id";

export type SnapshotRow = TablesInsert<"usage_snapshots">;
export type EventRow = TablesInsert<"activity_events">;

// Most snapshot rows one upsert request sends (`upsertSnapshots`). An account's first sync can state
// about 6,400 at once: GitHub's star counts of 100 repositories for 62 past days (#711), a 4.3 MB
// JSON body as one request. Measured on the local stack in a rolled-back transaction on 2026-12-01,
// the 6,426 rows of that sync took 123 to 154 ms in Postgres as one statement, and each request of
// 1,000 about 20 ms and 671 kB, so the requests take the same time and none passes about 700 kB.
// Each request commits on its own: one failing part way leaves the rows before it stored, the sync
// fails, and its retry upserts the same keys again. Requests go in the order of `rows`, which
// ingestSyncResult sorts newest `snapshot_date` first, so the rows a failure leaves are the live
// rows and the newest past days.
const SNAPSHOT_UPSERT_CHUNK_ROWS = 1000;

export type ManualSyncResult = "queued" | "already_queued" | "cooldown" | "not_found";

export type JobFailure = Readonly<{ errorCode: string; errorReference: string | null }>;

export type SummaryConnection = Pick<Tables<"connections">, "id" | "provider">;
export type SummarySnapshot = SnapshotInput;

// One workspace's connections, or one workspace's snapshots for the summary's history window, read
// in pages of the Data API's row cap (readAllPages). Far above any MVP workspace (a few
// connections, tens of metrics each, one row a day).
export const SUMMARY_ROW_LIMIT = 5000;

export type AnomalySettings = Readonly<{ enabled: boolean; mutes: readonly AnomalyMute[] }>;

// Anomaly detection reads 17 days of spend and usage rows in pages of the Data API's row cap
// (readAllPages). The total bound is far above any MVP workspace.
export const ANOMALY_ROW_LIMIT = 20_000;
// Mutes per workspace: one per metric a person chose to silence.
const ANOMALY_MUTE_LIMIT = 1000;

export type ConnectionKey = Readonly<{ workspaceId: string; connectionId: string }>;

/**
 * An outcome a webhook job has work for. An `ignored` delivery is stored already processed, with no
 * outcome and no job (record_webhook_delivery), so a job never reads one back.
 */
export type StoredWebhookOutcome = Exclude<WebhookOutcome, { kind: "ignored" }>;

/**
 * A verified delivery as the webhook job reads it back (#28). `endpointId` is null for an app-level
 * URL. `simulated` is whether the provider's simulated twin verified it, recorded when the route
 * accepted it (#495), so the job applies it to the matching kind of connection whatever the
 * simulation flag says when the job runs. Null for a delivery a build before #495 stored, which
 * recorded no such thing.
 */
export type WebhookDeliveryRecord = Readonly<{
  id: string;
  provider: ProviderId;
  endpointId: string | null;
  outcome: StoredWebhookOutcome;
  simulated: boolean | null;
}>;

/**
 * A live connection a delivery acts on. `grantedAt` is when the connection was last granted, by a
 * connect or a reconnect (ISO), and null for a live connection with no recorded grant (#502;
 * docs/operations/jobs.md, Uninstalled, says which those are). A token refresh does not move it,
 * so an uninstall older than a reconnect is left to the next sync while one older than only a
 * refresh is applied. `simulated` is whether the provider simulator made the connection (its
 * granted scopes hold SIMULATED_SCOPE, as `isSimulatedConnection` reads them), so the webhook job
 * keeps only the kind that verified the delivery (#495). `mode` is the connection's live or test
 * mode (`connections.mode`, #481), null where none is recorded, so the webhook job keeps only the
 * mode a delivery names.
 */
export type ConnectionTarget = Readonly<{
  workspaceId: string;
  connectionId: string;
  grantedAt: string | null;
  simulated: boolean;
  mode: ConnectionMode | null;
}>;

/** An included external account of a live connection that a delivery's account maps to. */
export type WebhookTarget = ConnectionTarget & Readonly<{ accountId: string }>;

/** `simulated`: whether the provider's simulated twin verified the delivery (#495). */
export type RecordWebhookDeliveryInput = Readonly<{
  provider: ProviderId;
  deliveryId: string;
  endpointId: string | null;
  outcome: WebhookOutcome;
  simulated: boolean;
}>;

// markSimulatedSyncsDue leaves alone a simulated connection whose next sync is more than this far
// past the watcher's clock (#626): one parked on purpose, such as an e2e spec's, which
// `notDueForAMonth` and `makeConnectionsNotDue` move a month out. Parking only stops the watcher
// and enqueue_due_syncs from queueing a sync: claim_sync_jobs claims a queued job whatever
// next_sync_at says, and that sync's success moves next_sync_at back a minute out. So
// `makeConnectionsNotDue` also deletes the connection's queued sync jobs, waits out a running one,
// and parks again.
// Nothing in the app schedules a sync that far out: connecting sets next_sync_at to now, a sync
// that succeeds sets it one poll interval out (a minute for a simulated connection, an hour at most
// for any adapter), a retry inside a job waits on the job's run_after and leaves next_sync_at where
// it was, and a connection that fails waits BACKOFF_CAP_MS (an hour) in `failed`, a status the
// watcher never touches. So only a deliberate write lands past a day, with a wide margin either
// side. Chosen over scoping the watcher to one user's workspaces, which `npm run demo` and every
// developer would then have to pass, and over recognizing e2e workspaces, which would name test
// accounts in app code; this rule also lets anyone park a connection by hand the same way.
export const PARKED_SYNC_AFTER_MS = 24 * 60 * 60_000;

// The simulated connections a sample data build replays (#676): one per simulated provider in the
// registry, plus any connected by hand since. Far above either.
const SIMULATED_CONNECTION_LIMIT = 100;

// Most included accounts one sync reads (listIncludedAccounts). They come oldest last sync first
// (#760), so a connection with more reaches every one of them across syncs.
export const SYNC_ACCOUNT_LIMIT = 200;

export interface JobStore {
  /** Queues a sync for every due connection (see enqueue_due_syncs). Returns how many were queued. */
  enqueueDueSyncs(limit: number): Promise<number>;
  /**
   * Makes every active connection the simulator made (`granted_scopes` holds SIMULATED_SCOPE) due
   * at `at`, so the next schedule queues it, unless its next sync is more than
   * PARKED_SYNC_AFTER_MS after `at` (parked on purpose). Real connections are never touched,
   * whatever their provider. Only `npm run jobs:tick -- --watch` calls it (#131). Returns how many
   * it made due, so zero means there is nothing to stream.
   */
  markSimulatedSyncsDue(at: Date): Promise<number>;
  /** Queues one sync unless one is already open. False also when the connection is not in the workspace. */
  enqueueSync(key: ConnectionKey): Promise<boolean>;
  /** "Sync now": cooldown check, cooldown stamp, and enqueue in one atomic step. */
  requestManualSync(key: ConnectionKey & Readonly<{ cooldownSeconds: number }>): Promise<ManualSyncResult>;
  /** Queues the instance-wide retention job once per dedupe key. */
  enqueueRetention(dedupeKey: string): Promise<boolean>;

  /**
   * Claims due jobs of every kind but `webhook`, oldest first (claim_sync_jobs), leased for
   * `leaseSeconds` and not started (started_at null until startJob). While a workspace's
   * `sample_data` build is queued or running, every other job of that workspace is held back
   * (#676). A job whose lease expired before its tick started it goes back to the queue with its
   * attempt and may be claimed again; a `sync` whose lease expired after it started is left to
   * claimSyncOverruns (#760).
   */
  claimJobs(limit: number, leaseSeconds: number): Promise<ClaimedJob[]>;
  /**
   * Claims due `webhook` jobs, oldest first (claim_webhook_jobs): a claim of their own, so neither a
   * burst of deliveries nor a backlog of syncs can take the other's share of a tick.
   */
  claimWebhookJobs(limit: number, leaseSeconds: number): Promise<ClaimedJob[]>;
  /**
   * The `sync` jobs whose lease expired after their tick started them, longest expired first, each
   * leased again for `leaseSeconds` with its attempts kept (claim_sync_overruns, #760): cut off
   * while they ran, for the tick to settle as failed attempts.
   */
  claimSyncOverruns(limit: number, leaseSeconds: number): Promise<ClaimedJob[]>;
  /** Records that the tick started a claimed job, so an expired lease reads as a job cut off, not one never started. */
  startJob(jobId: string, startedAt: Date): Promise<void>;
  /** Returns a claimed job that was never started to the queue without spending an attempt. */
  releaseJob(jobId: string): Promise<void>;
  completeJob(jobId: string, finishedAt: Date): Promise<void>;
  retryJob(jobId: string, runAfter: Date, failure: JobFailure): Promise<void>;
  failJob(jobId: string, finishedAt: Date, failure: JobFailure): Promise<void>;

  getConnection(key: ConnectionKey): Promise<SyncConnection | null>;
  /**
   * The connection's included accounts its grant covers (`not_covered_since` null, #761), at most
   * SYNC_ACCOUNT_LIMIT, the one whose latest read started longest ago first and those never
   * started before them (#760), then oldest first.
   */
  listIncludedAccounts(key: ConnectionKey): Promise<IncludedAccount[]>;
  /**
   * Where the connection's round of account reads stands, over every included account its grant
   * covers (#760, #761).
   */
  accountRound(key: ConnectionKey): Promise<AccountRound>;
  updateConnection(key: ConnectionKey, patch: ConnectionPatch): Promise<void>;
  /**
   * Applies the patch only while the connection's status is one of `statuses`, in the same
   * statement, so a status another job wrote since the caller read the row is kept (#487). Returns
   * whether the patch applied; false also when the connection is not in the workspace.
   */
  updateConnectionInStatus(key: ConnectionKey, statuses: readonly SyncConnection["status"][], patch: ConnectionPatch): Promise<boolean>;
  loadCredential(key: ConnectionKey): Promise<OAuthCredential | null>;
  saveCredential(key: ConnectionKey, credential: OAuthCredential): Promise<void>;
  /** The connection's credential refresh lock for `leaseSeconds`: its id, or null while it is held (#496). */
  acquireCredentialRefreshLock(key: ConnectionKey, leaseSeconds: number): Promise<string | null>;
  releaseCredentialRefreshLock(key: ConnectionKey, lockId: string): Promise<void>;

  /** metric_key -> resets_at (ISO, or null) of the latest snapshot of each metric of the account. */
  latestResets(workspaceId: string, externalAccountId: string): Promise<Map<string, string | null>>;
  /** Upserts on (external_account_id, metric_key, snapshot_date). */
  upsertSnapshots(rows: readonly SnapshotRow[]): Promise<void>;
  /**
   * Inserts rows whose (workspace_id, dedupe_key) is new; for one already stored, only sets a null
   * body to the row's non-null body (insert_activity_events, #499). Within one call the first row
   * of a key is the one written. Returns how many were new.
   */
  insertEvents(rows: readonly EventRow[]): Promise<number>;
  /** One update of the account's sync columns; the caller sends only the columns that changed. */
  updateAccount(workspaceId: string, externalAccountId: string, patch: AccountPatch): Promise<void>;

  purgeSnapshots(beforeDate: string, limit: number): Promise<number>;
  purgeEvents(before: Date, limit: number): Promise<number>;
  purgeJobs(before: Date, limit: number): Promise<number>;
  /** Deletes OAuth states whose expires_at is at or before `before` (abandoned connect flows). */
  purgeOAuthStates(before: Date, limit: number): Promise<number>;
  /** Deletes public rate limit counters whose minute started before `before` (#149). */
  purgeRateLimitCounters(before: Date, limit: number): Promise<number>;
  /** Deletes published metric view counts of UTC days before `beforeDate` (#149). */
  purgeMetricViews(beforeDate: string, limit: number): Promise<number>;
  /** Deletes digest delivery records delivered before `before`; alert records go with their alert. */
  purgeNotificationDeliveries(before: Date, limit: number): Promise<number>;

  /** Queues one daily_summary job per workspace with a connection, keyed by the summarized date. */
  enqueueDailySummaries(date: string): Promise<number>;
  /** Connections that count for the summary (everything but revoked). */
  listSummaryConnections(workspaceId: string): Promise<SummaryConnection[]>;
  /** Snapshots dated `fromDate` to `toDate` (UTC dates, both inclusive), newest first. */
  listSnapshotsBetween(workspaceId: string, fromDate: string, toDate: string): Promise<SummarySnapshot[]>;
  /** Whether anomaly detection is on for the workspace, and its muted metrics (#169). */
  getAnomalySettings(workspaceId: string): Promise<AnomalySettings>;
  /**
   * Spend and usage rows over a period (not point in time), `fromDate` to `toDate` inclusive, oldest
   * day first, then by id: findAnomalies keeps the first of two rows of one day it cannot tell
   * apart. A read stopped at its bound leaves out the oldest days, never the newest (#219).
   */
  listAnomalySnapshots(workspaceId: string, fromDate: string, toDate: string): Promise<AnomalyRow[]>;

  /** Queues an alert_dispatch job for each workspace with an undispatched alert, one open (queued or running) per workspace (#152). */
  enqueueAlertDispatches(): Promise<number>;
  /** Queues one digest job per workspace with a connection, keyed by the summarized date (#152). */
  enqueueDigests(date: string): Promise<number>;

  /**
   * Stores a verified delivery and, unless its outcome is `ignored`, queues its `webhook` job in one
   * atomic step (#28). An `ignored` delivery is stored already processed, with no outcome and no
   * job, so a repeat is still recognized. False when (provider, endpoint, delivery id) is already
   * stored: a repeated delivery, acknowledged and dropped. The endpoint is part of the key because
   * a provider sends one message id to every endpoint of an account.
   */
  recordWebhookDelivery(input: RecordWebhookDeliveryInput): Promise<boolean>;
  /**
   * The delivery a `webhook` job points at, its outcome parsed again at this boundary. Null once
   * processed (an earlier attempt finished it) or purged: nothing is left to do.
   */
  loadWebhookDelivery(deliveryRowId: string): Promise<WebhookDeliveryRecord | null>;
  /**
   * Where a delivery's external account lands: every included external account with that
   * provider and external id that its connection's grant covers (`not_covered_since` null, #761),
   * on an active, failed, or needs_attention connection (everything but pending and revoked;
   * failed connections are still polled, so push is the path still working), across workspaces
   * for an app-level URL, and only within the endpoint's own connection when `endpointId` is set.
   * With an `installationId` (#497), only on connections whose `external_installation_id` is that
   * installation: a connection with none recorded is no target.
   */
  listWebhookTargets(
    input: Readonly<{ provider: ProviderId; externalAccountId: string; installationId: string | null; endpointId: string | null }>,
  ): Promise<WebhookTarget[]>;
  /**
   * Where an uninstall naming an installation lands (#480): every connection of the provider whose
   * `external_installation_id` is that installation, by the same status and endpoint rules as
   * `listWebhookTargets`, one entry per connection.
   */
  listInstallationTargets(input: Readonly<{ provider: ProviderId; installationId: string; endpointId: string | null }>): Promise<ConnectionTarget[]>;
  /** Marks a delivery processed and drops its stored outcome, which is no longer needed. */
  finishWebhookDelivery(deliveryRowId: string, finishedAt: Date): Promise<void>;
  /** Deletes delivery records received before `before`: the deduplication window (#28). */
  purgeWebhookDeliveries(before: Date, limit: number): Promise<number>;

  /** Deletes support chat rate limit counters whose window started before `before` (#680). */
  purgeSupportRateLimitCounters(before: Date, limit: number): Promise<number>;
  /** Deletes up to `limit` support attachments claimed before `before` and never sent: objects, then rows. */
  purgeStagedSupportAttachments(before: Date, limit: number): Promise<number>;
  /** Deletes up to `limit` support-attachments objects created before `before` that no row names. */
  purgeOrphanedSupportObjects(before: Date, limit: number): Promise<number>;

  /**
   * Queues the workspace's `sample_data` build and stores `requestedAt`, the instant its replay
   * ends, in one step (enqueue_sample_data_build, #676). A build already queued and not attempted
   * yet takes `requestedAt` instead of a second build. False, changing nothing, once the open
   * build has been attempted.
   */
  enqueueSampleDataBuild(workspaceId: string, requestedAt: Date): Promise<boolean>;
  /** When the workspace's sample data was asked for, or null when no build is waiting for it. */
  loadSampleDataRequest(workspaceId: string): Promise<Date | null>;
  /** Deletes the workspace's sample data request once its build is done. */
  finishSampleDataBuild(workspaceId: string): Promise<void>;
  /** Ids of the workspace's active connections the simulator made (`granted_scopes` holds SIMULATED_SCOPE). */
  listSimulatedConnectionIds(workspaceId: string): Promise<string[]>;
  /** Whether a `sync` job of the workspace is running on a lease that is still held at `at`. */
  hasRunningSync(workspaceId: string, at: Date): Promise<boolean>;
  /** Clears the sync cursor of every account of these connections, so each one's next sync starts afresh. */
  clearSyncCursors(workspaceId: string, connectionIds: readonly string[]): Promise<void>;
  /**
   * Marks every alert of the workspace not dispatched yet as dispatched at `at` (#152), the way the
   * alert delivery migration treats alerts recorded before delivery existed. A replayed history's
   * alerts are history: without this the next tick emails them all as one "N thresholds were
   * crossed" message.
   */
  markAlertsDispatched(workspaceId: string, at: Date): Promise<void>;
}

// Errors carry the operation and the Postgres code only, never row data.
function failure(operation: string, error: { code: string }): Error {
  return new Error(`Job store ${operation} failed (code ${error.code}).`);
}

const MANUAL_SYNC_RESULTS: readonly ManualSyncResult[] = ["queued", "already_queued", "cooldown", "not_found"];

function isManualSyncResult(value: unknown): value is ManualSyncResult {
  return MANUAL_SYNC_RESULTS.some((result) => result === value);
}

// The bound of list_webhook_targets, applied before the webhook job keeps one kind and then one mode,
// so targets of the other kind or the other mode count toward it.
// 20261118140000_webhook_targets_simulated.sql's header says what a target of the delivery's kind
// past the bound gets: a real one its next poll, a simulated one nothing. The header of
// 20261118150000_connection_mode.sql says the same for a target of the delivery's mode.
export const WEBHOOK_TARGET_LIMIT = 100;

// A row the database does not mark simulated is a real connection's. `simulated` is absent, not
// false, from a database before 20261118140000_webhook_targets_simulated.sql (a build promoted
// before the migration ran), so every target reads as real there. A real delivery is then applied
// as before #495, and a simulated one reaches no connection and is lost for good: that migration's
// header says why nothing replays it.
function isSimulatedTarget(row: Readonly<{ simulated: boolean | undefined }>): boolean {
  return row.simulated === true;
}

// webhook_deliveries.outcome holds a WebhookOutcome as JSON: an event's occurredAt and an
// uninstall's occurredAt travel as ISO text and are Dates again once the job reads them back. An
// account uninstall stored without `by` (the only shape before #480) still reads back, and so do
// events stored without `installationId` (the only shape before #497). The other direction does
// not hold: a build before #497 refuses events stored with `installationId`, so after an Instant
// Rollback each Sentry issue delivery received and not yet applied fails its job for good within
// about 15 minutes (5 attempts), and polling brings the same events
// (20261118130000_webhook_targets_installation_match.sql names both mixed windows).
// Beside the outcome, `simulated` records whether the provider's simulated twin verified the
// delivery (#495). It lives in the outcome's JSON, which record_webhook_delivery stores as given
// and the job clears once the delivery is processed, so it needs no column. A delivery stored
// before #495 has none and reads back as null. A build before #495 refuses every outcome stored
// with it, so after an Instant Rollback to such a build each delivery received and not yet applied
// fails its job for good within about 15 minutes: polling brings a real connection the same
// events, and a real uninstall shows at its next sync, which finds the grant gone.
// `mode` (#481), on events and uninstalls, is the live or test mode the delivery names. An outcome
// stored without it (every shape before #481) still reads back and reaches connections of every
// mode, as before. A build before #481 refuses an outcome stored with it, the third mixed window of
// 20261118150000_connection_mode.sql.
// An event's `attributes` (#155) travel in the outcome as they are. A build before #155 refuses an
// outcome whose events carry them, so after an Instant Rollback to such a build each Vercel
// deployment delivery received and not yet applied fails its job for good within about 15 minutes,
// and polling brings the same events without attributes. An event is stored once per dedupe key and
// never gains attributes later, so events stored by a build before #155 (in the rollback, or while
// it serves after the migration on an upgrade) keep none for good, and a figure by environment
// counts from when the build with #155 was promoted (20261202140000_activity_event_attributes.sql
// names both windows).
const StoredModeSchema = z.enum(connectionModes).exactOptional();
const StoredWebhookOutcomeSchema = z.union([
  z.strictObject({
    kind: z.literal("events"),
    externalAccountId: z.string().min(1),
    installationId: z.string().min(1).exactOptional(),
    mode: StoredModeSchema,
    events: z.array(ActivityEventSchema.extend({ occurredAt: z.iso.datetime().transform((value) => new Date(value)) })),
    simulated: z.boolean().exactOptional(),
  }),
  z.strictObject({
    kind: z.literal("uninstalled"),
    by: z.literal("account").exactOptional(),
    externalAccountId: z.string().min(1),
    mode: StoredModeSchema,
    occurredAt: z.iso.datetime().transform((value) => new Date(value)),
    simulated: z.boolean().exactOptional(),
  }),
  z.strictObject({
    kind: z.literal("uninstalled"),
    by: z.literal("installation"),
    installationId: z.string().min(1),
    mode: StoredModeSchema,
    occurredAt: z.iso.datetime().transform((value) => new Date(value)),
    simulated: z.boolean().exactOptional(),
  }),
  z.strictObject({ kind: z.literal("ignored"), reason: z.string(), simulated: z.boolean().exactOptional() }),
]);

/**
 * A delivery's outcome as record_webhook_delivery stores it, with whether the provider's simulated
 * twin verified it. A `source` (#428) is left out: the route records it for the setup panel, and
 * the job has no use for it.
 */
export function webhookOutcomeToJson(outcome: WebhookOutcome, simulated: boolean): Json {
  if (outcome.kind === "uninstalled") return { ...outcome, occurredAt: outcome.occurredAt.toISOString(), simulated };
  if (outcome.kind === "ignored") return { kind: outcome.kind, reason: outcome.reason, simulated };
  return {
    kind: outcome.kind,
    externalAccountId: outcome.externalAccountId,
    ...(outcome.installationId === undefined ? {} : { installationId: outcome.installationId }),
    ...(outcome.mode === undefined ? {} : { mode: outcome.mode }),
    events: outcome.events.map((event) => ({ ...event, occurredAt: event.occurredAt.toISOString() })),
    simulated,
  };
}

/**
 * A stored outcome read back with its `simulated` (null when stored before #495), or null when it
 * is not the shape webhookOutcomeToJson writes.
 */
export function webhookOutcomeFromJson(value: unknown): Readonly<{ outcome: WebhookOutcome; simulated: boolean | null }> | null {
  const parsed = StoredWebhookOutcomeSchema.safeParse(value);
  if (!parsed.success) return null;
  const { simulated, ...outcome } = parsed.data;
  return { outcome, simulated: simulated ?? null };
}

export function createSupabaseJobStore(): JobStore {
  const db = createAdminClient();

  return {
    async enqueueDueSyncs(limit) {
      const { data, error } = await db.rpc("enqueue_due_syncs", { p_limit: limit });
      if (error) throw failure("enqueue_due_syncs", error);
      return data;
    },

    async markSimulatedSyncsDue(at) {
      const due = at.toISOString();
      const parkedAfter = new Date(at.getTime() + PARKED_SYNC_AFTER_MS).toISOString();
      // Every active simulated connection that is not parked, including ones already due or never
      // scheduled. Moving those to `at` keeps them due as long as the watcher's clock is not ahead
      // of the database's now() (both are this machine locally); the count then answers "is
      // anything active to stream", which the watch loop reports when the answer is no.
      const { data, error } = await db
        .from("connections")
        .update({ next_sync_at: due })
        .contains("granted_scopes", [SIMULATED_SCOPE])
        .eq("status", "active")
        .or(`next_sync_at.is.null,next_sync_at.lte."${parkedAfter}"`)
        .select("id");
      if (error) throw failure("mark simulated syncs due", error);
      return data.length;
    },

    async enqueueSync({ workspaceId, connectionId }) {
      const { data, error } = await db.rpc("enqueue_sync_job", {
        p_workspace_id: workspaceId,
        p_connection_id: connectionId,
      });
      if (error) throw failure("enqueue_sync_job", error);
      return data;
    },

    async requestManualSync({ workspaceId, connectionId, cooldownSeconds }) {
      const { data, error } = await db.rpc("request_manual_sync", {
        p_workspace_id: workspaceId,
        p_connection_id: connectionId,
        p_cooldown_seconds: cooldownSeconds,
      });
      if (error) throw failure("request_manual_sync", error);
      if (!isManualSyncResult(data)) throw new Error("Job store request_manual_sync returned an unknown result.");
      return data;
    },

    async enqueueRetention(dedupeKey) {
      const { data, error } = await db
        .from("sync_jobs")
        .upsert({ kind: "retention", dedupe_key: dedupeKey }, { onConflict: "dedupe_key", ignoreDuplicates: true })
        .select("id");
      if (error) throw failure("enqueue retention", error);
      return data.length > 0;
    },

    async claimJobs(limit, leaseSeconds) {
      const { data, error } = await db
        .rpc("claim_sync_jobs", { p_limit: limit, p_lease_seconds: leaseSeconds })
        .select(CLAIMED_JOB_COLUMNS);
      if (error) throw failure("claim_sync_jobs", error);
      return data;
    },

    async claimWebhookJobs(limit, leaseSeconds) {
      const { data, error } = await db
        .rpc("claim_webhook_jobs", { p_limit: limit, p_lease_seconds: leaseSeconds })
        .select(CLAIMED_JOB_COLUMNS);
      if (error) throw failure("claim_webhook_jobs", error);
      return data;
    },

    async claimSyncOverruns(limit, leaseSeconds) {
      const { data, error } = await db
        .rpc("claim_sync_overruns", { p_limit: limit, p_lease_seconds: leaseSeconds })
        .select(CLAIMED_JOB_COLUMNS);
      if (error) throw failure("claim_sync_overruns", error);
      return data;
    },

    async startJob(jobId, startedAt) {
      const { error } = await db.from("sync_jobs").update({ started_at: startedAt.toISOString() }).eq("id", jobId).eq("status", "running");
      if (error) throw failure("start", error);
    },

    async releaseJob(jobId) {
      const { data: job, error: readError } = await db
        .from("sync_jobs")
        .select("attempts")
        .eq("id", jobId)
        .eq("status", "running")
        .maybeSingle();
      if (readError) throw failure("release read", readError);
      if (job === null) return;
      const { error } = await db
        .from("sync_jobs")
        .update({
          status: "queued",
          locked_until: null,
          started_at: null,
          attempts: Math.max(0, job.attempts - 1),
        })
        .eq("id", jobId)
        .eq("status", "running");
      if (error) throw failure("release", error);
    },

    async completeJob(jobId, finishedAt) {
      const { error } = await db
        .from("sync_jobs")
        .update({
          status: "succeeded",
          locked_until: null,
          finished_at: finishedAt.toISOString(),
          error_code: null,
          error_reference: null,
        })
        .eq("id", jobId);
      if (error) throw failure("complete", error);
    },

    async retryJob(jobId, runAfter, { errorCode, errorReference }) {
      const { error } = await db
        .from("sync_jobs")
        .update({
          status: "queued",
          locked_until: null,
          // Not started again until the next claim's tick starts it, as releaseJob leaves it.
          started_at: null,
          run_after: runAfter.toISOString(),
          error_code: errorCode,
          error_reference: errorReference,
        })
        .eq("id", jobId);
      if (error) throw failure("retry", error);
    },

    async failJob(jobId, finishedAt, { errorCode, errorReference }) {
      const { error } = await db
        .from("sync_jobs")
        .update({
          status: "failed",
          locked_until: null,
          finished_at: finishedAt.toISOString(),
          error_code: errorCode,
          error_reference: errorReference,
        })
        .eq("id", jobId);
      if (error) throw failure("fail", error);
    },

    async getConnection({ workspaceId, connectionId }) {
      const { data, error } = await db
        .from("connections")
        .select(
          "id, workspace_id, provider, status, display_name, authorized_account_label, poll_interval_seconds, consecutive_failures, missing_scopes, external_installation_id, mode",
        )
        .eq("id", connectionId)
        .eq("workspace_id", workspaceId)
        .maybeSingle();
      if (error) throw failure("connection read", error);
      return data;
    },

    async listIncludedAccounts({ workspaceId, connectionId }) {
      // The read started longest ago first, never started first (#760): a sync stopped at its
      // deadline leaves the accounts it did not reach first in line, an account whose read failed
      // or was cut off goes to the back, and a connection with more included accounts than this
      // bound reaches them all across syncs. created_at, then id, makes the order total.
      // Through external_accounts_workspace_connection_idx; the sort is one connection's included
      // accounts in memory, with no index on last_sync_started_at, which every sync rewrites
      // (20261202150100_account_sync_started.sql says why). An account the grant does not cover is
      // never read, so it neither fails a sync nor holds back the connection's round (#761).
      const { data, error } = await db
        .from("external_accounts")
        .select("id, external_id, display_name, sync_cursor, first_synced_at, events_covered_from, last_sync_started_at, last_error_code")
        .eq("workspace_id", workspaceId)
        .eq("connection_id", connectionId)
        .eq("included", true)
        .is("not_covered_since", null)
        .order("last_sync_started_at", { ascending: true, nullsFirst: true })
        .order("created_at")
        .order("id")
        .limit(SYNC_ACCOUNT_LIMIT);
      if (error) throw failure("accounts read", error);
      return data;
    },

    async accountRound({ workspaceId, connectionId }) {
      // One row each, through the same index as listIncludedAccounts and over the same accounts:
      // the one whose latest read completed longest ago, and the one next in line, nulls first in
      // both.
      const [oldestRead, nextInLine] = await Promise.all([
        db
          .from("external_accounts")
          .select("last_synced_at")
          .eq("workspace_id", workspaceId)
          .eq("connection_id", connectionId)
          .eq("included", true)
          .is("not_covered_since", null)
          .order("last_synced_at", { ascending: true, nullsFirst: true })
          .limit(1),
        db
          .from("external_accounts")
          .select("last_sync_started_at")
          .eq("workspace_id", workspaceId)
          .eq("connection_id", connectionId)
          .eq("included", true)
          .is("not_covered_since", null)
          .order("last_sync_started_at", { ascending: true, nullsFirst: true })
          .limit(1),
      ]);
      if (oldestRead.error) throw failure("account round read", oldestRead.error);
      if (nextInLine.error) throw failure("account round read", nextInLine.error);
      const next = nextInLine.data[0];
      return {
        readSince: oldestRead.data[0]?.last_synced_at ?? null,
        unstarted: next !== undefined && next.last_sync_started_at === null,
      };
    },

    async updateConnection({ workspaceId, connectionId }, patch) {
      const { error } = await db
        .from("connections")
        .update(patch)
        .eq("id", connectionId)
        .eq("workspace_id", workspaceId);
      if (error) throw failure("connection update", error);
    },

    async updateConnectionInStatus({ workspaceId, connectionId }, statuses, patch) {
      const { data, error } = await db
        .from("connections")
        .update(patch)
        .eq("id", connectionId)
        .eq("workspace_id", workspaceId)
        .in("status", [...statuses])
        .select("id");
      if (error) throw failure("connection update", error);
      return data.length > 0;
    },

    loadCredential(key) {
      return loadCredential(key);
    },

    saveCredential(key, credential) {
      return saveCredential({ ...key, credential });
    },

    acquireCredentialRefreshLock(key, leaseSeconds) {
      return acquireCredentialRefreshLock(key, leaseSeconds);
    },

    releaseCredentialRefreshLock(key, lockId) {
      return releaseCredentialRefreshLock(key, lockId);
    },

    async latestResets(workspaceId, externalAccountId) {
      const { data, error } = await db.rpc("latest_usage_resets", {
        p_workspace_id: workspaceId,
        p_external_account_id: externalAccountId,
      });
      if (error) throw failure("latest_usage_resets", error);
      return new Map(data.map((row) => [row.metric_key, row.resets_at]));
    },

    async upsertSnapshots(rows) {
      // One request after another, so a sync holds one of the Data API's database connections at a
      // time and stops at the first failure.
      for (let start = 0; start < rows.length; start += SNAPSHOT_UPSERT_CHUNK_ROWS) {
        const { error } = await db
          .from("usage_snapshots")
          .upsert(rows.slice(start, start + SNAPSHOT_UPSERT_CHUNK_ROWS), { onConflict: "external_account_id,metric_key,snapshot_date" });
        if (error) throw failure("snapshot upsert", error);
      }
    },

    async insertEvents(rows) {
      if (rows.length === 0) return 0;
      const { data, error } = await db.rpc("insert_activity_events", { p_rows: [...rows] });
      if (error) throw failure("insert_activity_events", error);
      return data;
    },

    async updateAccount(workspaceId, externalAccountId, patch) {
      const { error } = await db
        .from("external_accounts")
        .update(patch)
        .eq("id", externalAccountId)
        .eq("workspace_id", workspaceId);
      if (error) throw failure("account update", error);
    },

    async purgeSnapshots(beforeDate, limit) {
      const { data, error } = await db.rpc("purge_usage_snapshots", { p_before: beforeDate, p_limit: limit });
      if (error) throw failure("purge_usage_snapshots", error);
      return data;
    },

    async purgeEvents(before, limit) {
      const { data, error } = await db.rpc("purge_activity_events", { p_before: before.toISOString(), p_limit: limit });
      if (error) throw failure("purge_activity_events", error);
      return data;
    },

    async purgeJobs(before, limit) {
      const { data, error } = await db.rpc("purge_sync_jobs", { p_before: before.toISOString(), p_limit: limit });
      if (error) throw failure("purge_sync_jobs", error);
      return data;
    },

    async purgeOAuthStates(before, limit) {
      const { data, error } = await db.rpc("purge_oauth_states", { p_before: before.toISOString(), p_limit: limit });
      if (error) throw failure("purge_oauth_states", error);
      return data;
    },

    async purgeRateLimitCounters(before, limit) {
      const { data, error } = await db.rpc("purge_public_rate_limit_counters", { p_before: before.toISOString(), p_limit: limit });
      if (error) throw failure("purge_public_rate_limit_counters", error);
      return data;
    },

    async purgeMetricViews(beforeDate, limit) {
      const { data, error } = await db.rpc("purge_published_metric_views", { p_before: beforeDate, p_limit: limit });
      if (error) throw failure("purge_published_metric_views", error);
      return data;
    },

    async purgeNotificationDeliveries(before, limit) {
      const { data, error } = await db.rpc("purge_notification_deliveries", { p_before: before.toISOString(), p_limit: limit });
      if (error) throw failure("purge_notification_deliveries", error);
      return data;
    },

    async enqueueAlertDispatches() {
      const { data, error } = await db.rpc("enqueue_alert_dispatches");
      if (error) throw failure("enqueue_alert_dispatches", error);
      return data;
    },

    async enqueueDigests(date) {
      const { data, error } = await db.rpc("enqueue_digests", { p_date: date });
      if (error) throw failure("enqueue_digests", error);
      return data;
    },

    async enqueueDailySummaries(date) {
      const { data, error } = await db.rpc("enqueue_daily_summaries", { p_date: date });
      if (error) throw failure("enqueue_daily_summaries", error);
      return data;
    },

    async listSummaryConnections(workspaceId) {
      const { rows, complete } = await readAllPages(async (from, to) => {
        const { data, error } = await db
          .from("connections")
          .select("id, provider")
          .eq("workspace_id", workspaceId)
          .neq("status", "revoked")
          .order("id")
          .range(from, to);
        if (error) throw failure("summary connections read", error);
        return data;
      }, SUMMARY_ROW_LIMIT);
      if (!complete) log.warn("daily_summary.connections_truncated", { workspaceId, rows: rows.length });
      return rows;
    },

    async listSnapshotsBetween(workspaceId, fromDate, toDate) {
      const { rows, complete } = await readAllPages(async (from, to) => {
        const { data, error } = await db
          .from("usage_snapshots")
          .select(
            "connection_id, external_account_id, metric_key, kind, label, snapshot_date, value, unit, amount_minor, currency, period_start, period_end, point_at, resets_at, retrieved_at, provenance_source, pricing_source",
          )
          .eq("workspace_id", workspaceId)
          .gte("snapshot_date", fromDate)
          .lte("snapshot_date", toDate)
          // The (workspace_id, snapshot_date desc) index. Newest first, so if the bound is reached
          // the oldest days are the ones cut, and the projections lose history before the day's
          // values. `id` last makes the order total, so pages neither skip nor repeat a row.
          .order("snapshot_date", { ascending: false })
          .order("id")
          .range(from, to);
        if (error) throw failure("summary snapshots read", error);
        return data;
      }, SUMMARY_ROW_LIMIT);
      if (!complete) log.warn("daily_summary.snapshots_truncated", { workspaceId, rows: rows.length });
      return rows;
    },

    async getAnomalySettings(workspaceId) {
      const [workspace, mutes] = await Promise.all([
        db.from("workspaces").select("anomaly_detection_enabled").eq("id", workspaceId).maybeSingle(),
        db
          .from("anomaly_mutes")
          .select("provider, metric_key")
          .eq("workspace_id", workspaceId)
          .order("created_at")
          .limit(ANOMALY_MUTE_LIMIT),
      ]);
      if (workspace.error) throw failure("anomaly settings read", workspace.error);
      if (mutes.error) throw failure("anomaly mutes read", mutes.error);
      // A workspace deleted since the job was queued has nothing left to check.
      return { enabled: workspace.data?.anomaly_detection_enabled ?? false, mutes: mutes.data };
    },

    async listAnomalySnapshots(workspaceId, fromDate, toDate) {
      // Pages newest first over usage_snapshots_workspace_date_idx (workspace_id, snapshot_date
      // desc), bounded by ANOMALY_ROW_LIMIT: a cut read loses the oldest history, never the
      // checked day (#219).
      const { rows, complete } = await readAllPages(async (from, to) => {
        const { data, error } = await db
          .from("usage_snapshots")
          .select(
            "connection_id, external_account_id, metric_key, kind, label, snapshot_date, value, unit, amount_minor, currency, period_start, period_end, point_at, resets_at, retrieved_at, provenance_source, pricing_source",
          )
          .eq("workspace_id", workspaceId)
          .in("kind", [...ANOMALY_KINDS])
          .is("point_at", null)
          .gte("snapshot_date", fromDate)
          .lte("snapshot_date", toDate)
          .order("snapshot_date", { ascending: false })
          .order("id")
          .range(from, to);
        if (error) throw failure("anomaly snapshots read", error);
        return data;
      }, ANOMALY_ROW_LIMIT);
      if (!complete) log.warn("anomaly.snapshots_truncated", { workspaceId, rows: rows.length });
      // Back to oldest first, then by id, the order a complete read gave the rules: findAnomalies
      // keeps the first of two rows of one day it cannot tell apart. The sort is stable, so the
      // id order within each day stays.
      return rows.sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));
    },

    async recordWebhookDelivery({ provider, deliveryId, endpointId, outcome, simulated }) {
      const { data, error } = await db.rpc("record_webhook_delivery", {
        p_provider: provider,
        p_delivery_id: deliveryId,
        p_outcome: webhookOutcomeToJson(outcome, simulated),
        ...(endpointId === null ? {} : { p_endpoint_id: endpointId }),
      });
      if (error) throw failure("record_webhook_delivery", error);
      return data;
    },

    async loadWebhookDelivery(deliveryRowId) {
      const { data, error } = await db
        .from("webhook_deliveries")
        .select("id, provider, endpoint_id, outcome")
        .eq("id", deliveryRowId)
        .eq("status", "received")
        .maybeSingle();
      if (error) throw failure("webhook delivery read", error);
      if (data === null) return null;
      const provider = ProviderIdSchema.safeParse(data.provider);
      const stored = webhookOutcomeFromJson(data.outcome);
      // Only that the shape is wrong: zod issues would echo the stored values. A received delivery
      // is never ignored: record_webhook_delivery stores those processed.
      if (!provider.success || stored === null || stored.outcome.kind === "ignored") {
        throw new Error("Job store webhook delivery has an unexpected shape.");
      }
      return { id: data.id, provider: provider.data, endpointId: data.endpoint_id, outcome: stored.outcome, simulated: stored.simulated };
    },

    async listWebhookTargets({ provider, externalAccountId, installationId, endpointId }) {
      const { data, error } = await db.rpc("list_webhook_targets", {
        p_provider: provider,
        p_external_id: externalAccountId,
        ...(installationId === null ? {} : { p_installation_id: installationId }),
        ...(endpointId === null ? {} : { p_endpoint_id: endpointId }),
      });
      if (error) throw failure("list_webhook_targets", error);
      if (data.length >= WEBHOOK_TARGET_LIMIT) log.warn("webhook.targets_truncated", { provider, targets: data.length });
      return data.map((row) => ({
        workspaceId: row.workspace_id,
        connectionId: row.connection_id,
        accountId: row.account_id,
        grantedAt: row.granted_at,
        simulated: isSimulatedTarget(row),
        // Null for a connection with no recorded mode (the generated type misses that the column is
        // nullable), and absent from a database before 20261118150000_connection_mode.sql, where a
        // Stripe delivery then reaches no connection. No poll covers that window: getConnection
        // selects `mode` too, so every sync fails until the migration runs (its window 2).
        mode: row.mode ?? null,
      }));
    },

    async listInstallationTargets({ provider, installationId, endpointId }) {
      const { data, error } = await db.rpc("list_webhook_targets", {
        p_provider: provider,
        p_installation_id: installationId,
        ...(endpointId === null ? {} : { p_endpoint_id: endpointId }),
      });
      if (error) throw failure("list_webhook_targets", error);
      if (data.length >= WEBHOOK_TARGET_LIMIT) log.warn("webhook.targets_truncated", { provider, targets: data.length });
      // One row per connection, with no account: an uninstall acts on connections.
      return data.map((row) => ({
        workspaceId: row.workspace_id,
        connectionId: row.connection_id,
        grantedAt: row.granted_at,
        simulated: isSimulatedTarget(row),
        mode: row.mode ?? null,
      }));
    },

    async finishWebhookDelivery(deliveryRowId, finishedAt) {
      const { error } = await db
        .from("webhook_deliveries")
        .update({ status: "processed", processed_at: finishedAt.toISOString(), outcome: null })
        .eq("id", deliveryRowId);
      if (error) throw failure("webhook delivery finish", error);
    },

    async purgeWebhookDeliveries(before, limit) {
      const { data, error } = await db.rpc("purge_webhook_deliveries", { p_before: before.toISOString(), p_limit: limit });
      if (error) throw failure("purge_webhook_deliveries", error);
      return data;
    },

    async purgeSupportRateLimitCounters(before, limit) {
      const { data, error } = await db.rpc("purge_support_rate_limit_counters", { p_before: before.toISOString(), p_limit: limit });
      if (error) throw failure("purge_support_rate_limit_counters", error);
      return data;
    },

    purgeStagedSupportAttachments: purgeStagedAttachments,

    purgeOrphanedSupportObjects: purgeOrphanedObjects,

    async enqueueSampleDataBuild(workspaceId, requestedAt) {
      const { data, error } = await db.rpc("enqueue_sample_data_build", {
        p_workspace_id: workspaceId,
        p_requested_at: requestedAt.toISOString(),
      });
      if (error) throw failure("enqueue_sample_data_build", error);
      return data;
    },

    async loadSampleDataRequest(workspaceId) {
      const { data, error } = await db.from("sample_data_requests").select("requested_at").eq("workspace_id", workspaceId).maybeSingle();
      if (error) throw failure("sample data request read", error);
      return data === null ? null : new Date(data.requested_at);
    },

    async finishSampleDataBuild(workspaceId) {
      const { error } = await db.from("sample_data_requests").delete().eq("workspace_id", workspaceId);
      if (error) throw failure("sample data request delete", error);
    },

    async listSimulatedConnectionIds(workspaceId) {
      const { data, error } = await db
        .from("connections")
        .select("id")
        .eq("workspace_id", workspaceId)
        .eq("status", "active")
        .contains("granted_scopes", [SIMULATED_SCOPE])
        .order("created_at")
        .limit(SIMULATED_CONNECTION_LIMIT);
      if (error) throw failure("simulated connections read", error);
      return data.map((row) => row.id);
    },

    async hasRunningSync(workspaceId, at) {
      const { count, error } = await db
        .from("sync_jobs")
        .select("id", { count: "exact", head: true })
        .eq("workspace_id", workspaceId)
        .eq("kind", "sync")
        .eq("status", "running")
        .gt("locked_until", at.toISOString());
      if (error) throw failure("running syncs read", error);
      return (count ?? 0) > 0;
    },

    async clearSyncCursors(workspaceId, connectionIds) {
      // In lists of ID_FILTER_CHUNK_SIZE connections (#735), so no request outgrows the gateway's
      // limit however many it is given. No connections send no request.
      await foldByIdChunks<void, void>(
        connectionIds,
        async (ids) => {
          const { error } = await db
            .from("external_accounts")
            .update({ sync_cursor: null })
            .eq("workspace_id", workspaceId)
            .in("connection_id", ids);
          if (error) throw failure("cursor reset", error);
        },
        () => undefined,
        undefined,
      );
    },

    async markAlertsDispatched(workspaceId, at) {
      const { error } = await db
        .from("triggered_alerts")
        .update({ dispatched_at: at.toISOString() })
        .eq("workspace_id", workspaceId)
        .is("dispatched_at", null);
      if (error) throw failure("alerts dispatched update", error);
    },
  };
}
