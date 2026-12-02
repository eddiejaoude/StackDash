import { setTimeout as sleep } from "node:timers/promises";

import {
  AccountNotCoveredError,
  AdapterError,
  AdapterTimeoutError,
  AuthRevokedError,
  InvalidResponseError,
  PermissionMissingError,
  ProviderUnavailableError,
  RateLimitedError,
} from "@/lib/adapters/errors";
import { backfillFrom, eventsCoveredFromProblem } from "@/lib/adapters/backfill";
import { validateAdapterEvents } from "@/lib/adapters/events";
import { validateAdapterMetrics } from "@/lib/adapters/metrics";
import { declaredProjectedSpend } from "@/lib/adapters/registry";
import { isSimulatedAdapter, SIMULATE_PROVIDERS_ENV } from "@/lib/adapters/simulated";
import { isSimulatedCredential } from "@/lib/adapters/simulated/marker";
import {
  credentialInstallationId,
  type OAuthClient,
  type OAuthContext,
  type OAuthCredential,
  type ProviderAdapter,
  type ProviderId,
} from "@/lib/adapters/types";
import { refreshIfExpiring } from "@/lib/connections/credential-refresh";
import { AFTER_SYNC_BUDGET_MS } from "@/lib/connections/webhook-setup";
import type { LogFields, Logger } from "@/lib/log/logger";
import type { NotificationDeps } from "@/lib/notifications/dispatch";
import { providerName } from "@/lib/providers";
import type { Database } from "@/lib/supabase/database.types";

import { BACKOFF_CAP_MS, backoffDelayMs, rateLimitDelayMs } from "./backoff";
import { buildFirstSyncSummary } from "./first-sync-summary";
import { ingestSyncResult } from "./ingest";
import {
  SYNC_ACCOUNT_LIMIT,
  type ClaimedJob,
  type ConnectionKey,
  type ConnectionPatch,
  type EventRow,
  type IncludedAccount,
  type JobStore,
  type SyncConnection,
} from "./store";

/*
 * One sync job for one connection (#44, #60). Strategy pattern: the job holds a ProviderAdapter and
 * never branches on provider id; failures are classified by AdapterError.code only.
 */

type ConnectionStatus = Database["public"]["Enums"]["connection_status"];

export const SYNC_FAILED_TYPE_ID = "stackdash.sync_failed";

export type JobOutcome =
  | { status: "succeeded" }
  | { status: "retry"; runAfter: Date; errorCode: string; errorReference: string | null }
  | { status: "failed"; errorCode: string; errorReference: string | null };

export type SyncDeps = Readonly<{
  store: JobStore;
  getAdapter: (id: ProviderId) => ProviderAdapter;
  loadOAuthClient: (adapter: ProviderAdapter) => OAuthClient | null;
  createOAuthContext: (client: OAuthClient) => OAuthContext;
  now: () => Date;
  // Returns a value in [0, 1); injected so tests can pin the jitter.
  random: () => number;
  logError: (event: string, error: unknown, fields?: LogFields) => string;
  log: Logger;
  // evaluateWorkspaceAlerts from src/lib/alerts/run.ts in production; injected so tests stub it.
  evaluateAlerts: (workspaceId: string, now: Date) => Promise<unknown>;
  // evaluateConnectionAchievements from src/lib/achievements/run.ts in production (#413); injected
  // so tests stub it.
  evaluateAchievements: (workspaceId: string, connectionId: string, now: Date) => Promise<unknown>;
  // addMissingSourceWebhooks from src/lib/connections/webhook-setup.ts in production (#428): gives
  // the sources a connection reads since its last sync (GitLab projects) their webhook, and updates
  // once each webhook an older build made (#617), for a connection whose webhooks were set up
  // automatically per source. Injected so tests stub it.
  // Returns before any query for a provider without per-source webhooks.
  addMissingSourceWebhooks: (workspaceId: string, connectionId: string, provider: ProviderId) => Promise<unknown>;
  // Built per alert_dispatch or digest job (createNotificationDeps in production), so a broken
  // email configuration fails that job only.
  notifications: () => NotificationDeps;
}>;

/** A failure that is ours or the instance's, not the provider's. */
class SyncSetupError extends Error {
  constructor(
    readonly code: "provider_not_configured" | "credential_missing" | "simulated_credential",
    message: string,
  ) {
    super(message);
    this.name = "SyncSetupError";
  }
}

// What a job whose lease expired ends with, the code its row has always carried, and what the
// connection records when that job is a sync (#760).
const SYNC_OVERRUN_CODE = "lease_expired";

/**
 * A sync its tick did not finish (#760): its job's lease expired while it ran, because the tick
 * was stopped at the route's maxDuration, or died.
 */
class SyncOverrunError extends Error {
  readonly code = SYNC_OVERRUN_CODE;

  constructor() {
    super("The sync's lease expired before its tick finished it");
    this.name = "SyncOverrunError";
  }
}

// The user has to act (reconnect, grant scopes, or delete a simulated connection): retrying cannot help.
const PERMANENT_CODES: Record<string, true> = {
  auth_revoked: true,
  permission_missing: true,
  credential_missing: true,
  simulated_credential: true,
};

// Accounts in a row the provider did not answer, with no account read, that are its outage (#761).
const OUTAGE_ACCOUNTS = 2;

// Healthy means syncing normally. needs_attention and failed are the two failure states; an
// episode starts when a connection leaves `active` for one of them.
export const SYNCABLE_CONNECTION_STATUSES = ["active", "failed"] as const satisfies readonly ConnectionStatus[];
const SYNCABLE_STATUSES: ReadonlySet<ConnectionStatus> = new Set(SYNCABLE_CONNECTION_STATUSES);

function addMs(at: Date, ms: number): Date {
  return new Date(at.getTime() + ms);
}

/**
 * Syncs the job's connection. `deadline` is set by the tick (runTick): the sync's accounts end by
 * it, those left come first in the next sync, and the after-sync pass starts only if its budget
 * ends by it too (#760). Left out by the syncs that run outside a tick, which hold no lease: the
 * demo seed and event, and the sample data replay on its moved clock.
 */
export async function runSyncJob(job: ClaimedJob, deps: SyncDeps, deadline?: Date): Promise<JobOutcome> {
  if (job.workspace_id === null || job.connection_id === null) {
    // The table's checks make this unreachable for kind 'sync'; fail loudly rather than guess.
    return { status: "failed", errorCode: "invalid_job", errorReference: null };
  }
  const key: ConnectionKey = { workspaceId: job.workspace_id, connectionId: job.connection_id };
  const connection = await deps.store.getConnection(key);
  // Deleted, disconnected, or waiting for the user: nothing to do, and nothing went wrong.
  if (connection === null || !SYNCABLE_STATUSES.has(connection.status)) {
    deps.log.info("sync.skipped", { jobId: job.id, connectionId: key.connectionId, status: connection?.status ?? "missing" });
    return { status: "succeeded" };
  }

  let applied: boolean;
  try {
    const recovery = await syncConnection({ adapter: deps.getAdapter(connection.provider), connection, key, job, deadline, deps });
    // Stopped before its first account (#760): it read nothing, so it writes nothing, not even the
    // end of a failure episode, evaluates nothing new, and leaves the connection as due as it was.
    if (recovery === null) return { status: "succeeded" };
    applied = await writeConnection({ source: "sync", outcome: "succeeded", job, key, patch: recovery, deps });
  } catch (error) {
    return handleFailure({ error, source: "sync", job, connection, key, deps });
  }

  // Thresholds (#65) are checked against the fresh snapshots. A failure here is logged and does
  // not fail the sync: the data is stored, and the next successful sync evaluates again.
  try {
    await deps.evaluateAlerts(key.workspaceId, deps.now());
  } catch (error) {
    deps.logError("sync.alert_evaluation_failed", error, { jobId: job.id, workspaceId: key.workspaceId });
  }
  // Achievements (#413) of the projects this connection's accounts belong to, from the fresh
  // evidence. Likewise never fails the sync: earning is idempotent, so the next sync catches up.
  try {
    await deps.evaluateAchievements(key.workspaceId, key.connectionId, deps.now());
  } catch (error) {
    deps.logError("sync.achievement_evaluation_failed", error, {
      jobId: job.id,
      workspaceId: key.workspaceId,
      connectionId: key.connectionId,
    });
  }
  // An uninstall took the connection out of service while it synced (#487): it waits for a
  // reconnect, so no webhook is created for it. Nor does the pass start unless its own budget ends
  // by the deadline (#760): it is provider work of its own, and the margin after the deadline
  // (SYNC_DEADLINE_MARGIN_MS in src/lib/jobs/runner.ts) covers only a source's second call in a row
  // and recording the job. A sync that cannot read every account keeps that budget once the first
  // round of reads is done (syncConnection); one that reads every account starts the pass only if
  // its accounts left the budget, and otherwise leaves it to a later sync.
  if (!applied || (deadline !== undefined && deadline.getTime() - deps.now().getTime() < AFTER_SYNC_BUDGET_MS)) {
    return { status: "succeeded" };
  }
  // A source added since the last sync gets its webhook (#428), and a webhook an older build made is
  // updated (#617). Likewise never fails the sync: a later sync's pass tries again, and polling
  // brings the source's events meanwhile.
  try {
    await deps.addMissingSourceWebhooks(key.workspaceId, key.connectionId, connection.provider);
  } catch (error) {
    deps.logError("sync.source_webhooks_failed", error, {
      jobId: job.id,
      workspaceId: key.workspaceId,
      connectionId: key.connectionId,
    });
  }
  return { status: "succeeded" };
}

/**
 * Reads and stores the included accounts, the one whose read started longest ago first, until the
 * deadline (#760). Returns the connection's recovery patch for the caller to write, or null when
 * the deadline came before the first account, so nothing was read.
 */
async function syncConnection(input: {
  adapter: ProviderAdapter;
  connection: SyncConnection;
  key: ConnectionKey;
  job: ClaimedJob;
  deadline: Date | undefined;
  deps: SyncDeps;
}): Promise<ConnectionPatch | null> {
  const { adapter, connection, key, deps } = input;
  let credential = await deps.store.loadCredential(key);
  if (credential === null) throw new SyncSetupError("credential_missing", "Connection has no stored credential");
  // A credential the simulator minted (#131) is made up: it is never handed to a real adapter,
  // which would send it to the provider. The credential is loaded and checked before the client,
  // so a refusal never depends on whether the real provider's OAuth app is configured here. It also
  // means a missing credential outranks an unconfigured provider: such a connection reports
  // `credential_missing` and needs attention at once, rather than `provider_not_configured`, which
  // is retried and ends in `failed`.
  if (isSimulatedCredential(credential) && !isSimulatedAdapter(adapter)) {
    throw new SyncSetupError(
      "simulated_credential",
      `${adapter.id} connection holds a simulated credential while ${SIMULATE_PROVIDERS_ENV} is off`,
    );
  }
  // A connection made before #480 has no installation id, and the id is only in the sealed
  // credential, so SQL could not backfill it: the first sync fills it, before any provider call, so
  // even a sync that then fails leaves it set. Never rewritten here: only a grant changes it.
  if (connection.external_installation_id === null) {
    const installationId = credentialInstallationId(adapter, credential);
    if (installationId !== null) await deps.store.updateConnection(key, { external_installation_id: installationId });
  }
  // The mode is in the sealed credential too (#481). The backfill read it from the account label,
  // so the first sync after it, and every later one, checks it against the credential before any
  // provider call: a mode that disagrees is corrected, since the credential is what the grant was,
  // and a null fills (only on a database before 20261118150200_contract_connection_mode.sql, which
  // refuses a Stripe connection past pending without a mode). A refresh keeps the mode (Stripe
  // refuses one for the other), so this writes only once per connection.
  const mode = adapter.modeOf?.(credential) ?? null;
  if (mode !== null && connection.mode !== mode) await deps.store.updateConnection(key, { mode });

  const client = deps.loadOAuthClient(adapter);
  if (client === null) {
    throw new SyncSetupError("provider_not_configured", `${adapter.id} OAuth client is not configured on this instance`);
  }
  const ctx = deps.createOAuthContext(client);
  // Under the connection's refresh lock, which automatic webhook setup and removal also take (#496).
  credential = await refreshIfExpiring(adapter, credential, key, ctx, {
    store: deps.store,
    now: deps.now,
    sleep: (ms) => sleep(ms),
    logError: deps.logError,
  });

  const accounts = await deps.store.listIncludedAccounts(key);
  const missingScopes = new Set(adapter.detectMissingPermissions({ scopes: credential.scopes }));

  // After the first round of reads, every included account started once, a sync that cannot read
  // every account keeps the after-sync pass's budget (#760): it starts no account that, taking as
  // long as the gate below allows, would end with less than AFTER_SYNC_BUDGET_MS left, so the pass
  // runs on a connection too large for one sync too. During the first round the next tick goes on
  // at once, so the pass waits for the round to end; a sync that reads every account needs no
  // reserve, as it ends its accounts with the time it has.
  const keepsPassBudget = input.deadline !== undefined && accounts.every((account) => account.last_sync_started_at !== null);
  // The longest one account of this sync has taken so far, from its start to its stored result or
  // its recorded failure.
  let longestAccountMs = 0;
  // What became of the accounts this sync started (#761): read, failed (recorded on the account),
  // or refused by the adapter as not covered by the credential (marked, and skipped from then on).
  let read = 0;
  let failed = 0;
  let notCovered = 0;
  // The first account failure, which the connection fails with when no account was read.
  let firstFailure: { error: unknown } | null = null;
  // Accounts in a row the provider did not answer: an error status or no answer in time (#761).
  let unanswered = 0;
  for (const [index, account] of accounts.entries()) {
    if (input.deadline !== undefined) {
      // An account starts only while it can end by the deadline taking as long as the longest one
      // so far, and no less than one request's timeout (#760): one connection's accounts take
      // similar time, so the account in flight when the deadline comes seldom runs far past it.
      // What is stored stays, and the accounts left are next in line for the next sync.
      const leftMs = input.deadline.getTime() - deps.now().getTime();
      const accountMs = Math.max(longestAccountMs, ctx.timeoutMs);
      if (leftMs <= accountMs) break;
      // Partial anyway: the accounts after this one, each as long as the longest so far, would not
      // all start in time, or more accounts are included than one sync lists.
      const partial = accounts.length >= SYNC_ACCOUNT_LIMIT || leftMs <= (accounts.length - index - 1) * longestAccountMs + accountMs;
      if (keepsPassBudget && partial && leftMs <= accountMs + AFTER_SYNC_BUDGET_MS) break;
    }
    const accountStartedAt = deps.now();
    // Before the provider is asked anything, so an account whose read fails or is cut off goes to
    // the back of the next sync's order, behind the accounts it would otherwise hold up (#760).
    await deps.store.updateAccount(connection.workspace_id, account.id, { last_sync_started_at: accountStartedAt.toISOString() });
    try {
      await readAccount({ adapter, connection, key, account, credential, ctx, missingScopes, deps });
      read += 1;
    } catch (error) {
      // A revoked credential and a missing permission need the user to reconnect, and a rate limit
      // applies to the token: every other account would get the same answer, so the sync stops and
      // the connection fails (#761).
      if (error instanceof AuthRevokedError || error instanceof PermissionMissingError || error instanceof RateLimitedError) throw error;
      // Anything else is this account's: recorded on it, and the next account is read (#761).
      if ((await recordAccountFailure({ error, account, connection, key, job: input.job, adapter, deps })) === "not_covered") {
        notCovered += 1;
        unanswered = 0;
      } else {
        failed += 1;
        firstFailure ??= { error };
        unanswered = error instanceof ProviderUnavailableError || error instanceof AdapterTimeoutError ? unanswered + 1 : 0;
        // Accounts in a row the provider did not answer, with none read, are its outage, which every
        // other account would meet too: the sync stops as one that read nothing does, rather than
        // spend a request's timeout on each account until the deadline. The retry reads the
        // accounts this sync did not start first, and once one is read, a failure is the account's
        // own again.
        if (read === 0 && unanswered === OUTAGE_ACCOUNTS) throw firstFailure.error;
      }
    }
    longestAccountMs = Math.max(longestAccountMs, deps.now().getTime() - accountStartedAt.getTime());
  }
  // Every account this sync started and could ask about failed (#761): the provider gave it nothing,
  // so the connection fails with the first account's error, retried and counted toward its failure
  // episode as a failed sync always was.
  if (read === 0 && firstFailure !== null) throw firstFailure.error;

  // Recovery: a success ends any failure episode, so the next failure starts a new one.
  const now = deps.now();
  const recovery: ConnectionPatch = {
    status: "active",
    consecutive_failures: 0,
    last_error_code: null,
    last_error_reference: null,
    missing_scopes: [...missingScopes],
  };
  const nextPoll = addMs(now, connection.poll_interval_seconds * 1000).toISOString();
  // Every listed account read, or found not covered and left out of every later read (#761).
  if (failed === 0 && read + notCovered === accounts.length && accounts.length < SYNC_ACCOUNT_LIMIT) {
    return { ...recovery, last_synced_at: now.toISOString(), next_sync_at: nextPoll };
  }
  if (read < accounts.length) {
    deps.log.warn("sync.partial", {
      jobId: input.job.id,
      connectionId: key.connectionId,
      provider: adapter.id,
      synced: read,
      failed,
      notCovered,
      unreached: accounts.length - read - failed - notCovered,
      longestAccountMs,
    });
  }
  // Stopped at the deadline before its first account (#760): nothing was read or marked.
  if (read === 0 && notCovered === 0) return null;
  // Not every included account read: stopped at the deadline, more included than one sync lists
  // (#760), or an account whose read failed (#761). The dashboard reads the connection's
  // last_synced_at as the time since which every account has been read, so it takes the oldest
  // account's, and stays as it was while one has never been read. While the first round of reads
  // has accounts it never started, the next tick goes on with them; after it, each sync reads on
  // from where the last stopped, one poll interval apart.
  const round = await deps.store.accountRound(key);
  return {
    ...recovery,
    ...(round.readSince === null ? {} : { last_synced_at: round.readSince }),
    next_sync_at: round.unstarted ? now.toISOString() : nextPoll,
  };
}

/**
 * Reads one account from the provider and stores what it returned: its snapshots, its events, its
 * cursor, and, on its first completed read, its first sync summary. The update that marks it read
 * also clears a failure its last read recorded (#761, ingestSyncResult). Throws whatever the
 * adapter or the store throws, for the caller to sort out.
 */
async function readAccount(input: {
  adapter: ProviderAdapter;
  connection: SyncConnection;
  key: ConnectionKey;
  account: IncludedAccount;
  credential: OAuthCredential;
  ctx: OAuthContext;
  missingScopes: Set<string>;
  deps: SyncDeps;
}): Promise<void> {
  const { adapter, connection, key, account, ctx, missingScopes, deps } = input;
  // Only an account's first sync may state past days (#706) and reads events from that day on
  // (#724); a later one, a reconnect included (it keeps first_synced_at), only reads on, from its
  // cursor. The clock is read before the adapter's, so every past day it states falls before the
  // day it reads.
  const backfill = account.first_synced_at === null ? backfillFrom(deps.now()) : undefined;
  const result = await adapter.sync(
    {
      credential: input.credential,
      externalAccountId: account.external_id,
      ...(account.sync_cursor === null ? {} : { cursor: account.sync_cursor }),
      ...(backfill === undefined ? {} : { backfillFrom: backfill }),
    },
    ctx,
  );

  const metrics = validateAdapterMetrics(adapter.id, result.metrics, { backfillFrom: backfill });
  const events = validateAdapterEvents(adapter.eventTypes, result.events);
  const coverage = result.eventsCoveredFrom === undefined ? undefined : eventsCoveredFromProblem(result.eventsCoveredFrom, deps.now());
  if (!metrics.ok || !events.ok || coverage !== undefined) {
    throw new InvalidResponseError(`${adapter.id} adapter returned an invalid batch`, {
      cause: {
        metricIssues: metrics.ok ? [] : metrics.issues,
        eventIssues: events.ok ? [] : events.issues,
        ...(coverage === undefined ? {} : { coverageIssue: coverage }),
      },
    });
  }
  const foreign =
    metrics.items.some((metric) => metric.externalAccountId !== account.external_id) ||
    events.items.some((event) => event.externalAccountId !== account.external_id);
  if (foreign) {
    throw new InvalidResponseError(`${adapter.id} adapter returned data for another account`);
  }

  for (const partial of result.partialErrors ?? []) {
    for (const scope of partial.missingScopes) missingScopes.add(scope);
    if (partial.missingScopes.length === 0) {
      deps.log.warn("sync.partial_error_without_scope", { connectionId: key.connectionId, provider: adapter.id });
    }
  }

  // An account that has never completed a sync gets a summary of what this sync found (#677).
  // ingestSyncResult then sets first_synced_at, whether or not there was anything to report, so
  // no later sync writes one. The cursor is no signal for this: adapters leave it null until they
  // see something (Vercel and Railway until a deployment).
  const syncedAt = deps.now();
  const summary =
    account.first_synced_at === null
      ? buildFirstSyncSummary({
          connection,
          account,
          providerName: providerName(adapter.id),
          eventTypes: adapter.eventTypes,
          events: events.items,
          metrics: metrics.items,
          projectedSpend: declaredProjectedSpend,
          now: syncedAt,
        })
      : null;

  await ingestSyncResult({
    store: deps.store,
    provider: adapter.id,
    connection,
    account,
    metrics: metrics.items,
    events: events.items,
    extraEvents: summary === null ? [] : [summary],
    cursor: result.cursor,
    syncedAt,
    eventsCoveredFrom: result.eventsCoveredFrom,
  });
  // The day the account's events count from, once its event read has reached it (#724).
  if (account.events_covered_from === null && result.eventsCoveredFrom !== undefined) {
    deps.log.info("sync.events_covered", {
      connectionId: key.connectionId,
      accountId: account.id,
      provider: adapter.id,
      coveredFrom: result.eventsCoveredFrom,
    });
  }
}

/** The code a failure is recorded under: the adapter's, the sync's own, or `internal_error`. */
function errorCodeOf(error: unknown): string {
  return error instanceof AdapterError || error instanceof SyncSetupError || error instanceof SyncOverrunError ? error.code : "internal_error";
}

/**
 * Records that one account's read failed (#761): logged with a reference, which the connection page
 * shows beside the account until a read of it completes. An account the adapter says the credential
 * does not cover is also marked not covered, so later syncs skip it until a reconnect lists it again.
 */
async function recordAccountFailure(input: {
  error: unknown;
  account: IncludedAccount;
  connection: SyncConnection;
  key: ConnectionKey;
  job: ClaimedJob;
  adapter: ProviderAdapter;
  deps: SyncDeps;
}): Promise<"failed" | "not_covered"> {
  const { error, account, deps } = input;
  const errorCode = errorCodeOf(error);
  const errorReference = deps.logError("sync.account_failed", error, {
    jobId: input.job.id,
    connectionId: input.key.connectionId,
    accountId: account.id,
    provider: input.adapter.id,
    errorCode,
  });
  const notCovered = error instanceof AccountNotCoveredError;
  await deps.store.updateAccount(input.connection.workspace_id, account.id, {
    last_error_code: errorCode,
    last_error_reference: errorReference,
    ...(notCovered ? { not_covered_since: deps.now().toISOString() } : {}),
  });
  return notCovered ? "not_covered" : "failed";
}

/**
 * Who writes a connection's failure or recovery: its own sync, or an uninstall delivery (#28)
 * through markConnectionRevoked.
 */
type ConnectionWriter = "sync" | "uninstall";

/**
 * A sync's own write applies only while the connection is still one a sync may change (#487): an
 * uninstall that took it out of service while the sync ran is the newer truth, and the later write
 * would otherwise undo it. The uninstall's own write always applies. Returns whether it applied,
 * logging `sync.superseded` when it did not.
 */
async function writeConnection(input: {
  source: ConnectionWriter;
  outcome: JobOutcome["status"];
  job: ClaimedJob;
  key: ConnectionKey;
  patch: ConnectionPatch;
  deps: SyncDeps;
}): Promise<boolean> {
  const { source, job, key, patch, deps } = input;
  if (source === "uninstall") {
    await deps.store.updateConnection(key, patch);
    return true;
  }
  const applied = await deps.store.updateConnectionInStatus(key, SYNCABLE_CONNECTION_STATUSES, patch);
  if (!applied) logSuperseded(job, key, input.outcome, deps);
  return applied;
}

function logSuperseded(job: ClaimedJob, key: ConnectionKey, outcome: JobOutcome["status"], deps: SyncDeps): void {
  deps.log.info("sync.superseded", { jobId: job.id, connectionId: key.connectionId, outcome });
}

function syncFailedEvent(input: {
  connection: SyncConnection;
  job: ClaimedJob;
  status: "needs_attention" | "failed";
  errorCode: string;
  errorReference: string;
  occurredAt: Date;
}): EventRow {
  const { connection } = input;
  const name = providerName(connection.provider);
  const account = connection.authorized_account_label ?? connection.display_name;
  const action =
    input.errorCode === "permission_missing"
      ? `Reconnect ${name} in Connections and grant the requested permissions.`
      : input.errorCode === "simulated_credential"
        ? `This is a simulated connection and provider simulation is off, so its made-up data is not mixed with real data. Delete it in Connections, or turn simulation back on (${SIMULATE_PROVIDERS_ENV}=1) and reconnect it.`
        : `Reconnect ${name} in Connections to resume syncing.`;
  const body =
    input.status === "needs_attention"
      ? `StackDash can no longer read ${name} data for ${account}. ${action} Reference ${input.errorReference}.`
      : input.errorCode === SYNC_OVERRUN_CODE
        ? `Syncing ${name} for ${account} did not finish within StackDash's time limit after several attempts, so some of its data is out of date. StackDash keeps retrying every hour. If it keeps failing, exclude the accounts you do not need from this connection in Connections. Reference ${input.errorReference}.`
        : `${name} did not answer after several attempts. StackDash keeps retrying every hour. If it keeps failing, reconnect ${name} in Connections. Reference ${input.errorReference}.`;
  // The episode starts with the job whose failure took the connection out of `active`. Its
  // created_at is stable across a re-run of that job, so a crash between writing this event and
  // updating the connection cannot produce a second event for the same episode.
  const episodeStart = new Date(input.job.created_at).toISOString();
  return {
    workspace_id: connection.workspace_id,
    connection_id: connection.id,
    external_account_id: null,
    provider: null,
    type_id: SYNC_FAILED_TYPE_ID,
    severity: input.status === "needs_attention" ? "critical" : "warning",
    title: `${name} sync failed for ${account}`,
    body,
    url: null,
    occurred_at: input.occurredAt.toISOString(),
    dedupe_key: `sync_failed:${connection.id}:${episodeStart}`,
  };
}

async function handleFailure(input: {
  error: unknown;
  source: ConnectionWriter;
  job: ClaimedJob;
  connection: SyncConnection;
  key: ConnectionKey;
  deps: SyncDeps;
}): Promise<JobOutcome> {
  const { error, source, job, connection, key, deps } = input;
  const errorCode = errorCodeOf(error);
  const errorReference = deps.logError("sync.failed", error, {
    jobId: job.id,
    connectionId: key.connectionId,
    provider: connection.provider,
    errorCode,
    attempt: job.attempts,
  });
  const now = deps.now();
  const consecutiveFailures = connection.consecutive_failures + 1;

  // A connection already in `failed` gets one attempt per scheduled run; retries inside a job are
  // for connections that were healthy until now.
  const lastAttempt = job.attempts >= job.max_attempts || connection.status === "failed";
  const permanent = PERMANENT_CODES[errorCode] === true;

  if (!permanent && !lastAttempt) {
    const delay =
      error instanceof RateLimitedError
        ? rateLimitDelayMs(error.retryAfterMs, job.attempts, deps.random)
        : backoffDelayMs(job.attempts, deps.random);
    const patch: ConnectionPatch = {
      consecutive_failures: consecutiveFailures,
      last_error_code: errorCode,
      last_error_reference: errorReference,
    };
    // Out of service since the sync started (#487): a retry would only skip it, so the job ends,
    // and `sync.superseded` says so with the outcome the job ends with.
    if (!(await writeConnection({ source, outcome: "failed", job, key, patch, deps }))) {
      return { status: "failed", errorCode, errorReference };
    }
    return { status: "retry", runAfter: addMs(now, delay), errorCode, errorReference };
  }

  const status: "needs_attention" | "failed" = permanent ? "needs_attention" : "failed";
  if (connection.status === "active") {
    // A sync reads the status again first (#487): an uninstall applied while it ran has written
    // its own event for the episode, and this sync's status write would not apply. This narrows
    // the race to the time between this read and the insert below; it cannot close it, because
    // the event has to be written before the status (see syncFailedEvent), so an uninstall landing
    // in between still gets this sync's event too, and only the status write is skipped.
    if (source === "sync") {
      const current = await deps.store.getConnection(key);
      if (current === null || !SYNCABLE_STATUSES.has(current.status)) {
        logSuperseded(job, key, "failed", deps);
        return { status: "failed", errorCode, errorReference };
      }
    }
    // Written before the status change, see syncFailedEvent.
    await deps.store.insertEvents([
      syncFailedEvent({
        connection,
        job,
        status,
        errorCode,
        errorReference,
        occurredAt: now,
      }),
    ]);
  }

  const patch: ConnectionPatch = {
    status,
    consecutive_failures: consecutiveFailures,
    last_error_code: errorCode,
    last_error_reference: errorReference,
    // needs_attention waits for the user; failed is retried by the scheduler once the cap elapses.
    next_sync_at: status === "failed" ? addMs(now, BACKOFF_CAP_MS).toISOString() : null,
  };
  if (error instanceof PermissionMissingError && error.missingScopes.length > 0) {
    patch.missing_scopes = [...new Set([...connection.missing_scopes, ...error.missingScopes])];
  }
  await writeConnection({ source, outcome: "failed", job, key, patch, deps });
  return { status: "failed", errorCode, errorReference };
}

/**
 * Settles a sync the tick cut off (#760): its job's lease expired while it ran (claimSyncOverruns),
 * so the connection records `lease_expired` through the same handleFailure path a provider failure
 * takes. An overrun is not permanent, so the connection stays active while the job has attempts
 * left, retried with backoff, and the job's last attempt, or any attempt of a connection already
 * failed, leaves it `failed` with one stackdash.sync_failed event and the hourly retry. A
 * connection gone or already waiting for the user is left alone, as `runSyncJob` leaves it.
 */
export async function settleSyncOverrun(input: { job: ClaimedJob; key: ConnectionKey; deps: SyncDeps }): Promise<JobOutcome> {
  const { job, key, deps } = input;
  const connection = await deps.store.getConnection(key);
  if (connection === null || !SYNCABLE_STATUSES.has(connection.status)) {
    deps.log.info("sync.skipped", { jobId: job.id, connectionId: key.connectionId, status: connection?.status ?? "missing" });
    return { status: "succeeded" };
  }
  return handleFailure({ error: new SyncOverrunError(), source: "sync", job, connection, key, deps });
}

/**
 * Takes a connection out of service the way a sync that hit AuthRevokedError does: the same
 * sync_failed event, `needs_attention` status, and patch, through the same code path. A provider's
 * uninstall delivery (#28) calls it so the connection asks for a reconnect at once instead of on
 * its next sync. A connection that is gone or already waiting for the user is left alone, as
 * `runSyncJob` leaves it.
 */
export async function markConnectionRevoked(input: {
  job: ClaimedJob;
  key: ConnectionKey;
  reason: string;
  deps: SyncDeps;
}): Promise<"marked" | "skipped"> {
  const { job, key, deps } = input;
  const connection = await deps.store.getConnection(key);
  if (connection === null || !SYNCABLE_STATUSES.has(connection.status)) return "skipped";
  await handleFailure({ error: new AuthRevokedError(input.reason), source: "uninstall", job, connection, key, deps });
  return "marked";
}
