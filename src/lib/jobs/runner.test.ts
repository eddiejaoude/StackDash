import { describe, expect, it } from "vitest";

import type { ActivityEvent } from "@/lib/adapters/events";
import { fakeAdapter } from "@/lib/adapters/fake";
import { Secret, type WebhookOutcome } from "@/lib/adapters/types";
import type { LogFields, Logger } from "@/lib/log/logger";
import { memoryNotificationDeps } from "@/lib/notifications/memory-store";

import type { TickRecorder } from "./heartbeat";
import { MemoryJobStore } from "./memory-store";
import {
  CRON_SECRET_MIN_LENGTH,
  isAuthorizedCronRequest,
  runRecordedTick,
  runTick,
  TICK_CLAIM_LIMIT,
  WEBHOOK_TICK_BUDGET_MS,
  WEBHOOK_TICK_CLAIM_LIMIT,
} from "./runner";
import { retentionDedupeKey } from "./schedule";
import type { ConnectionKey } from "./store";
import type { SyncDeps } from "./sync-connection";

const SECRET = "a".repeat(64);
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

describe("isAuthorizedCronRequest (tick auth)", () => {
  it("accepts the correct bearer secret", () => {
    expect(isAuthorizedCronRequest(`Bearer ${SECRET}`, SECRET)).toBe(true);
  });

  it("rejects a missing Authorization header", () => {
    expect(isAuthorizedCronRequest(null, SECRET)).toBe(false);
  });

  it("rejects a value of the wrong length without comparing", () => {
    expect(isAuthorizedCronRequest(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(isAuthorizedCronRequest("Bearer", SECRET)).toBe(false);
  });

  it("rejects a wrong value of the same length", () => {
    expect(isAuthorizedCronRequest(`Bearer ${"b".repeat(64)}`, SECRET)).toBe(false);
    expect(isAuthorizedCronRequest(`bearer ${SECRET}`, SECRET)).toBe(false);
  });

  it("rejects everything when CRON_SECRET is unset, empty, or shorter than 32 characters", () => {
    const short = "s".repeat(CRON_SECRET_MIN_LENGTH - 1);
    expect(isAuthorizedCronRequest("Bearer ", undefined)).toBe(false);
    expect(isAuthorizedCronRequest("Bearer ", "")).toBe(false);
    expect(isAuthorizedCronRequest(`Bearer ${short}`, short)).toBe(false);
    const exact = "s".repeat(CRON_SECRET_MIN_LENGTH);
    expect(isAuthorizedCronRequest(`Bearer ${exact}`, exact)).toBe(true);
  });
});

function deps(store: MemoryJobStore, now: () => Date): SyncDeps {
  return {
    store,
    getAdapter: () => fakeAdapter,
    loadOAuthClient: () => ({ clientId: "id", clientSecret: new Secret("secret"), extra: {} }),
    createOAuthContext: (client) => ({ client, fetch: () => Promise.reject(new Error("offline")), now, timeoutMs: 1000, logger: silent }),
    now,
    random: () => 0.5,
    logError: () => "REF-TEST0000",
    log: silent,
    evaluateAlerts: async () => ({ triggered: 0 }),
    evaluateAchievements: async () => 0,
    addMissingSourceWebhooks: async () => 0,
    notifications: () => memoryNotificationDeps(),
  };
}

/** Schedules no summaries, digests, or retention, so a tick claims only the jobs a test queues. */
class QueuedOnlyStore extends MemoryJobStore {
  override async enqueueDailySummaries(): Promise<number> {
    return 0;
  }

  override async enqueueDigests(): Promise<number> {
    return 0;
  }

  override async enqueueRetention(): Promise<boolean> {
    return false;
  }
}

/** Records a delivery for an account no workspace includes, as the route does: one queued webhook job. */
async function deliver(store: MemoryJobStore, deliveryId: string): Promise<void> {
  const outcome: WebhookOutcome = { kind: "events", externalAccountId: "fake-acct-9", events: [] };
  expect(await store.recordWebhookDelivery({ provider: "fake", deliveryId, endpointId: null, outcome, simulated: false })).toBe(true);
}

/** A connection including fake-acct-1, not due to sync for an hour, so only webhook jobs evaluate it. */
function connectAccount(store: MemoryJobStore, workspaceId: string, now: Date): string {
  const connection = store.addConnection({
    workspace_id: workspaceId,
    provider: "fake",
    next_sync_at: new Date(now.getTime() + 3_600_000).toISOString(),
  });
  store.addAccount({ workspace_id: workspaceId, connection_id: connection.id, external_id: "fake-acct-1" });
  return connection.id;
}

/** Records a delivery of one new deployment for fake-acct-1, distinct per `day`. */
async function deliverDeployment(store: MemoryJobStore, day: number): Promise<void> {
  const event: ActivityEvent = {
    typeId: "fake.deploy.succeeded",
    occurredAt: new Date(Date.UTC(2026, 9, day, 12)),
    severity: "success",
    title: "Deployment succeeded",
    externalAccountId: "fake-acct-1",
    dedupeKey: `fake.deploy.succeeded:fake-acct-1:2026-10-${String(day).padStart(2, "0")}`,
  };
  const outcome: WebhookOutcome = { kind: "events", externalAccountId: "fake-acct-1", events: [event] };
  expect(await store.recordWebhookDelivery({ provider: "fake", deliveryId: `delivery-${day}`, endpointId: null, outcome, simulated: false })).toBe(true);
}

describe("runTick", () => {
  it("queues the retention job once per UTC day", async () => {
    let clock = new Date("2026-10-31T23:59:00.000Z");
    const store = new MemoryJobStore(() => clock);
    const tickDeps = deps(store, () => clock);

    expect((await runTick(tickDeps)).retentionQueued).toBe(true);
    expect((await runTick(tickDeps)).retentionQueued).toBe(false);
    clock = new Date("2026-11-01T00:00:00.000Z");
    expect((await runTick(tickDeps)).retentionQueued).toBe(true);
    expect(store.jobs.map((job) => job.dedupe_key)).toEqual([
      retentionDedupeKey(new Date("2026-10-31T00:00:00.000Z")),
      "retention:2026-11-01",
    ]);
    expect(store.jobs.every((job) => job.status === "succeeded")).toBe(true);
  });

  it("claims at most the limit and releases jobs it has no time to start, without spending an attempt", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    // Each job takes 30 s of clock time, so the 50 s budget starts two and releases the rest.
    class SlowStore extends QueuedOnlyStore {
      override async getConnection(key: ConnectionKey) {
        clock = new Date(clock.getTime() + 30_000);
        return super.getConnection(key);
      }
    }
    const store = new SlowStore(() => clock);
    for (let i = 0; i < 12; i += 1) {
      store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    }
    const connectionIds = store.connections.map((connection) => connection.id);
    for (const id of connectionIds) await store.enqueueSync({ workspaceId: "w", connectionId: id });
    const tickDeps = deps(store, () => clock);

    const result = await runTick(tickDeps, { concurrency: 1 });
    expect(result.claimed).toBe(TICK_CLAIM_LIMIT);
    expect(result.succeeded).toBe(2);
    expect(result.released).toBe(8);
    const queued = store.jobs.filter((job) => job.status === "queued");
    expect(queued).toHaveLength(10);
    expect(queued.every((job) => job.attempts === 0)).toBe(true);
  });

  it("starts every webhook job before any other kind, even when the other job was queued first", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    const started: string[] = [];
    class OrderStore extends QueuedOnlyStore {
      override async getConnection(key: ConnectionKey) {
        started.push("sync");
        return super.getConnection(key);
      }

      override async loadWebhookDelivery(deliveryRowId: string) {
        started.push("webhook");
        return super.loadWebhookDelivery(deliveryRowId);
      }
    }
    const store = new OrderStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });
    clock = new Date(clock.getTime() + 60_000);
    await deliver(store, "delivery-1");

    const result = await runTick(deps(store, () => clock), { concurrency: 1 });

    expect(started).toEqual(["webhook", "sync"]);
    expect(result).toMatchObject({ claimed: 2, succeeded: 2 });
  });

  it("still runs other jobs when more webhook jobs are due than their allowance (boundary: allowance + 1)", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    for (let i = 0; i <= WEBHOOK_TICK_CLAIM_LIMIT; i += 1) await deliver(store, `delivery-${i}`);
    // Queued after every delivery, so an order by run_after alone would also put it last.
    clock = new Date(clock.getTime() + 60_000);
    await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });

    const result = await runTick(deps(store, () => clock));

    expect(result).toMatchObject({ claimed: WEBHOOK_TICK_CLAIM_LIMIT + 1, succeeded: WEBHOOK_TICK_CLAIM_LIMIT + 1 });
    expect(store.jobs.find((job) => job.kind === "sync")?.status).toBe("succeeded");
    expect(store.jobs.filter((job) => job.kind === "webhook" && job.status === "queued")).toHaveLength(1);
  });

  it("releases webhook jobs once their share of the budget is spent and still runs the other kinds (boundary: webhook jobs slower than their share)", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    // Each webhook job takes longer than the whole webhook share.
    class SlowWebhookStore extends QueuedOnlyStore {
      override async loadWebhookDelivery(deliveryRowId: string) {
        clock = new Date(clock.getTime() + WEBHOOK_TICK_BUDGET_MS + 1);
        return super.loadWebhookDelivery(deliveryRowId);
      }
    }
    const store = new SlowWebhookStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    for (let i = 0; i < 5; i += 1) await deliver(store, `delivery-${i}`);
    await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });

    // One worker, so each job starts after the one before it has spent the share; three would each
    // start one before the first finished.
    const result = await runTick(deps(store, () => clock), { concurrency: 1 });

    expect(result).toMatchObject({ claimed: 6, succeeded: 2, released: 4 });
    expect(store.jobs.find((job) => job.kind === "sync")?.status).toBe("succeeded");
    const released = store.jobs.filter((job) => job.kind === "webhook" && job.status === "queued");
    expect(released).toHaveLength(4);
    expect(released.every((job) => job.attempts === 0)).toBe(true);
  });

  it("releases every other unstarted webhook job when one release fails, and logs it (boundary: one release fails)", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    // The first webhook job passes the share, so the other four are released; the second release fails.
    const releaseCalls: string[] = [];
    class FailingReleaseStore extends QueuedOnlyStore {
      override async loadWebhookDelivery(deliveryRowId: string) {
        clock = new Date(clock.getTime() + WEBHOOK_TICK_BUDGET_MS);
        return super.loadWebhookDelivery(deliveryRowId);
      }

      override async releaseJob(jobId: string) {
        releaseCalls.push(jobId);
        if (releaseCalls.length === 2) throw new Error("database unavailable");
        return super.releaseJob(jobId);
      }
    }
    const store = new FailingReleaseStore(() => clock);
    connectAccount(store, "w", clock);
    for (let day = 1; day <= 5; day += 1) await deliverDeployment(store, day);
    const errors: Array<{ event: string; fields: LogFields | undefined }> = [];
    const infos: Array<{ event: string; fields: LogFields | undefined }> = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      log: { ...silent, info: (event, fields) => infos.push({ event, fields }) },
      logError: (event, _error, fields) => {
        errors.push({ event, fields });
        return "REF-TEST0000";
      },
    };

    // One worker, so the four other jobs are still unstarted when the first has spent the share.
    const result = await runTick(tickDeps, { concurrency: 1 });

    expect(result).toMatchObject({ claimed: 5, succeeded: 1, retried: 0, failed: 1, released: 3 });
    expect(result.succeeded + result.retried + result.failed + result.released).toBe(result.claimed);
    expect(releaseCalls).toHaveLength(4);
    const failedJobId = releaseCalls[1];
    const webhookJobs = store.jobs.filter((job) => job.kind === "webhook");
    const released = webhookJobs.filter((job) => job.status === "queued");
    expect(released.map((job) => job.id).sort()).toEqual(releaseCalls.filter((id) => id !== failedJobId).sort());
    expect(released.every((job) => job.attempts === 0)).toBe(true);
    // Left to its lease, which expires and lets the job be claimed again.
    expect(webhookJobs.find((job) => job.id === failedJobId)?.status).toBe("running");
    expect(errors).toEqual([{ event: "job.release_failed", fields: { jobId: failedJobId, kind: "webhook" } }]);
    // The failed release still counts as done, so the connection the first job delivered to is deferred.
    expect(infos.filter((info) => info.event === "webhook.achievements_deferred")).toEqual([
      { event: "webhook.achievements_deferred", fields: { connections: 1 } },
    ]);
  });

  it("runs every webhook job that starts within their share of the budget", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    // A full claim whose jobs each take just under an even part of the share.
    class SteadyWebhookStore extends QueuedOnlyStore {
      override async loadWebhookDelivery(deliveryRowId: string) {
        clock = new Date(clock.getTime() + WEBHOOK_TICK_BUDGET_MS / WEBHOOK_TICK_CLAIM_LIMIT - 1);
        return super.loadWebhookDelivery(deliveryRowId);
      }
    }
    const store = new SteadyWebhookStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    for (let i = 0; i < WEBHOOK_TICK_CLAIM_LIMIT; i += 1) await deliver(store, `delivery-${i}`);
    await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });

    const result = await runTick(deps(store, () => clock));

    expect(result).toMatchObject({ claimed: WEBHOOK_TICK_CLAIM_LIMIT + 1, succeeded: WEBHOOK_TICK_CLAIM_LIMIT + 1, released: 0 });
  });

  it.each([
    ["evaluates one connection once for every delivery to it", 1],
    ["evaluates each connection once (boundary: two connections)", 2],
  ])("%s in a tick", async (_case, connectionCount) => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connectionIds = Array.from({ length: connectionCount }, (_, i) => connectAccount(store, `w${i}`, clock));
    for (let day = 1; day <= 5; day += 1) await deliverDeployment(store, day);
    const evaluated: ConnectionKey[] = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      evaluateAchievements: async (workspaceId, connectionId) => {
        evaluated.push({ workspaceId, connectionId });
        return 0;
      },
    };

    const result = await runTick(tickDeps);

    expect(result).toMatchObject({ claimed: 5, succeeded: 5 });
    expect(store.events).toHaveLength(5 * connectionCount);
    expect(evaluated.map((key) => key.connectionId).sort()).toEqual([...connectionIds].sort());
  });

  it("leaves achievements to the next sync when the webhook share is spent before they are evaluated (boundary)", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    class SlowWebhookStore extends QueuedOnlyStore {
      override async loadWebhookDelivery(deliveryRowId: string) {
        clock = new Date(clock.getTime() + WEBHOOK_TICK_BUDGET_MS);
        return super.loadWebhookDelivery(deliveryRowId);
      }
    }
    const store = new SlowWebhookStore(() => clock);
    connectAccount(store, "w", clock);
    await deliverDeployment(store, 1);
    let evaluations = 0;
    const infos: Array<{ event: string; fields: LogFields | undefined }> = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      log: { ...silent, info: (event, fields) => infos.push({ event, fields }) },
      evaluateAchievements: async () => {
        evaluations += 1;
        return 0;
      },
    };

    const result = await runTick(tickDeps);

    expect(result).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(store.events).toHaveLength(1);
    expect(evaluations).toBe(0);
    expect(infos).toContainEqual({ event: "webhook.achievements_deferred", fields: { connections: 1 } });
  });

  it("defers achievements once when the share ends with webhook jobs unstarted (boundary: released and deferred in one tick)", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    // The first webhook job passes the share, so the other four are released.
    class SlowWebhookStore extends QueuedOnlyStore {
      override async loadWebhookDelivery(deliveryRowId: string) {
        clock = new Date(clock.getTime() + WEBHOOK_TICK_BUDGET_MS);
        return super.loadWebhookDelivery(deliveryRowId);
      }
    }
    const store = new SlowWebhookStore(() => clock);
    connectAccount(store, "w", clock);
    for (let day = 1; day <= 5; day += 1) await deliverDeployment(store, day);
    let evaluations = 0;
    const infos: Array<{ event: string; fields: LogFields | undefined }> = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      log: { ...silent, info: (event, fields) => infos.push({ event, fields }) },
      evaluateAchievements: async () => {
        evaluations += 1;
        return 0;
      },
    };

    // One worker, so the four other jobs are still unstarted when the first has spent the share.
    const result = await runTick(tickDeps, { concurrency: 1 });

    expect(result).toMatchObject({ claimed: 5, succeeded: 1, released: 4 });
    const released = store.jobs.filter((job) => job.kind === "webhook" && job.status === "queued");
    expect(released).toHaveLength(4);
    expect(released.every((job) => job.attempts === 0)).toBe(true);
    expect(store.events).toHaveLength(1);
    expect(evaluations).toBe(0);
    expect(infos.filter((info) => info.event === "webhook.achievements_deferred")).toEqual([
      { event: "webhook.achievements_deferred", fields: { connections: 1 } },
    ]);
  });

  it("defers only the connections the share does not reach (boundary: one evaluated, one deferred)", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connectionIds = [connectAccount(store, "w0", clock), connectAccount(store, "w1", clock)];
    await deliverDeployment(store, 1);
    const evaluated: string[] = [];
    const infos: Array<{ event: string; fields: LogFields | undefined }> = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      log: { ...silent, info: (event, fields) => infos.push({ event, fields }) },
      // The first evaluation spends the rest of the share.
      evaluateAchievements: async (_workspaceId, connectionId) => {
        evaluated.push(connectionId);
        clock = new Date(clock.getTime() + WEBHOOK_TICK_BUDGET_MS);
        return 0;
      },
    };

    const result = await runTick(tickDeps);

    expect(result).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(store.events).toHaveLength(2);
    expect(evaluated).toHaveLength(1);
    expect(connectionIds).toContain(evaluated[0]);
    expect(infos.filter((info) => info.event === "webhook.achievements_deferred")).toEqual([
      { event: "webhook.achievements_deferred", fields: { connections: 1 } },
    ]);
  });

  it("keeps webhook jobs succeeded when an evaluation fails, and logs it", async () => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connectionId = connectAccount(store, "w", clock);
    await deliverDeployment(store, 1);
    const errors: Array<{ event: string; fields: LogFields | undefined }> = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      logError: (event, _error, fields) => {
        errors.push({ event, fields });
        return "REF-TEST0000";
      },
      evaluateAchievements: () => Promise.reject(new Error("database unavailable")),
    };

    const result = await runTick(tickDeps);

    expect(result).toMatchObject({ claimed: 1, succeeded: 1, failed: 0 });
    expect(store.jobs.find((job) => job.kind === "webhook")?.status).toBe("succeeded");
    expect(errors).toEqual([{ event: "webhook.achievement_evaluation_failed", fields: { workspaceId: "w", connectionId } }]);
  });

  it("settles a sync the previous tick cut off: records lease_expired and retries it (#760)", async () => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake" });
    store.addAccount({ workspace_id: "w", connection_id: connection.id, external_id: "fake-acct-1" });
    // A sync job the last tick started (started_at set) whose lease has since expired, with
    // attempts left: an overrun for this tick to settle.
    store.jobs.push(
      store.newJob({
        workspace_id: "w",
        connection_id: connection.id,
        kind: "sync",
        status: "running",
        attempts: 1,
        started_at: new Date(clock.getTime() - 120_000).toISOString(),
        locked_until: new Date(clock.getTime() - 1000).toISOString(),
      }),
    );

    const result = await runTick(deps(store, () => clock));

    expect(result).toMatchObject({ claimed: 1, retried: 1, succeeded: 0, failed: 0 });
    const settled = store.jobs.find((job) => job.kind === "sync");
    expect(settled?.status).toBe("queued");
    expect(settled?.error_code).toBe("lease_expired");
    // Queued for its retry, so not started: the next claim's tick starts it.
    expect(settled?.started_at).toBeNull();
    expect(store.connections[0]?.last_error_code).toBe("lease_expired");
    expect(store.connections[0]?.status).toBe("active");
  });

  it.each([
    { name: "attempts left: retried", attempts: 1, status: "queued", counts: { retried: 1, failed: 0 } },
    { name: "final attempt: failed", attempts: 5, status: "failed", counts: { retried: 0, failed: 1 } },
  ])("ends an overrun whose settlement throws as a crashed attempt, never left running (boundary: $name, #760)", async ({ attempts, status, counts }) => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    class FailingWriteStore extends QueuedOnlyStore {
      override async updateConnectionInStatus(): Promise<boolean> {
        throw new Error("database unavailable");
      }
    }
    const store = new FailingWriteStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake" });
    store.jobs.push(
      store.newJob({
        workspace_id: "w",
        connection_id: connection.id,
        kind: "sync",
        status: "running",
        attempts,
        started_at: new Date(clock.getTime() - 120_000).toISOString(),
        locked_until: new Date(clock.getTime() - 1000).toISOString(),
      }),
    );
    const errors: string[] = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      logError: (event) => {
        errors.push(event);
        return "REF-TEST0000";
      },
    };

    const result = await runTick(tickDeps);

    expect(result).toMatchObject({ claimed: 1, succeeded: 0, ...counts });
    expect(store.jobs[0]).toMatchObject({ status, attempts, error_code: "internal_error", locked_until: null });
    expect(errors).toContain("job.crashed");
  });

  it("settles an overrun before it starts any other job, behind the webhook jobs only (#760)", async () => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    const started: string[] = [];
    class OrderStore extends QueuedOnlyStore {
      override async getConnection(key: ConnectionKey) {
        started.push(key.connectionId);
        return super.getConnection(key);
      }
    }
    const store = new OrderStore(() => clock);
    const queued = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    const cutOff = store.addConnection({ workspace_id: "w", provider: "fake" });
    // Queued an hour before the overrun's lease expired, so no order by time puts the overrun first.
    store.jobs.push(store.newJob({ workspace_id: "w", connection_id: queued.id, kind: "sync", run_after: "2026-10-14T09:00:00.000Z" }));
    store.jobs.push(
      store.newJob({
        workspace_id: "w",
        connection_id: cutOff.id,
        kind: "sync",
        status: "running",
        attempts: 1,
        started_at: new Date(clock.getTime() - 120_000).toISOString(),
        locked_until: new Date(clock.getTime() - 1000).toISOString(),
      }),
    );

    const result = await runTick(deps(store, () => clock), { concurrency: 1 });

    expect(started).toEqual([cutOff.id, queued.id]);
    expect(result).toMatchObject({ claimed: 2, retried: 1, succeeded: 1 });
  });

  it("marks each job it runs started before its work, and leaves each job it releases not started (#760)", async () => {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    // Each job takes 30 s of clock time, so the 50 s budget starts two and releases the other two.
    const startedAtWork: Array<string | null> = [];
    class SlowStore extends QueuedOnlyStore {
      override async getConnection(key: ConnectionKey) {
        startedAtWork.push(this.jobs.find((job) => job.connection_id === key.connectionId)?.started_at ?? null);
        clock = new Date(clock.getTime() + 30_000);
        return super.getConnection(key);
      }
    }
    const store = new SlowStore(() => clock);
    for (let i = 0; i < 4; i += 1) store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    for (const connection of store.connections) await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });

    const result = await runTick(deps(store, () => clock), { concurrency: 1 });

    expect(result).toMatchObject({ claimed: 4, succeeded: 2, released: 2 });
    // Recorded when the tick started each one, before its first read.
    expect(startedAtWork).toEqual(["2026-10-14T10:00:00.000Z", "2026-10-14T10:00:30.000Z"]);
    expect(
      store.jobs
        .filter((job) => job.status === "succeeded")
        .map((job) => job.started_at)
        .sort(),
    ).toEqual(startedAtWork);
    expect(store.jobs.filter((job) => job.status === "queued").map((job) => job.started_at)).toEqual([null, null]);
  });

  it("runs no job whose start it cannot record, and releases it with its attempt (boundary: the start write fails, #760)", async () => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    let reads = 0;
    class FailingStartStore extends QueuedOnlyStore {
      override async startJob(): Promise<void> {
        throw new Error("database unavailable");
      }

      override async getConnection(key: ConnectionKey) {
        reads += 1;
        return super.getConnection(key);
      }
    }
    const store = new FailingStartStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake" });
    await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });
    const errors: Array<{ event: string; fields: LogFields | undefined }> = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      logError: (event, _error, fields) => {
        errors.push({ event, fields });
        return "REF-TEST0000";
      },
    };

    const result = await runTick(tickDeps);

    expect(result).toMatchObject({ claimed: 1, succeeded: 0, retried: 0, failed: 0, released: 1 });
    expect(reads).toBe(0);
    const job = store.jobs[0];
    expect(job).toMatchObject({ status: "queued", attempts: 0, started_at: null, locked_until: null });
    expect(errors).toEqual([{ event: "job.start_failed", fields: { jobId: job?.id, kind: "sync" } }]);
  });

  it("does not claim a sync whose lease expired before its tick started it as an overrun (#760)", async () => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    // Never started (started_at null), lease expired: claim_sync_jobs requeues it with its attempt,
    // and it is not an overrun. needs_attention, so the requeued run is a no-op that succeeds.
    store.jobs.push(
      store.newJob({
        workspace_id: "w",
        connection_id: connection.id,
        kind: "sync",
        status: "running",
        attempts: 1,
        started_at: null,
        locked_until: new Date(clock.getTime() - 1000).toISOString(),
      }),
    );

    const result = await runTick(deps(store, () => clock));

    // Claimed once by claim_sync_jobs (not as an overrun) with its attempt kept, then run.
    expect(result.claimed).toBe(1);
    expect(store.jobs.find((job) => job.kind === "sync")?.attempts).toBe(1);
  });

  it("returns counts only", async () => {
    const clock = new Date("2026-10-14T10:00:00.000Z");
    const store = new MemoryJobStore(() => clock);
    const result = await runTick(deps(store, () => clock));
    expect(Object.keys(result).sort()).toEqual(
      [
        "claimed",
        "digestsQueued",
        "dispatchesQueued",
        "failed",
        "released",
        "retentionQueued",
        "retried",
        "succeeded",
        "summariesQueued",
        "syncsQueued",
      ].sort(),
    );
  });
});

type TickRecord = Readonly<{ startedAt: Date; finishedAt: Date | null }>;

/** Keeps each record in `records`, in order; `refuse` names the record that throws, as a database that does not answer would. */
function recorderInto(records: TickRecord[], refuse: "started" | "finished" | null = null): TickRecorder {
  return {
    started: async (startedAt) => {
      if (refuse === "started") throw new Error("database unavailable");
      records.push({ startedAt, finishedAt: null });
    },
    finished: async (startedAt, finishedAt) => {
      if (refuse === "finished") throw new Error("database unavailable");
      records.push({ startedAt, finishedAt });
    },
  };
}

describe("runRecordedTick (#762)", () => {
  it("records the tick's start before any of its work, and its finish once the work is done", async () => {
    const startedAt = new Date("2026-12-02T12:00:00.000Z");
    let clock = startedAt;
    const records: TickRecord[] = [];
    const recordedBySchedule: TickRecord[][] = [];
    // Scheduling is the tick's first piece of work; the clock moves while it runs.
    class WatchedStore extends QueuedOnlyStore {
      override async enqueueDueSyncs(limit: number): Promise<number> {
        recordedBySchedule.push([...records]);
        clock = new Date(clock.getTime() + 4_000);
        return super.enqueueDueSyncs(limit);
      }
    }
    const store = new WatchedStore(() => clock);

    await runRecordedTick(deps(store, () => clock), recorderInto(records));

    expect(recordedBySchedule).toEqual([[{ startedAt, finishedAt: null }]]);
    expect(records).toEqual([
      { startedAt, finishedAt: null },
      { startedAt, finishedAt: new Date("2026-12-02T12:00:04.000Z") },
    ]);
  });

  it("runs the tick and still records its finish when its start cannot be recorded, and logs it (boundary: the start write fails)", async () => {
    const clock = new Date("2026-12-02T12:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });
    const records: TickRecord[] = [];
    const errors: string[] = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      logError: (event) => {
        errors.push(event);
        return "REF-TEST0000";
      },
    };

    const result = await runRecordedTick(tickDeps, recorderInto(records, "started"));

    expect(result).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(errors).toEqual(["jobs.tick.start_not_recorded"]);
    expect(records).toEqual([{ startedAt: clock, finishedAt: clock }]);
  });

  it("returns the tick's result when its finish cannot be recorded, and logs it (boundary: the finish write fails)", async () => {
    const clock = new Date("2026-12-02T12:00:00.000Z");
    const store = new QueuedOnlyStore(() => clock);
    const connection = store.addConnection({ workspace_id: "w", provider: "fake", status: "needs_attention" });
    await store.enqueueSync({ workspaceId: "w", connectionId: connection.id });
    const records: TickRecord[] = [];
    const errors: string[] = [];
    const tickDeps: SyncDeps = {
      ...deps(store, () => clock),
      logError: (event) => {
        errors.push(event);
        return "REF-TEST0000";
      },
    };

    const result = await runRecordedTick(tickDeps, recorderInto(records, "finished"));

    expect(result).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(errors).toEqual(["jobs.tick.finish_not_recorded"]);
    expect(records).toEqual([{ startedAt: clock, finishedAt: null }]);
  });

  it("records no finish for a tick whose work throws, and lets the error through", async () => {
    const clock = new Date("2026-12-02T12:00:00.000Z");
    class BrokenStore extends QueuedOnlyStore {
      override async enqueueDueSyncs(): Promise<number> {
        throw new Error("database unavailable");
      }
    }
    const records: TickRecord[] = [];

    await expect(runRecordedTick(deps(new BrokenStore(() => clock), () => clock), recorderInto(records))).rejects.toThrow("database unavailable");

    expect(records).toEqual([{ startedAt: clock, finishedAt: null }]);
  });
});
