import { describe, expect, it, vi } from "vitest";

import { simulatedAdapters } from "@/lib/adapters/simulated";
import { SIMULATED_SCOPE, simulatedCredentialMetadata } from "@/lib/adapters/simulated/marker";
import { SLOT_MS, slotOf } from "@/lib/adapters/simulated/simulation";
import { Secret, type OAuthClient, type OAuthCredential } from "@/lib/adapters/types";
import { ANOMALY_TYPE_ID } from "@/lib/alerts/anomaly";
import { recentAnomaliesFrom } from "@/lib/data/anomalies";
import { demoAccountSeed, historySteps, SAMPLE_DATA_HISTORY_DAYS } from "@/lib/demo/history";
import { sampleDataSeed } from "@/lib/demo/workspace";
import type { Logger } from "@/lib/log/logger";
import { memoryNotificationDeps } from "@/lib/notifications/memory-store";
import { londonDate } from "@/lib/timeline/days";

import { DAILY_SUMMARY_TYPE_ID } from "./daily-summary";
import { MemoryJobStore } from "./memory-store";
import { runTick } from "./runner";
import { runSampleDataJob } from "./sample-data";
import type { ClaimedJob } from "./store";
import type { SyncDeps } from "./sync-connection";

const WORKSPACE_ID = "67667667-6766-4766-8766-676676676676";
// When the user asked for sample data. Mid afternoon, so whole days back never cross a London midnight.
const REQUESTED_AT = new Date("2026-11-26T14:23:17.000Z");
// When a tick runs the job: a minute later.
const TICK_AT = new Date(REQUESTED_AT.getTime() + 60_000);
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const client: OAuthClient = { clientId: "simulated", clientSecret: new Secret("simulated"), extra: {} };

type Harness = Readonly<{ store: MemoryJobStore; deps: SyncDeps; connectionIds: string[] }>;

/** The workspace right after "Explore with sample data": simulated connections with their accounts, and nothing synced. */
async function harness(): Promise<Harness> {
  const store = new MemoryJobStore(() => TICK_AT);
  const connectionIds: string[] = [];
  for (const adapter of Object.values(simulatedAdapters)) {
    const { id: provider } = adapter;
    const connection = store.addConnection({
      workspace_id: WORKSPACE_ID,
      provider,
      granted_scopes: [SIMULATED_SCOPE],
      poll_interval_seconds: adapter.pollIntervalSeconds,
    });
    const credential: OAuthCredential = {
      accessToken: new Secret("simulated-at-test"),
      scopes: [SIMULATED_SCOPE],
      tokenType: "bearer",
      metadata: simulatedCredentialMetadata(demoAccountSeed(sampleDataSeed(WORKSPACE_ID, REQUESTED_AT), provider)),
    };
    store.credentials.set(connection.id, credential);
    const ctx = { client, fetch: vi.fn(), now: () => TICK_AT, timeoutMs: 1000, logger: silent };
    for (const account of await adapter.listAccounts(credential, ctx)) {
      store.addAccount({ workspace_id: WORKSPACE_ID, connection_id: connection.id, external_id: account.externalId, display_name: account.displayName });
    }
    connectionIds.push(connection.id);
  }
  const deps: SyncDeps = {
    store,
    getAdapter: (id) => {
      if (id === "fake") throw new Error("sample data never uses the fake provider");
      return simulatedAdapters[id];
    },
    loadOAuthClient: () => client,
    createOAuthContext: (oauthClient) => ({
      client: oauthClient,
      fetch: () => Promise.reject(new Error("no network in tests")),
      now: () => TICK_AT,
      timeoutMs: 1000,
      logger: silent,
    }),
    now: () => TICK_AT,
    random: () => 0.5,
    logError: () => "REF-TEST0000",
    log: silent,
    evaluateAlerts: async () => {},
    evaluateAchievements: async () => 0,
    addMissingSourceWebhooks: async () => 0,
    notifications: () => memoryNotificationDeps(),
  };
  return { store, deps, connectionIds };
}

/** The workspace's queued build as `claim_sync_jobs` would hand it over on `attempt`. */
async function claimedBuild(store: MemoryJobStore, attempt = 1): Promise<ClaimedJob> {
  expect(await store.enqueueSampleDataBuild(WORKSPACE_ID, REQUESTED_AT)).toBe(true);
  const job = store.jobs.find((row) => row.kind === "sample_data");
  if (job === undefined) throw new Error("expected a queued sample_data job");
  return { ...job, attempts: attempt };
}

/** The London days, oldest first, that hold at least one provider event (not a summary or anomaly). */
function providerEventDays(store: MemoryJobStore): Set<string> {
  return new Set(
    store.events.filter((event) => !event.type_id.startsWith("stackdash.")).map((event) => londonDate(new Date(event.occurred_at))),
  );
}

/** The SAMPLE_DATA_HISTORY_DAYS London days before the request, oldest first. */
const HISTORY_DAYS = historySteps(REQUESTED_AT, SAMPLE_DATA_HISTORY_DAYS).flatMap((step) => (step.summaryDate === null ? [] : [step.summaryDate]));

describe("runSampleDataJob", () => {
  it("replays three weeks up to the request through the real sync and summary jobs, then deletes the request", async () => {
    const { store, deps } = await harness();
    store.undispatchedAlertWorkspaces.push(WORKSPACE_ID);
    const job = await claimedBuild(store);

    expect(await runSampleDataJob(job, deps)).toEqual({ status: "succeeded" });

    expect(HISTORY_DAYS).toHaveLength(SAMPLE_DATA_HISTORY_DAYS);
    const eventDays = providerEventDays(store);
    for (const day of HISTORY_DAYS) expect(eventDays.has(day), day).toBe(true);
    const summaries = store.events.filter((event) => event.type_id === DAILY_SUMMARY_TYPE_ID).map((event) => event.title);
    expect(summaries.toSorted()).toEqual(HISTORY_DAYS.map((day) => `Daily summary for ${day}`));
    const snapshotDays = new Set(store.snapshots.map((row) => row.snapshot_date));
    for (const day of HISTORY_DAYS) expect(snapshotDays.has(day), day).toBe(true);
    // What the dashboard shows from it: an unusual day in its recent window (`sampleDataSeed` puts
    // the Vercel launch there), and spend projected to the end of the month from the days so far.
    const unusualDays = store.events.filter((event) => event.type_id === ANOMALY_TYPE_ID).map((event) => event.dedupe_key.split(":")[1] ?? "");
    expect(unusualDays.filter((day) => day >= recentAnomaliesFrom(REQUESTED_AT))).not.toEqual([]);
    const lastSummary = store.events.find((event) => event.title === `Daily summary for ${HISTORY_DAYS.at(-1) ?? ""}`);
    expect(lastSummary?.body).toMatch(/Spending on track for/);
    // The replay ends at the request, where the first live sync continues from.
    const atRequest = new Date((slotOf(REQUESTED_AT) - 1) * SLOT_MS).toISOString();
    for (const account of store.accounts) expect(account.sync_cursor).toBe(atRequest);
    for (const connection of store.connections) expect(connection.last_synced_at).toBe(REQUESTED_AT.toISOString());
    // Replayed alerts count as sent, so no tick emails three weeks of them.
    expect(store.undispatchedAlertWorkspaces).toEqual([]);
    expect(await store.loadSampleDataRequest(WORKSPACE_ID)).toBeNull();
  });

  it("succeeds with nothing to do once the request is gone (boundary: already built, or the workspace deleted)", async () => {
    const { store, deps } = await harness();
    const job = await claimedBuild(store);
    await store.finishSampleDataBuild(WORKSPACE_ID);

    expect(await runSampleDataJob(job, deps)).toEqual({ status: "succeeded" });
    expect(store.snapshots).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("still puts events on every day when a live sync moved the cursors to the present before the build (boundary: sync claimed before the enqueue)", async () => {
    const { store, deps } = await harness();
    const present = new Date((slotOf(TICK_AT) - 1) * SLOT_MS).toISOString();
    for (const account of store.accounts) account.sync_cursor = present;
    const job = await claimedBuild(store);

    expect(await runSampleDataJob(job, deps)).toEqual({ status: "succeeded" });
    const eventDays = providerEventDays(store);
    for (const day of HISTORY_DAYS) expect(eventDays.has(day), day).toBe(true);
  });

  it("waits for a sync of the workspace that is still running, writing nothing, then fails rather than wait on its last attempt (boundary: concurrent sync)", async () => {
    const { store, deps, connectionIds } = await harness();
    const [first] = connectionIds;
    if (first === undefined) throw new Error("expected a connection");
    store.jobs.push(
      store.newJob({
        workspace_id: WORKSPACE_ID,
        connection_id: first,
        kind: "sync",
        status: "running",
        attempts: 1,
        locked_until: new Date(TICK_AT.getTime() + 60_000).toISOString(),
      }),
    );
    const job = await claimedBuild(store);

    expect(await runSampleDataJob(job, deps)).toEqual({
      status: "retry",
      runAfter: expect.any(Date),
      errorCode: "sync_running",
      errorReference: null,
    });
    expect(store.snapshots).toEqual([]);
    expect(await store.loadSampleDataRequest(WORKSPACE_ID)).toEqual(REQUESTED_AT);

    // A job left queued with no attempts would hold the workspace's jobs forever.
    expect(await runSampleDataJob({ ...job, attempts: job.max_attempts }, deps)).toEqual({
      status: "failed",
      errorCode: "sync_running",
      errorReference: null,
    });
  });

  it("leaves no replayed alert to email when the replay fails part way (boundary: a failed last attempt lifts the hold)", async () => {
    const { store, deps } = await harness();
    let syncs = 0;
    const failing: SyncDeps = {
      ...deps,
      // Every sync records an alert, as a threshold the replayed spend crosses would.
      evaluateAlerts: async (workspaceId) => {
        store.undispatchedAlertWorkspaces.push(workspaceId);
      },
      // The providers answer the first day's syncs, then stop.
      getAdapter: (id) => {
        syncs += 1;
        if (syncs > store.connections.length) throw new Error("provider down");
        return deps.getAdapter(id);
      },
    };
    const queued = await claimedBuild(store);
    const job = { ...queued, attempts: queued.max_attempts };

    await expect(runSampleDataJob(job, failing)).rejects.toThrow();
    expect(syncs).toBeGreaterThan(store.connections.length);
    expect(store.undispatchedAlertWorkspaces).toEqual([]);
    // Not built: the request stays for the next attempt.
    expect(await store.loadSampleDataRequest(WORKSPACE_ID)).toEqual(REQUESTED_AT);
  });

  it("builds nothing for connections deleted before it ran, and never syncs a real connection (boundary: no simulated connection)", async () => {
    const { store, deps } = await harness();
    for (const connection of store.connections) connection.status = "revoked";
    const real = store.addConnection({ workspace_id: WORKSPACE_ID, provider: "vercel", granted_scopes: ["read"] });
    const job = await claimedBuild(store);

    expect(await runSampleDataJob(job, deps)).toEqual({ status: "succeeded" });
    expect(store.snapshots).toEqual([]);
    expect(store.connections.find((row) => row.id === real.id)?.last_synced_at).toBeNull();
    expect(await store.loadSampleDataRequest(WORKSPACE_ID)).toBeNull();
  });
});

describe("a tick with a sample data build queued", () => {
  it("runs the build and holds the workspace's initial syncs until it is done, then runs them from the build's cursors", async () => {
    const { store, deps, connectionIds } = await harness();
    // As connecting leaves them: each connection's initial sync queued before the build.
    for (const connectionId of connectionIds) expect(await store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId })).toBe(true);
    expect(await store.enqueueSampleDataBuild(WORKSPACE_ID, REQUESTED_AT)).toBe(true);
    // A second request before any tick queues no second build: the open one ends at the later instant.
    expect(await store.enqueueSampleDataBuild(WORKSPACE_ID, TICK_AT)).toBe(true);
    expect(store.jobs.filter((job) => job.kind === "sample_data")).toHaveLength(1);
    expect(await store.loadSampleDataRequest(WORKSPACE_ID)).toEqual(TICK_AT);

    // The scheduler's own instance-wide jobs (retention) may share the tick; they are never held. The
    // claim takes every connection's sync at once, so none is left behind by the claim limit.
    await runTick(deps, { claimLimit: 50 });
    expect(store.jobs.filter((job) => job.kind === "sync").map((job) => job.status)).toEqual(connectionIds.map(() => "queued"));
    expect(store.jobs.filter((job) => job.kind === "sample_data").map((job) => job.status)).toEqual(["succeeded"]);
    const replayedDays = providerEventDays(store);
    for (const day of HISTORY_DAYS) expect(replayedDays.has(day), day).toBe(true);

    await runTick(deps, { claimLimit: 50 });
    expect(store.jobs.filter((job) => job.kind === "sync").map((job) => job.status)).toEqual(connectionIds.map(() => "succeeded"));
    const live = new Date((slotOf(TICK_AT) - 1) * SLOT_MS).toISOString();
    for (const account of store.accounts) expect(account.sync_cursor).toBe(live);
  });
});
