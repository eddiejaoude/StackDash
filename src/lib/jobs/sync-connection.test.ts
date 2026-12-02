import { afterEach, describe, expect, it } from "vitest";

import {
  AccountNotCoveredError,
  AdapterTimeoutError,
  AuthRevokedError,
  InvalidResponseError,
  PermissionMissingError,
  ProviderUnavailableError,
  RateLimitedError,
} from "@/lib/adapters/errors";
import { fakeAdapter, type FakeMode } from "@/lib/adapters/fake";
import { gitlabAdapter } from "@/lib/adapters/gitlab";
import type { AdapterMetric } from "@/lib/adapters/metrics";
import { simulatedAdapters } from "@/lib/adapters/simulated";
import { simulatedCredentialMetadata, SIMULATED_SCOPE } from "@/lib/adapters/simulated/marker";
import { Secret, type OAuthClient, type OAuthCredential, type ProviderAdapter, type SyncInput, type SyncResult } from "@/lib/adapters/types";
import { TOKEN_REFRESH_SKEW_MS } from "@/lib/connections/credential-refresh";
import { AFTER_SYNC_BUDGET_MS } from "@/lib/connections/webhook-setup";
import type { LogFields, Logger } from "@/lib/log/logger";
import { memoryNotificationDeps } from "@/lib/notifications/memory-store";

import { BACKOFF_CAP_MS, backoffCeilingMs } from "./backoff";
import { FIRST_SYNC_SUMMARY_TYPE_ID } from "./first-sync-summary";
import { ALLOWANCE_RESET_TYPE_ID, utcDate } from "./ingest";
import { MemoryJobStore, type MemoryConnection, type MemoryEvent } from "./memory-store";
import { runTick, SYNC_DEADLINE_MARGIN_MS, TICK_MAX_DURATION_SECONDS, type TickResult } from "./runner";
import { SYNC_ACCOUNT_LIMIT, type ClaimedJob, type ConnectionKey } from "./store";
import { markConnectionRevoked, runSyncJob, settleSyncOverrun, SYNC_FAILED_TYPE_ID, type SyncDeps } from "./sync-connection";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const client: OAuthClient = { clientId: "fake-client", clientSecret: new Secret("fake-secret"), extra: {} };

function credential(mode: FakeMode, expiresAt?: Date): OAuthCredential {
  return {
    accessToken: new Secret(`at-${mode}`),
    refreshToken: new Secret(`rt-${mode}`),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    scopes: ["usage:read"],
    tokenType: "bearer",
    metadata: { mode },
  };
}

type Harness = {
  store: MemoryJobStore;
  deps: SyncDeps;
  connectionId: string;
  setNow: (at: string | Date) => void;
  advance: (ms: number) => void;
  now: () => Date;
  setMode: (mode: FakeMode) => void;
  tick: () => Promise<TickResult>;
  failureEvents: () => MemoryEvent[];
  references: string[];
  alertCalls: Array<{ workspaceId: string; now: string }>;
  // Each achievement evaluation, with how many events were stored when it ran.
  achievementCalls: Array<{ workspaceId: string; connectionId: string; now: string; storedEvents: number }>;
  // Each request to give the connection's new sources their webhooks (#428).
  sourceWebhookCalls: Array<{ workspaceId: string; connectionId: string }>;
  // Every info line the job logged, in order.
  infos: Array<{ event: string; fields: LogFields | undefined }>;
};

function setup(
  options: {
    start?: string;
    mode?: FakeMode;
    accounts?: number;
    adapter?: ProviderAdapter;
    random?: number;
    alertsFail?: boolean;
    achievementsFail?: boolean;
    sourceWebhooksFail?: boolean;
  } = {},
): Harness {
  let clock = new Date(options.start ?? "2026-10-14T10:00:00.000Z");
  const now = () => clock;
  const store = new MemoryJobStore(now);
  const connection = store.addConnection({
    workspace_id: WORKSPACE_ID,
    provider: "fake",
    display_name: "Fake connection",
    authorized_account_label: "Example team",
  });
  const accountIds = ["fake-acct-1", "fake-acct-2"].slice(0, options.accounts ?? 2);
  for (const externalId of accountIds) {
    store.addAccount({ workspace_id: WORKSPACE_ID, connection_id: connection.id, external_id: externalId });
  }
  store.credentials.set(connection.id, credential(options.mode ?? "ok"));
  const references: string[] = [];
  const alertCalls: Harness["alertCalls"] = [];
  const achievementCalls: Harness["achievementCalls"] = [];
  const sourceWebhookCalls: Harness["sourceWebhookCalls"] = [];
  const infos: Harness["infos"] = [];
  const adapter = options.adapter ?? fakeAdapter;
  const deps: SyncDeps = {
    store,
    getAdapter: () => adapter,
    loadOAuthClient: () => client,
    createOAuthContext: (oauthClient) => ({
      client: oauthClient,
      fetch: () => Promise.reject(new Error("no network in tests")),
      now,
      timeoutMs: 1000,
      logger: silent,
    }),
    now,
    random: () => options.random ?? 0.5,
    logError: () => {
      const reference = `REF-TEST${String(references.length).padStart(4, "0")}`;
      references.push(reference);
      return reference;
    },
    log: { ...silent, info: (event, fields) => infos.push({ event, fields }) },
    evaluateAlerts: async (workspaceId, at) => {
      alertCalls.push({ workspaceId, now: at.toISOString() });
      if (options.alertsFail === true) throw new Error("alert evaluation failed");
      return { triggered: 0 };
    },
    evaluateAchievements: async (workspaceId, connectionId, at) => {
      achievementCalls.push({ workspaceId, connectionId, now: at.toISOString(), storedEvents: store.events.length });
      if (options.achievementsFail === true) throw new Error("achievement evaluation failed");
      return 0;
    },
    addMissingSourceWebhooks: async (workspaceId, connectionId) => {
      sourceWebhookCalls.push({ workspaceId, connectionId });
      if (options.sourceWebhooksFail === true) throw new Error("webhook creation failed");
      return 0;
    },
    notifications: () => memoryNotificationDeps(),
  };
  return {
    store,
    deps,
    connectionId: connection.id,
    setNow: (at) => {
      clock = new Date(at);
    },
    advance: (ms) => {
      clock = new Date(clock.getTime() + ms);
    },
    now,
    setMode: (mode) => store.credentials.set(connection.id, credential(mode)),
    tick: () => runTick(deps),
    failureEvents: () => store.events.filter((event) => event.type_id === SYNC_FAILED_TYPE_ID),
    references,
    alertCalls,
    achievementCalls,
    sourceWebhookCalls,
    infos,
  };
}

function connectionOf(harness: Harness) {
  const row = harness.store.connections.find((connection) => connection.id === harness.connectionId);
  if (row === undefined) throw new Error("connection missing");
  return row;
}

function syncJobs(harness: Harness) {
  return harness.store.jobs.filter((job) => job.kind === "sync");
}

function lastSyncJob(harness: Harness) {
  const job = syncJobs(harness).at(-1);
  if (job === undefined) throw new Error("no sync job");
  return job;
}

describe("sync job: idempotency (#44, #53)", () => {
  it("running the same sync twice stores no duplicate snapshots or events", async () => {
    const harness = setup();
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    const snapshotCount = harness.store.snapshots.length;
    const eventCount = harness.store.events.length;
    // 2 accounts x 5 metrics, one row per account, metric, and UTC day.
    expect(snapshotCount).toBe(10);
    expect(eventCount).toBeGreaterThan(0);

    // Forget the cursors so the adapter returns every event again, then sync again.
    for (const account of harness.store.accounts) account.sync_cursor = null;
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    await harness.tick();

    expect(syncJobs(harness).map((job) => job.status)).toEqual(["succeeded", "succeeded"]);
    expect(harness.store.snapshots).toHaveLength(snapshotCount);
    expect(harness.store.events).toHaveLength(eventCount);
    expect(new Set(harness.store.events.map((event) => event.dedupe_key)).size).toBe(eventCount);
  });

  it("marks the connection synced and schedules the next poll on success", async () => {
    const harness = setup();
    await harness.tick();
    const connection = connectionOf(harness);
    expect(connection.status).toBe("active");
    expect(connection.consecutive_failures).toBe(0);
    expect(connection.last_synced_at).toBe("2026-10-14T10:00:00.000Z");
    expect(connection.next_sync_at).toBe("2026-10-14T11:00:00.000Z");
  });

  it("queues at most one open sync per connection however often it is asked", async () => {
    const harness = setup();
    const key = { workspaceId: WORKSPACE_ID, connectionId: harness.connectionId };
    expect(await harness.store.enqueueSync(key)).toBe(true);
    expect(await harness.store.enqueueSync(key)).toBe(false);
    expect(await harness.store.enqueueDueSyncs(10)).toBe(0);
    expect(syncJobs(harness)).toHaveLength(1);
  });
});

describe("sync job: rate limits and provider outages (#44)", () => {
  it("retries a 429 at Retry-After, then marks the connection failed after 5 attempts", async () => {
    const harness = setup({ mode: "rate_limited" });
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const before = harness.now().getTime();
      await harness.tick();
      const job = lastSyncJob(harness);
      expect(job.status).toBe("queued");
      expect(job.attempts).toBe(attempt);
      expect(job.error_code).toBe("rate_limited");
      // The fake provider sends Retry-After: 1 s.
      expect(new Date(job.run_after).getTime() - before).toBe(1000);
      expect(connectionOf(harness).status).toBe("active");
      expect(connectionOf(harness).consecutive_failures).toBe(attempt);
      harness.advance(1000);
    }

    await harness.tick();
    const job = lastSyncJob(harness);
    expect(job.status).toBe("failed");
    expect(job.attempts).toBe(5);
    expect(syncJobs(harness)).toHaveLength(1);
    const connection = connectionOf(harness);
    expect(connection.status).toBe("failed");
    expect(connection.last_error_code).toBe("rate_limited");
    expect(connection.last_error_reference).toBe(job.error_reference);
    expect(connection.next_sync_at).toBe(new Date(harness.now().getTime() + BACKOFF_CAP_MS).toISOString());
    expect(harness.failureEvents()).toHaveLength(1);
  });

  it("backs off a 5xx with full jitter inside [0, ceiling] for each attempt", async () => {
    const harness = setup({ mode: "unavailable", random: 0.999999 });
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const before = harness.now().getTime();
      await harness.tick();
      const job = lastSyncJob(harness);
      const delay = new Date(job.run_after).getTime() - before;
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(backoffCeilingMs(attempt));
      expect(job.error_code).toBe("provider_unavailable");
      harness.advance(delay);
    }
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("failed");
    expect(connectionOf(harness).status).toBe("failed");
  });

  it("gives a failed connection one attempt per scheduled run once its backoff elapses", async () => {
    const harness = setup({ mode: "unavailable", random: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) await harness.tick();
    expect(connectionOf(harness).status).toBe("failed");

    harness.advance(BACKOFF_CAP_MS - 1);
    await harness.tick();
    expect(syncJobs(harness)).toHaveLength(1);

    harness.advance(1);
    await harness.tick();
    expect(syncJobs(harness)).toHaveLength(2);
    expect(lastSyncJob(harness).status).toBe("failed");
    expect(lastSyncJob(harness).attempts).toBe(1);
  });
});

describe("sync job: failure episodes (#60)", () => {
  it("moves a revoked credential to needs_attention at once with one sync_failed event", async () => {
    const harness = setup({ mode: "revoked" });
    await harness.tick();

    const job = lastSyncJob(harness);
    expect(job.status).toBe("failed");
    expect(job.attempts).toBe(1);
    expect(job.error_code).toBe("auth_revoked");
    const connection = connectionOf(harness);
    expect(connection.status).toBe("needs_attention");
    expect(connection.next_sync_at).toBeNull();

    const [event, ...rest] = harness.failureEvents();
    expect(rest).toHaveLength(0);
    expect(event).toMatchObject({
      provider: null,
      url: null,
      severity: "critical",
      connection_id: harness.connectionId,
      title: "Example provider sync failed for Example team",
    });
    expect(event?.body).toContain("Reconnect Example provider");
    expect(event?.body).toContain(job.error_reference ?? "missing");

    // Later requests do not add events: a needs_attention connection waits for the user.
    for (let i = 0; i < 3; i += 1) {
      harness.advance(60_000);
      await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
      await harness.tick();
    }
    expect(harness.failureEvents()).toHaveLength(1);
    expect(connectionOf(harness).status).toBe("needs_attention");
  });

  it("writes one sync_failed event across several failed jobs in one episode", async () => {
    const harness = setup({ mode: "unavailable", random: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) await harness.tick();
    for (let run = 0; run < 3; run += 1) {
      harness.advance(BACKOFF_CAP_MS);
      await harness.tick();
    }
    expect(syncJobs(harness).filter((job) => job.status === "failed")).toHaveLength(4);
    const events = harness.failureEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.severity).toBe("warning");
    expect(events[0]?.body).toContain("reconnect Example provider");
  });

  it("recovery resets the episode so the next failure writes a new event", async () => {
    const harness = setup({ mode: "unavailable", random: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) await harness.tick();
    expect(harness.failureEvents()).toHaveLength(1);

    harness.setMode("ok");
    harness.advance(BACKOFF_CAP_MS);
    await harness.tick();
    const recovered = connectionOf(harness);
    expect(recovered.status).toBe("active");
    expect(recovered.consecutive_failures).toBe(0);
    expect(recovered.last_error_code).toBeNull();
    expect(recovered.last_error_reference).toBeNull();

    harness.setMode("unavailable");
    harness.advance(3_600_000);
    for (let attempt = 1; attempt <= 5; attempt += 1) await harness.tick();
    const events = harness.failureEvents();
    expect(events).toHaveLength(2);
    expect(events[0]?.dedupe_key).not.toBe(events[1]?.dedupe_key);
  });
});

describe("sync job: simulated credentials (#131)", () => {
  const simulatedCredential: OAuthCredential = {
    accessToken: new Secret("simulated-at-test"),
    scopes: [SIMULATED_SCOPE],
    tokenType: "bearer",
    metadata: simulatedCredentialMetadata("5eed0a11"),
  };

  it("refuses a simulated credential with a real adapter at once, without asking for a client or calling the provider", async () => {
    const calls = { sync: 0, fetch: 0, client: 0 };
    const real: ProviderAdapter = {
      ...fakeAdapter,
      sync: (input, ctx) => {
        calls.sync += 1;
        return fakeAdapter.sync(input, ctx);
      },
    };
    const harness = setup({ adapter: real });
    harness.store.credentials.set(harness.connectionId, simulatedCredential);
    const deps: SyncDeps = {
      ...harness.deps,
      loadOAuthClient: (adapter) => {
        calls.client += 1;
        return harness.deps.loadOAuthClient(adapter);
      },
      createOAuthContext: (oauthClient) => ({
        ...harness.deps.createOAuthContext(oauthClient),
        fetch: () => {
          calls.fetch += 1;
          return Promise.reject(new Error("no network in tests"));
        },
      }),
    };

    await runTick(deps);

    const job = lastSyncJob(harness);
    expect(job.status).toBe("failed");
    expect(job.attempts).toBe(1);
    expect(job.error_code).toBe("simulated_credential");
    const connection = connectionOf(harness);
    expect(connection.status).toBe("needs_attention");
    expect(connection.last_error_code).toBe("simulated_credential");
    expect(connection.next_sync_at).toBeNull();
    expect(calls).toEqual({ sync: 0, fetch: 0, client: 0 });
    const [event, ...rest] = harness.failureEvents();
    expect(rest).toHaveLength(0);
    expect(event?.severity).toBe("critical");
    expect(event?.body).toContain("STACKDASH_SIMULATE_PROVIDERS=1");
  });

  it("syncs a simulated credential with the registry's simulated adapter", async () => {
    const harness = setup({ adapter: simulatedAdapters.stripe, accounts: 0 });
    harness.store.credentials.set(harness.connectionId, simulatedCredential);
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).status).toBe("active");
  });
});

describe("sync job: alert evaluation (#65)", () => {
  it("evaluates the workspace's alerts once per successful sync", async () => {
    const harness = setup();
    await harness.tick();
    expect(harness.alertCalls).toEqual([{ workspaceId: WORKSPACE_ID, now: "2026-10-14T10:00:00.000Z" }]);
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    await harness.tick();
    expect(harness.alertCalls).toHaveLength(2);
  });

  it("does not evaluate alerts when the sync fails or is retried", async () => {
    const harness = setup({ mode: "unavailable", random: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) await harness.tick();
    const revoked = setup({ mode: "revoked" });
    await revoked.tick();
    expect(harness.alertCalls).toHaveLength(0);
    expect(revoked.alertCalls).toHaveLength(0);
  });

  it("logs an alert evaluation error without failing the sync", async () => {
    const harness = setup({ alertsFail: true });
    await harness.tick();
    expect(harness.alertCalls).toHaveLength(1);
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).status).toBe("active");
    expect(harness.references).toHaveLength(1);
  });
});

describe("sync job: achievement evaluation (#413)", () => {
  it("evaluates the connection's achievements after each successful sync, once its evidence is stored", async () => {
    const harness = setup();
    await harness.tick();
    expect(harness.achievementCalls).toEqual([
      {
        workspaceId: WORKSPACE_ID,
        connectionId: harness.connectionId,
        now: "2026-10-14T10:00:00.000Z",
        storedEvents: harness.store.events.length,
      },
    ]);
    expect(harness.achievementCalls[0]?.storedEvents).toBeGreaterThan(0);
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    await harness.tick();
    expect(harness.achievementCalls).toHaveLength(2);
  });

  it("does not evaluate achievements when the sync fails or is retried", async () => {
    const harness = setup({ mode: "unavailable", random: 0 });
    for (let attempt = 1; attempt <= 5; attempt += 1) await harness.tick();
    const revoked = setup({ mode: "revoked" });
    await revoked.tick();
    expect(harness.achievementCalls).toHaveLength(0);
    expect(revoked.achievementCalls).toHaveLength(0);
  });

  it("logs an achievement evaluation error without failing the sync", async () => {
    const harness = setup({ achievementsFail: true });
    await harness.tick();
    expect(harness.achievementCalls).toHaveLength(1);
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).status).toBe("active");
    expect(harness.references).toHaveLength(1);
  });

  it("still evaluates achievements when the alert evaluation failed", async () => {
    const harness = setup({ alertsFail: true });
    await harness.tick();
    expect(harness.achievementCalls).toHaveLength(1);
    expect(lastSyncJob(harness).status).toBe("succeeded");
  });
});

describe("sync job: webhooks for new sources (#428)", () => {
  it("asks for the connection's new sources' webhooks once the sync succeeded", async () => {
    const harness = setup();
    await harness.tick();
    expect(harness.sourceWebhookCalls).toEqual([{ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId }]);
  });

  it("does not ask when the sync fails", async () => {
    const harness = setup({ mode: "revoked" });
    await harness.tick();
    expect(harness.sourceWebhookCalls).toHaveLength(0);
  });

  it("logs a failure to create them without failing the sync (boundary: provider fails)", async () => {
    const harness = setup({ sourceWebhooksFail: true });
    await harness.tick();
    expect(harness.sourceWebhookCalls).toHaveLength(1);
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).status).toBe("active");
    expect(harness.references).toHaveLength(1);
  });
});

describe("sync job: token refresh (#44)", () => {
  function recordingAdapter(seen: OAuthCredential[]): ProviderAdapter {
    return {
      ...fakeAdapter,
      sync: (input, ctx) => {
        seen.push(input.credential);
        return fakeAdapter.sync(input, ctx);
      },
    };
  }

  it("refreshes a token inside the 5 minute skew and saves the rotated token before syncing", async () => {
    const seen: OAuthCredential[] = [];
    const harness = setup({ adapter: recordingAdapter(seen), accounts: 1 });
    const expiresAt = new Date(harness.now().getTime() + TOKEN_REFRESH_SKEW_MS);
    const original = credential("ok", expiresAt);
    harness.store.credentials.set(harness.connectionId, original);

    await harness.tick();

    expect(harness.store.savedCredentials).toHaveLength(1);
    const rotated = harness.store.savedCredentials[0];
    expect(rotated?.refreshToken?.reveal()).not.toBe(original.refreshToken?.reveal());
    expect(harness.store.credentials.get(harness.connectionId)).toBe(rotated);
    expect(seen).toEqual([rotated]);
    expect(lastSyncJob(harness).status).toBe("succeeded");
    // The connection's refresh lock (#496) is free again for the next refresh.
    expect(harness.store.refreshLocks.size).toBe(0);
  });

  it("refreshes a GitLab token, which lasts 2 hours, inside the skew and saves GitLab's rotated pair before syncing", async () => {
    const refresh = gitlabAdapter.refreshTokens;
    if (refresh === undefined) throw new Error("gitlab must refresh tokens");
    const seen: OAuthCredential[] = [];
    const tokenRequests: string[] = [];
    const adapter: ProviderAdapter = {
      ...recordingAdapter(seen),
      // GitLab's own refresh, answered with its documented response; the sync itself stays fake.
      refreshTokens: (current, ctx) =>
        refresh(current, {
          ...ctx,
          fetch: async (input, init) => {
            tokenRequests.push(`${String(input)} ${String(init?.body)}`);
            return Response.json({ access_token: "gl-at-2", token_type: "bearer", expires_in: 7200, refresh_token: "gl-rt-2" });
          },
        }),
    };
    const harness = setup({ adapter, accounts: 1 });
    // Connected 1 hour 56 minutes ago: 4 minutes left, inside the 5 minute skew.
    const original = credential("ok", new Date(harness.now().getTime() + 4 * 60_000));
    harness.store.credentials.set(harness.connectionId, original);

    await harness.tick();

    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]).toMatch(/^https:\/\/gitlab\.com\/oauth\/token .*grant_type=refresh_token&refresh_token=rt-ok/);
    const [rotated] = harness.store.savedCredentials;
    expect(rotated?.refreshToken?.reveal()).toBe("gl-rt-2");
    expect(rotated?.expiresAt).toEqual(new Date(harness.now().getTime() + 7200 * 1000));
    expect(seen).toEqual([rotated]);
    expect(lastSyncJob(harness).status).toBe("succeeded");
  });

  it("does not refresh a token that expires after the skew", async () => {
    const harness = setup({ accounts: 1 });
    const expiresAt = new Date(harness.now().getTime() + TOKEN_REFRESH_SKEW_MS + 1);
    harness.store.credentials.set(harness.connectionId, credential("ok", expiresAt));
    await harness.tick();
    expect(harness.store.savedCredentials).toHaveLength(0);
  });

  it("treats a refresh rejected as revoked like any revoked credential", async () => {
    const harness = setup({ accounts: 1 });
    harness.store.credentials.set(harness.connectionId, credential("revoked", harness.now()));
    await harness.tick();
    expect(harness.store.savedCredentials).toHaveLength(0);
    expect(connectionOf(harness).status).toBe("needs_attention");
  });
});

describe("sync job: snapshots and billing periods (#53)", () => {
  it("files 23:59:59 UTC and 00:00:00 UTC under different snapshot dates", async () => {
    const harness = setup({ start: "2026-10-14T23:59:59.000Z", accounts: 1 });
    await harness.tick();
    expect(new Set(harness.store.snapshots.map((row) => row.snapshot_date))).toEqual(new Set(["2026-10-14"]));

    harness.setNow("2026-10-15T00:00:00.000Z");
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    await harness.tick();
    const dates = harness.store.snapshots.map((row) => row.snapshot_date);
    expect(dates.filter((date) => date === "2026-10-14")).toHaveLength(5);
    expect(dates.filter((date) => date === "2026-10-15")).toHaveLength(5);
  });

  it("writes one allowance reset event per billing period rollover", async () => {
    const harness = setup({ start: "2026-10-31T23:00:00.000Z", accounts: 1 });
    await harness.tick();
    expect(harness.store.events.filter((event) => event.type_id === ALLOWANCE_RESET_TYPE_ID)).toHaveLength(0);

    for (const at of ["2026-11-01T00:30:00.000Z", "2026-11-01T01:30:00.000Z", "2026-11-02T09:00:00.000Z"]) {
      harness.setNow(at);
      await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
      await harness.tick();
    }

    const resets = harness.store.events.filter((event) => event.type_id === ALLOWANCE_RESET_TYPE_ID);
    expect(resets).toHaveLength(1);
    expect(resets[0]).toMatchObject({
      provider: null,
      occurred_at: "2026-11-01T00:00:00.000Z",
      severity: "info",
    });
    // The month-to-date usage starts again in the new period.
    const usage = harness.store.snapshots.find(
      (row) => row.metric_key === "fake.requests.month" && row.snapshot_date === "2026-11-01",
    );
    expect(usage?.value).toBe(1200);
  });
});

describe("sync job: first sync summary (#677)", () => {
  function summaries(harness: Harness) {
    return harness.store.events.filter((event) => event.type_id === FIRST_SYNC_SUMMARY_TYPE_ID);
  }

  async function syncAgain(harness: Harness) {
    harness.advance(60 * 60_000);
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
  }

  // The fake adapter's own result without its cursor: as Vercel and Railway return before they
  // see a deployment, and Resend, PostHog, Polar, Stripe, and Supabase after an incomplete read.
  const cursorless: ProviderAdapter = {
    ...fakeAdapter,
    sync: async (input, ctx) => {
      const { metrics, events } = await fakeAdapter.sync(input, ctx);
      return { metrics, events };
    },
  };

  it("writes one summary per account on its first sync, from what that sync found, and none on later syncs", async () => {
    const harness = setup();
    await harness.tick();

    // A week of backfill to 10:00 UTC: a signup a day at 09:30, a deploy a day at 12:00 but today's.
    const [first, second] = harness.store.accounts;
    expect(summaries(harness)).toEqual([
      expect.objectContaining({
        connection_id: harness.connectionId,
        external_account_id: first?.id,
        provider: null,
        severity: "info",
        title: "Example provider first sync summary for fake-acct-1",
        body: [
          "6 deploys since 2026-10-08.",
          "7 signups since 2026-10-08.",
          "Requests included in the plan: 33.6% used, 16,800 requests of 50,000 requests.",
        ].join("\n"),
        occurred_at: "2026-10-14T10:00:00.000Z",
        dedupe_key: `first_sync_summary:${first?.id}`,
      }),
      expect.objectContaining({
        external_account_id: second?.id,
        title: "Example provider first sync summary for fake-acct-2",
        body: expect.stringContaining("Requests included in the plan: 4.2% used"),
      }),
    ]);

    expect(harness.store.accounts.map((account) => account.first_synced_at)).toEqual([
      "2026-10-14T10:00:00.000Z",
      "2026-10-14T10:00:00.000Z",
    ]);

    await syncAgain(harness);
    expect(summaries(harness)).toHaveLength(2);
    expect(harness.store.accounts.map((account) => account.first_synced_at)).toEqual([
      "2026-10-14T10:00:00.000Z",
      "2026-10-14T10:00:00.000Z",
    ]);
  });

  it("writes none for an account that synced before this was built, whatever its cursor (boundary: backfilled)", async () => {
    const harness = setup({ accounts: 1, adapter: cursorless });
    for (const account of harness.store.accounts) account.first_synced_at = "2026-09-01T00:00:00.000Z";
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(harness.store.accounts[0]?.sync_cursor).toBeNull();
    expect(summaries(harness)).toEqual([]);
    expect(harness.store.accounts[0]?.first_synced_at).toBe("2026-09-01T00:00:00.000Z");
  });

  it("writes none when the first sync found nothing to report (boundary: empty sync)", async () => {
    const harness = setup({ accounts: 1, adapter: { ...fakeAdapter, sync: async () => ({ metrics: [], events: [] }) } });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(summaries(harness)).toEqual([]);
  });

  it("writes none on a later sync that finds data when the first sync found nothing (boundary: no cursor)", async () => {
    let syncs = 0;
    const harness = setup({
      accounts: 1,
      adapter: {
        ...cursorless,
        sync: async (input, ctx) => {
          syncs += 1;
          return syncs === 1 ? { metrics: [], events: [] } : cursorless.sync(input, ctx);
        },
      },
    });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(harness.store.accounts[0]).toMatchObject({ sync_cursor: null, first_synced_at: "2026-10-14T10:00:00.000Z" });

    await syncAgain(harness);
    expect(harness.store.events.length).toBeGreaterThan(0);
    expect(summaries(harness)).toEqual([]);
  });

  it("writes one summary for an adapter that returns no cursor, however often it syncs (boundary: no cursor)", async () => {
    const harness = setup({ accounts: 1, adapter: cursorless });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(summaries(harness)).toHaveLength(1);

    await syncAgain(harness);
    expect(harness.store.accounts[0]?.sync_cursor).toBeNull();
    expect(summaries(harness)).toHaveLength(1);
    // Built only on the first sync, so a purged summary cannot come back either.
    harness.store.events = harness.store.events.filter((event) => event.type_id !== FIRST_SYNC_SUMMARY_TYPE_ID);
    await syncAgain(harness);
    expect(summaries(harness)).toEqual([]);
  });
});

describe("sync job: installation id of a connection made before #480", () => {
  const INSTALLATION = "fake-installation-1";
  const installed: ProviderAdapter = { ...fakeAdapter, installationIdOf: () => INSTALLATION };

  it("fills a missing installation id from the credential on the next sync", async () => {
    const harness = setup({ adapter: installed });
    expect(connectionOf(harness).external_installation_id).toBeNull();

    await harness.tick();

    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).external_installation_id).toBe(INSTALLATION);
  });

  it("fills it even when the sync then fails (boundary: revoked credential)", async () => {
    const harness = setup({ adapter: installed, mode: "revoked" });

    await harness.tick();

    expect(connectionOf(harness)).toMatchObject({ status: "needs_attention", external_installation_id: INSTALLATION });
  });

  it("never rewrites an installation id the grant recorded (boundary: already set)", async () => {
    const harness = setup({ adapter: { ...fakeAdapter, installationIdOf: () => "fake-installation-2" } });
    connectionOf(harness).external_installation_id = INSTALLATION;

    await harness.tick();

    expect(connectionOf(harness).external_installation_id).toBe(INSTALLATION);
  });

  it.each([
    ["an adapter whose credential names no installation (boundary: null)", { ...fakeAdapter, installationIdOf: () => null }],
    ["an adapter that returns an empty id (boundary: blank)", { ...fakeAdapter, installationIdOf: () => "" }],
    ["an adapter that returns whitespace (boundary: blank)", { ...fakeAdapter, installationIdOf: () => " \t" }],
    ["an adapter that does not declare installationIdOf (boundary: omitted)", fakeAdapter],
  ])("leaves it null for %s", async (_case, adapter: ProviderAdapter) => {
    const harness = setup({ adapter });

    await harness.tick();

    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).external_installation_id).toBeNull();
  });
});

describe("sync job: mode of a connection (#481)", () => {
  const moded = (mode: "live" | "test" | null): ProviderAdapter => ({ ...fakeAdapter, modeOf: () => mode });

  it("fills a missing mode from the credential on the next sync", async () => {
    const harness = setup({ adapter: moded("test") });
    expect(connectionOf(harness).mode).toBeNull();

    await harness.tick();

    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).mode).toBe("test");
  });

  it("fills it even when the sync then fails (boundary: revoked credential)", async () => {
    const harness = setup({ adapter: moded("live"), mode: "revoked" });

    await harness.tick();

    expect(connectionOf(harness)).toMatchObject({ status: "needs_attention", mode: "live" });
  });

  it("corrects a mode that disagrees with the credential, which is what the grant was (boundary: backfilled wrong)", async () => {
    const harness = setup({ adapter: moded("live") });
    connectionOf(harness).mode = "test";

    await harness.tick();

    expect(connectionOf(harness).mode).toBe("live");
  });

  it.each([
    ["an adapter whose credential names no mode (boundary: null)", moded(null)],
    ["an adapter that does not declare modeOf (boundary: omitted)", fakeAdapter],
  ])("leaves a recorded mode alone for %s", async (_case, adapter: ProviderAdapter) => {
    const harness = setup({ adapter });
    connectionOf(harness).mode = "test";

    await harness.tick();

    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness).mode).toBe("test");
  });
});

describe("sync job: an uninstall applied while the sync runs (#487)", () => {
  // The fake adapter, except that one sync call can be preceded by a webhook job marking the
  // connection revoked (#28): the uninstall lands between the sync's read of the connection and its
  // final write, as when both run in the same tick.
  let beforeNextSync: (() => Promise<void>) | null = null;
  const interleaved: ProviderAdapter = {
    ...fakeAdapter,
    sync: async (input, ctx) => {
      const hook = beforeNextSync;
      beforeNextSync = null;
      await hook?.();
      return fakeAdapter.sync(input, ctx);
    },
  };
  // A hook armed but never reached does not fire in the next test.
  afterEach(() => {
    beforeNextSync = null;
  });

  type Uninstalled = { result: "marked" | "skipped"; connection: MemoryConnection };

  /**
   * Arms the uninstall for the next sync call; resolves to its result and the connection as it left
   * it. Asserted by the caller: the hook runs inside the sync, whose failure handling would turn a
   * failed assertion here into a sync error.
   */
  function uninstallDuringNextSync(harness: Harness): Promise<Uninstalled> {
    const { promise, resolve } = Promise.withResolvers<Uninstalled>();
    beforeNextSync = async () => {
      // The delivery's job is queued after the sync's, so its failure episode starts later.
      harness.advance(1000);
      const job: ClaimedJob = {
        id: crypto.randomUUID(),
        workspace_id: null,
        connection_id: null,
        kind: "webhook",
        attempts: 1,
        max_attempts: 5,
        created_at: harness.now().toISOString(),
        dedupe_key: null,
        webhook_delivery_id: crypto.randomUUID(),
      };
      const result = await markConnectionRevoked({
        job,
        key: { workspaceId: WORKSPACE_ID, connectionId: harness.connectionId },
        reason: "fake reported that StackDash was removed from the account",
        deps: harness.deps,
      });
      resolve({ result, connection: { ...connectionOf(harness) } });
    };
    return promise;
  }

  /** The connection as the uninstall marked it, after checking the uninstall applied. */
  async function markedBy(uninstalled: Promise<Uninstalled>): Promise<MemoryConnection> {
    const { result, connection } = await uninstalled;
    expect(result).toBe("marked");
    expect(connection).toMatchObject({ status: "needs_attention", last_error_code: "auth_revoked", next_sync_at: null });
    return connection;
  }

  it("leaves the connection as the uninstall marked it when the sync then succeeds (boundary: revoke between read and write)", async () => {
    const harness = setup({ adapter: interleaved, accounts: 1 });
    const uninstalled = uninstallDuringNextSync(harness);

    await harness.tick();

    expect(connectionOf(harness)).toEqual(await markedBy(uninstalled));
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(harness.failureEvents()).toHaveLength(1);
    expect(harness.failureEvents()[0]?.severity).toBe("critical");
    expect(harness.infos.filter((line) => line.event === "sync.superseded")).toHaveLength(1);
    // The data the sync read is kept, but no webhook is created on a connection that was removed.
    expect(harness.store.snapshots.length).toBeGreaterThan(0);
    expect(harness.sourceWebhookCalls).toHaveLength(0);
  });

  it.each([
    { name: "a retryable error (boundary: retry path)", mode: "rate_limited" as const, attemptsBefore: 0 },
    { name: "a retryable error on the last attempt (boundary: failure path)", mode: "rate_limited" as const, attemptsBefore: 4 },
    { name: "a revoked credential (boundary: permanent failure)", mode: "revoked" as const, attemptsBefore: 0 },
  ])("leaves it as the uninstall marked it when the sync then fails with $name", async ({ mode, attemptsBefore }) => {
    const harness = setup({ adapter: interleaved, accounts: 1, mode });
    for (let attempt = 1; attempt <= attemptsBefore; attempt += 1) {
      await harness.tick();
      harness.advance(1000);
    }
    expect(connectionOf(harness).status).toBe("active");
    const uninstalled = uninstallDuringNextSync(harness);

    await harness.tick();

    expect(connectionOf(harness)).toEqual(await markedBy(uninstalled));
    // The job ends: a connection waiting for a reconnect is not retried.
    const job = lastSyncJob(harness);
    expect(job).toMatchObject({ status: "failed", attempts: attemptsBefore + 1 });
    expect(syncJobs(harness)).toHaveLength(1);
    // Only the uninstall's event: the sync's own would say it keeps retrying, or repeat the reconnect.
    expect(harness.failureEvents()).toHaveLength(1);
    expect(harness.failureEvents()[0]?.severity).toBe("critical");
    const superseded = harness.infos.filter((line) => line.event === "sync.superseded");
    expect(superseded.map((line) => line.fields?.outcome)).toEqual(["failed"]);
  });

  it("leaves it as the uninstall marked it when a sync of an already failed connection then fails (boundary: no status re-read)", async () => {
    const harness = setup({ adapter: interleaved, accounts: 1, mode: "rate_limited" });
    // A failed connection gets one attempt per run, so its failure goes straight to the final write,
    // and its episode's event is already written: the status filter is the only guard.
    Object.assign(connectionOf(harness), { status: "failed", consecutive_failures: 5, last_error_code: "rate_limited" });
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    const uninstalled = uninstallDuringNextSync(harness);

    await harness.tick();

    expect(connectionOf(harness)).toEqual(await markedBy(uninstalled));
    expect(lastSyncJob(harness)).toMatchObject({ status: "failed", attempts: 1 });
    // Neither writer starts an episode for a connection that was already failed.
    expect(harness.failureEvents()).toHaveLength(0);
    const superseded = harness.infos.filter((line) => line.event === "sync.superseded");
    expect(superseded.map((line) => line.fields?.outcome)).toEqual(["failed"]);
  });

  it("still recovers a failed connection with no uninstall: active, failures reset, next poll scheduled (happy path)", async () => {
    const harness = setup({ adapter: interleaved, accounts: 1 });
    Object.assign(connectionOf(harness), { status: "failed", consecutive_failures: 5, last_error_code: "rate_limited" });
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });

    await harness.tick();

    expect(connectionOf(harness)).toMatchObject({
      status: "active",
      consecutive_failures: 0,
      last_error_code: null,
      last_error_reference: null,
      last_synced_at: "2026-10-14T10:00:00.000Z",
      next_sync_at: "2026-10-14T11:00:00.000Z",
    });
    expect(harness.infos.filter((line) => line.event === "sync.superseded")).toHaveLength(0);
    expect(harness.sourceWebhookCalls).toHaveLength(1);
  });
});

describe("sync job: past days on the first sync (#706)", () => {
  const DAY_MS = 86_400_000;
  const dayOf = (date: string) => ({ type: "period", start: new Date(`${date}T00:00:00.000Z`), end: new Date(Date.parse(`${date}T00:00:00.000Z`) + DAY_MS) }) as const;

  /** The fake adapter, stating what `extra` returns beside its live month to date spend, and recording each input. */
  function stating(inputs: SyncInput[], extra: (live: AdapterMetric & { kind: "verified_spend" }, input: SyncInput) => AdapterMetric[]): ProviderAdapter {
    return {
      ...fakeAdapter,
      sync: async (input, ctx) => {
        inputs.push(input);
        const result = await fakeAdapter.sync(input, ctx);
        const live = result.metrics.find((metric) => metric.metricKey === "fake.spend.month");
        if (live?.kind !== "verified_spend") throw new Error("the fake adapter reports no month to date spend");
        return { ...result, metrics: [...result.metrics, ...extra(live, input)] };
      },
    };
  }

  /** A daily amount of `amountMinor` for every day the input allows, up to the day before the sync. */
  const backfilled = (amountMinor: number) => (live: AdapterMetric & { kind: "verified_spend" }, input: SyncInput): AdapterMetric[] => {
    if (input.backfillFrom === undefined) return [];
    const days: AdapterMetric[] = [];
    for (let day = Date.parse(`${input.backfillFrom}T00:00:00.000Z`); day < Date.parse(`${utcDate(live.retrievedAt)}T00:00:00.000Z`); day += DAY_MS) {
      days.push({ ...live, amountMinor, forDate: utcDate(new Date(day)), timeframe: dayOf(utcDate(new Date(day))) });
    }
    return days;
  };

  function spendRows(harness: Harness, accountIndex = 0) {
    const account = harness.store.accounts[accountIndex];
    return harness.store.snapshots
      .filter((row) => row.external_account_id === account?.id && row.metric_key === "fake.spend.month")
      .sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));
  }

  async function syncAgain(harness: Harness) {
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
  }

  it("passes backfillFrom, 62 UTC days back, only while the account's first_synced_at is null", async () => {
    const inputs: SyncInput[] = [];
    const harness = setup({ adapter: stating(inputs, backfilled(10)) });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(inputs.map((input) => input.backfillFrom)).toEqual(["2026-08-13", "2026-08-13"]);

    harness.advance(60 * 60_000);
    await syncAgain(harness);
    expect(inputs).toHaveLength(4);
    expect(inputs.slice(2).some((input) => "backfillFrom" in input)).toBe(false);
  });

  it("passes none to an account that synced before, such as a reconnected one (boundary: first_synced_at set)", async () => {
    const inputs: SyncInput[] = [];
    const harness = setup({ accounts: 1, adapter: stating(inputs, backfilled(10)) });
    for (const account of harness.store.accounts) account.first_synced_at = "2026-09-01T00:00:00.000Z";
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect("backfillFrom" in (inputs[0] ?? {})).toBe(false);
    expect(spendRows(harness).map((row) => row.snapshot_date)).toEqual(["2026-10-14"]);
  });

  it("stores each past day under its forDate, beside the live reading of the sync's own day", async () => {
    const harness = setup({ accounts: 1, adapter: stating([], backfilled(10)) });
    await harness.tick();
    const rows = spendRows(harness);
    expect(rows).toHaveLength(63);
    expect(rows[0]).toMatchObject({
      snapshot_date: "2026-08-13",
      amount_minor: 10,
      period_start: "2026-08-13T00:00:00.000Z",
      period_end: "2026-08-14T00:00:00.000Z",
      retrieved_at: "2026-10-14T10:00:00.000Z",
    });
    expect(rows.at(-2)).toMatchObject({ snapshot_date: "2026-10-13", period_start: "2026-10-13T00:00:00.000Z" });
    expect(rows.at(-1)).toMatchObject({ snapshot_date: "2026-10-14", period_start: "2026-10-01T00:00:00.000Z" });
  });

  it("updates the same rows and adds none when a first sync is retried on the same day (boundary: retry)", async () => {
    let amountMinor = 10;
    const harness = setup({ accounts: 1, adapter: stating([], (live, input) => backfilled(amountMinor)(live, input)) });
    await harness.tick();
    const count = harness.store.snapshots.length;

    // As a first sync that stored its snapshots and failed before marking the account synced.
    for (const account of harness.store.accounts) account.first_synced_at = null;
    amountMinor = 25;
    harness.advance(60 * 60_000);
    await syncAgain(harness);

    expect(harness.store.snapshots).toHaveLength(count);
    expect(spendRows(harness).slice(0, -1).every((row) => row.amount_minor === 25)).toBe(true);
  });

  it("replaces the first attempt's live row with a daily amount when the retry runs on a later UTC day (boundary: retry)", async () => {
    const harness = setup({ accounts: 1, adapter: stating([], backfilled(10)) });
    await harness.tick();
    for (const account of harness.store.accounts) account.first_synced_at = null;
    harness.setNow("2026-10-15T10:00:00.000Z");
    await syncAgain(harness);

    const rows = spendRows(harness);
    // 2026-08-13 from the first attempt, 2026-08-14 to 2026-10-14 from the retry, and its live day.
    expect(rows).toHaveLength(64);
    expect(rows.at(-2)).toMatchObject({ snapshot_date: "2026-10-14", period_start: "2026-10-14T00:00:00.000Z", amount_minor: 10 });
    expect(rows.at(-1)).toMatchObject({ snapshot_date: "2026-10-15", period_start: "2026-10-01T00:00:00.000Z" });
  });

  const pastSpend = (live: AdapterMetric & { kind: "verified_spend" }, forDate: string): AdapterMetric => ({
    ...live,
    amountMinor: 10,
    forDate,
    timeframe: dayOf(forDate),
  });

  it.each<[string, (live: AdapterMetric & { kind: "verified_spend" }) => AdapterMetric[], string | null]>([
    ["a past day on a later sync", (live) => [pastSpend(live, "2026-10-13")], "2026-09-01T00:00:00.000Z"],
    ["a day before backfillFrom (boundary: 63 days back)", (live) => [pastSpend(live, "2026-08-12")], null],
    ["the day it was read (boundary)", (live) => [pastSpend(live, "2026-10-14")], null],
    [
      "none of the three shapes",
      (live) => [{ ...pastSpend(live, "2026-10-13"), timeframe: { type: "period", start: new Date("2026-10-12T00:00:00.000Z"), end: new Date("2026-10-14T00:00:00.000Z") } }],
      null,
    ],
    ["no live reading of its key", (live) => [{ ...pastSpend(live, "2026-10-13"), metricKey: "fake.spend.other" }], null],
    [
      "a live running total that starts mid-month",
      (live) => [
        { ...live, metricKey: "fake.spend.week", timeframe: { type: "period", start: new Date("2026-10-12T00:00:00.000Z"), end: new Date("2026-10-15T00:00:00.000Z") } },
        { ...pastSpend(live, "2026-10-13"), metricKey: "fake.spend.week" },
      ],
      null,
    ],
    [
      "a live finished billing period",
      (live) => [
        { ...live, metricKey: "fake.spend.invoice", timeframe: { type: "period", start: new Date("2026-09-01T00:00:00.000Z"), end: new Date("2026-10-01T00:00:00.000Z") } },
        { ...pastSpend(live, "2026-10-13"), metricKey: "fake.spend.invoice" },
      ],
      null,
    ],
    ["the same day stated twice", (live) => [pastSpend(live, "2026-10-13"), pastSpend(live, "2026-10-13")], null],
    [
      "a breakdown beside its live total",
      (live) => [
        { ...live, metricKey: "fake.spend.month.compute" },
        { ...pastSpend(live, "2026-10-13"), metricKey: "fake.spend.month.compute" },
      ],
      null,
    ],
    ["a reset time", (live) => [{ ...pastSpend(live, "2026-10-13"), resetsAt: new Date("2026-11-01T00:00:00.000Z") }], null],
    [
      "an allowance",
      (live) => [
        {
          kind: "included_allowance",
          metricKey: "fake.requests.included",
          label: "Requests included in the plan",
          value: 50_000,
          unit: "requests",
          timeframe: { type: "point", at: new Date("2026-10-13T12:00:00.000Z") },
          externalAccountId: live.externalAccountId,
          retrievedAt: live.retrievedAt,
          provenance: live.provenance,
          forDate: "2026-10-13",
        },
      ],
      null,
    ],
  ])("fails the sync as an invalid response and stores nothing for %s", async (_case, extra, firstSyncedAt) => {
    const harness = setup({ accounts: 1, adapter: stating([], extra) });
    for (const account of harness.store.accounts) account.first_synced_at = firstSyncedAt;
    await harness.tick();

    expect(connectionOf(harness).last_error_code).toBe("invalid_response");
    expect(harness.store.snapshots).toEqual([]);
    expect(harness.store.accounts[0]?.first_synced_at).toBe(firstSyncedAt);
  });
});

describe("sync job: events covered from (#724)", () => {
  /**
   * The fake adapter's metrics and events with the cursor and coverage `report` gives for each
   * input, recording the inputs. The fake adapter reads no cursor of this shape, so it gets none.
   */
  function covering(inputs: SyncInput[], report: (input: SyncInput) => Pick<SyncResult, "cursor" | "eventsCoveredFrom">): ProviderAdapter {
    return {
      ...fakeAdapter,
      sync: async (input, ctx) => {
        inputs.push(input);
        const { metrics, events } = await fakeAdapter.sync({ credential: input.credential, externalAccountId: input.externalAccountId }, ctx);
        return { metrics, events, ...report(input) };
      },
    };
  }

  /** A first sync stopped by a page cap keeps its start in the cursor; the next sync reaches it. */
  const catchingUp = (input: SyncInput): Pick<SyncResult, "cursor" | "eventsCoveredFrom"> => {
    if (input.backfillFrom !== undefined) return { cursor: `catching-up:${input.backfillFrom}` };
    const pending = input.cursor?.match(/^catching-up:(.+)$/)?.[1];
    return pending === undefined ? { cursor: "caught-up" } : { cursor: "caught-up", eventsCoveredFrom: pending };
  };

  const coveredLogs = (harness: Harness) => harness.infos.filter((line) => line.event === "sync.events_covered").map((line) => line.fields?.coveredFrom);

  async function syncAgain(harness: Harness) {
    harness.advance(60 * 60_000);
    await harness.store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: harness.connectionId });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
  }

  it("stores the backfill start a first sync reports as covered, with its cursor, and logs it", async () => {
    const harness = setup({ accounts: 1, adapter: covering([], (input) => ({ cursor: "read", ...(input.backfillFrom === undefined ? {} : { eventsCoveredFrom: input.backfillFrom }) })) });
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(harness.store.accounts[0]).toMatchObject({ sync_cursor: "read", events_covered_from: "2026-08-13" });
    expect(coveredLogs(harness)).toEqual(["2026-08-13"]);
  });

  it("keeps events_covered_from null while a backfill cut at a page cap catches up, then stores its start (acceptance)", async () => {
    const inputs: SyncInput[] = [];
    const harness = setup({ accounts: 1, adapter: covering(inputs, catchingUp) });
    await harness.tick();
    expect(harness.store.accounts[0]).toMatchObject({ sync_cursor: "catching-up:2026-08-13", events_covered_from: null });
    expect(coveredLogs(harness)).toEqual([]);

    await syncAgain(harness);
    // The later sync gets no backfillFrom: the cursor carries the first sync's start.
    expect(inputs[1]).toMatchObject({ cursor: "catching-up:2026-08-13" });
    expect(inputs[1] !== undefined && "backfillFrom" in inputs[1]).toBe(false);
    expect(harness.store.accounts[0]).toMatchObject({ sync_cursor: "caught-up", events_covered_from: "2026-08-13" });
    expect(coveredLogs(harness)).toEqual(["2026-08-13"]);
  });

  it("never moves a stored coverage date (boundary: a later sync reports another)", async () => {
    const harness = setup({ accounts: 1, adapter: covering([], () => ({ cursor: "read", eventsCoveredFrom: "2026-09-01" })) });
    for (const account of harness.store.accounts) {
      account.first_synced_at = "2026-08-01T00:00:00.000Z";
      account.events_covered_from = "2026-05-31";
    }
    await harness.tick();
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(harness.store.accounts[0]?.events_covered_from).toBe("2026-05-31");
    expect(coveredLogs(harness)).toEqual([]);
  });

  it("stores a coverage date on the day of the sync itself, as Supabase's retention allows (boundary: today)", async () => {
    const harness = setup({ accounts: 1, adapter: covering([], () => ({ cursor: "read", eventsCoveredFrom: "2026-10-14" })) });
    await harness.tick();
    expect(harness.store.accounts[0]?.events_covered_from).toBe("2026-10-14");
  });

  it.each([
    ["a day after the sync's own (boundary: tomorrow)", "2026-10-15"],
    ["a date that does not exist", "2026-02-30"],
    ["a timestamp instead of a date", "2026-08-13T00:00:00.000Z"],
  ])("fails the sync as an invalid response and stores nothing for %s", async (_case, eventsCoveredFrom) => {
    const harness = setup({ accounts: 1, adapter: covering([], () => ({ cursor: "read", eventsCoveredFrom })) });
    await harness.tick();
    expect(connectionOf(harness).last_error_code).toBe("invalid_response");
    expect(harness.store.snapshots).toEqual([]);
    expect(harness.store.events.filter((event) => event.provider === "fake")).toEqual([]);
    expect(harness.store.accounts[0]).toMatchObject({ sync_cursor: null, first_synced_at: null, events_covered_from: null });
  });
});

/** A claimed `sync` job for the harness's connection, as a tick hands it to the sync. */
function claimedSync(harness: Harness, attempts: number): ClaimedJob {
  return {
    id: crypto.randomUUID(),
    workspace_id: WORKSPACE_ID,
    connection_id: harness.connectionId,
    kind: "sync",
    attempts,
    max_attempts: 5,
    created_at: harness.now().toISOString(),
    dedupe_key: null,
    webhook_delivery_id: null,
  };
}

describe("sync job: the tick's time limit (#760)", () => {
  // A connection whose accounts each take `durationOf(external id)` on the clock, synced by ticks
  // that stop TICK_MAX_DURATION_SECONDS after they start, so the deadline is 105 s in. A request
  // times out after 15 s, as in production (ADAPTER_TIMEOUT_MS): the least time an account needs
  // left to start. The account `failing` names throws on every read.
  function timeLimitSetup(
    accountCount: number,
    durationOf: (externalId: string) => number,
    options: Readonly<{ beforeAccountsMs?: number; failing?: string }> = {},
  ) {
    let clock = new Date("2026-10-14T10:00:00.000Z");
    const now = () => clock;
    const advance = (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    };
    // The work before the first account (the credential, its refresh, the account list) takes
    // beforeAccountsMs.
    class TimedStore extends MemoryJobStore {
      override async listIncludedAccounts(key: ConnectionKey) {
        advance(options.beforeAccountsMs ?? 0);
        return super.listIncludedAccounts(key);
      }
    }
    const store = new TimedStore(now);
    const connection = store.addConnection({
      workspace_id: WORKSPACE_ID,
      provider: "fake",
      display_name: "Fake connection",
      authorized_account_label: "Example team",
    });
    for (let index = 1; index <= accountCount; index += 1) {
      store.addAccount({ workspace_id: WORKSPACE_ID, connection_id: connection.id, external_id: `acct-${String(index).padStart(3, "0")}` });
    }
    store.credentials.set(connection.id, credential("ok"));
    // Every read the adapter was asked for, in order, with when it started and ended, and when each
    // after-sync pass started.
    const reads: Array<{ externalId: string; startedAt: number; endedAt: number }> = [];
    const passStarts: number[] = [];
    const adapter: ProviderAdapter = {
      ...fakeAdapter,
      sync: async ({ externalAccountId }) => {
        const startedAt = clock.getTime();
        advance(durationOf(externalAccountId));
        reads.push({ externalId: externalAccountId, startedAt, endedAt: clock.getTime() });
        if (externalAccountId === options.failing) throw new Error(`${externalAccountId} cannot be read`);
        return { metrics: [], events: [], cursor: `synced:${externalAccountId}` };
      },
    };
    const deps: SyncDeps = {
      store,
      getAdapter: () => adapter,
      loadOAuthClient: () => client,
      createOAuthContext: (oauthClient) => ({ client: oauthClient, fetch: () => Promise.reject(new Error("no network in tests")), now, timeoutMs: 15_000, logger: silent }),
      now,
      random: () => 0.5,
      logError: () => "REF-TEST0000",
      log: silent,
      evaluateAlerts: async () => ({ triggered: 0 }),
      evaluateAchievements: async () => 0,
      addMissingSourceWebhooks: async () => {
        passStarts.push(clock.getTime());
        return 0;
      },
      notifications: () => memoryNotificationDeps(),
    };
    // One tick: it runs whatever its schedule and claims find. Returns the reads it made, the times
    // its after-sync passes started, when the route would have stopped it, and the connection's
    // latest sync job.
    const tick = async () => {
      const stopAt = clock.getTime() + TICK_MAX_DURATION_SECONDS * 1000;
      const before = reads.length;
      const passesBefore = passStarts.length;
      await runTick(deps);
      const made = reads.slice(before);
      const job = store.jobs.filter((row) => row.kind === "sync").at(-1);
      return { reads: made, ids: made.map((read) => read.externalId), passes: passStarts.slice(passesBefore), stopAt, job };
    };
    // One sync of the connection, queued now whether or not it is due, and run by one tick.
    const run = async () => {
      await store.enqueueSync({ workspaceId: WORKSPACE_ID, connectionId: connection.id });
      return tick();
    };
    const accountOf = (externalId: string) => {
      const row = store.accounts.find((account) => account.external_id === externalId);
      if (row === undefined) throw new Error(`no account ${externalId}`);
      return row;
    };
    const connectionRow = () => {
      const row = store.connections.find((candidate) => candidate.id === connection.id);
      if (row === undefined) throw new Error("connection missing");
      return row;
    };
    const allRead = () => store.accounts.every((account) => account.last_synced_at !== null);
    return { now, advance, tick, run, accountOf, connection: connectionRow, allRead };
  }

  it("stops a sync inside the time limit and resumes with the accounts it did not reach: three accounts, the second overruns, the third syncs next run (acceptance: clock test)", async () => {
    // acct-001 takes 20 s. acct-002 starts at 20 s, with 85 s left to the deadline, and overruns:
    // it takes 90 s and ends at 110 s, past the deadline and inside the 120 s stop. acct-003 does
    // not start, and the sync ends as succeeded.
    const durations: Readonly<Record<string, number>> = { "acct-001": 20_000, "acct-002": 90_000 };
    const harness = timeLimitSetup(3, (id) => durations[id] ?? 10_000);

    const first = await harness.run();
    expect(first.ids).toEqual(["acct-001", "acct-002"]);
    expect(first.job?.status).toBe("succeeded");
    expect(harness.accountOf("acct-003").last_synced_at).toBeNull();

    // The next run starts with the account it did not reach.
    const second = await harness.run();
    expect(second.ids[0]).toBe("acct-003");
    expect(harness.accountOf("acct-003").last_synced_at).not.toBeNull();
  });

  it("syncs 60 accounts on a slow adapter across consecutive jobs, every one before any twice (acceptance: 60 accounts on a slow adapter)", async () => {
    // Each account takes 10 s, so a run reads nine: the ninth starts 80 s in, with 25 s left to the
    // deadline, and a tenth would have 15 s, no more than a request's timeout.
    const harness = timeLimitSetup(60, () => 10_000);

    const runs: string[][] = [];
    while (!harness.allRead() && runs.length < 10) runs.push((await harness.run()).ids);

    expect(runs.map((ids) => ids.length)).toEqual([9, 9, 9, 9, 9, 9, 9]);
    expect(new Set(runs.flat().slice(0, 60)).size).toBe(60);
    expect(harness.allRead()).toBe(true);
  });

  it("ends every run as succeeded with no account still reading at the tick's stop, for accounts of 20 seconds each (boundary: accounts slower than a request's timeout)", async () => {
    // The first account starts 2 s into the tick. A sixth would start at 102 s, before the 105 s
    // deadline, and read until 122 s, past the 120 s stop. It does not start: 3 s are left, less
    // than the 20 s each account before it took.
    const harness = timeLimitSetup(25, () => 20_000, { beforeAccountsMs: 2_000 });

    for (let run = 0; run < 5; run += 1) {
      const { reads, stopAt, job } = await harness.run();
      expect(job?.status).toBe("succeeded");
      expect(reads).toHaveLength(5);
      for (const read of reads) expect(read.endedAt).toBeLessThanOrEqual(stopAt);
    }
    expect(harness.allRead()).toBe(true);
  });

  it("reads no account a second time before it has read every account once (invariant: fairness)", async () => {
    // Accounts of 20 s, five a run: five runs read all 25, and the sixth starts the next round with
    // the ones read longest ago, three of them, as it keeps the after-sync pass's budget.
    const harness = timeLimitSetup(25, () => 20_000);

    const reads: string[] = [];
    for (let run = 0; run < 6; run += 1) reads.push(...(await harness.run()).ids);

    expect(new Set(reads.slice(0, 25)).size).toBe(25);
    expect(reads.slice(25)).toEqual(reads.slice(0, 3));
  });

  it("keeps the after-sync pass's budget on a connection too large for one run once every account has been read once, so the pass runs (#760: a connection that never fits in one run)", async () => {
    // Accounts of 20 s. The first round reads five a run and ends each with 5 s left, too little
    // for the pass, while the next tick goes on with the accounts never started. After it, a run
    // reads three: a fourth would start with 45 s left and could end with 25 s, less than the
    // pass's budget. The pass starts with 45 s left.
    const harness = timeLimitSetup(25, () => 20_000);

    const firstRound: Array<{ reads: number; passes: number }> = [];
    for (let run = 0; run < 5; run += 1) {
      const { ids, passes } = await harness.run();
      firstRound.push({ reads: ids.length, passes: passes.length });
    }
    expect(firstRound).toEqual(Array.from({ length: 5 }, () => ({ reads: 5, passes: 0 })));

    for (let run = 0; run < 2; run += 1) {
      const { reads, passes, stopAt, job } = await harness.run();
      const deadline = stopAt - SYNC_DEADLINE_MARGIN_MS;
      expect(job?.status).toBe("succeeded");
      expect(reads).toHaveLength(3);
      for (const read of reads) expect(read.endedAt).toBeLessThanOrEqual(deadline - AFTER_SYNC_BUDGET_MS);
      expect(passes).toHaveLength(1);
      expect(deadline - (passes[0] ?? deadline)).toBeGreaterThanOrEqual(AFTER_SYNC_BUDGET_MS);
    }
  });

  it("reads every account of a connection that fits in one run, keeping no budget for the after-sync pass (boundary: a sync that reads every account)", async () => {
    // Four accounts of 20 s fit in one run and leave 25 s, less than the pass's budget: the run
    // reads all four and leaves the pass to a later sync, even after the first round.
    const harness = timeLimitSetup(4, () => 20_000);
    await harness.run();

    const second = await harness.run();

    expect(second.ids).toHaveLength(4);
    expect(second.passes).toHaveLength(0);
    expect(harness.connection().last_synced_at).toBe(harness.now().toISOString());
  });

  it("reads the other accounts in the same run when one account's read fails every time (#760, #761: an account that never completes holds up no other)", async () => {
    const harness = timeLimitSetup(3, () => 1_000, { failing: "acct-001" });

    // The failure is the account's own (#761): recorded on it, and the sync goes on and succeeds.
    const first = await harness.run();
    expect(first.ids).toEqual(["acct-001", "acct-002", "acct-003"]);
    expect(first.job?.status).toBe("succeeded");
    expect(harness.accountOf("acct-002").last_synced_at).not.toBeNull();
    expect(harness.accountOf("acct-003").last_synced_at).not.toBeNull();
    // Started and never read, with the failure on record under its reference.
    expect(harness.accountOf("acct-001")).toMatchObject({ last_synced_at: null, last_error_code: "internal_error", last_error_reference: "REF-TEST0000" });
    expect(harness.accountOf("acct-001").last_sync_started_at).not.toBeNull();
  });

  it("counts a failed account's time toward the longest account, so the sync still ends inside the deadline (#761, boundary: a failure as slow as a timeout)", async () => {
    // acct-001 fails after 50 s, as a read that times out does. acct-002 starts with 55 s left and
    // takes 10 s. acct-003 would start with 45 s left, less than the 50 s the failure took, so it
    // waits for the next run.
    const harness = timeLimitSetup(3, (id) => (id === "acct-001" ? 50_000 : 10_000), { failing: "acct-001" });

    const first = await harness.run();

    expect(first.ids).toEqual(["acct-001", "acct-002"]);
    expect(first.job?.status).toBe("succeeded");
    expect(harness.accountOf("acct-003").last_sync_started_at).toBeNull();
  });

  it("moves the connection's last synced time to now only on a run that reads every account; a partial run sets the time since which every account has been read (#760)", async () => {
    // Accounts of 40 s, two a run, until they speed up to 1 s.
    let durationMs = 40_000;
    const harness = timeLimitSetup(3, () => durationMs);

    // acct-001 and acct-002: acct-003 was never read, so the connection is not synced as of any time.
    await harness.run();
    expect(harness.connection().last_synced_at).toBeNull();

    // acct-003 and acct-001: every account has been read since acct-002's read in the first run.
    await harness.run();
    expect(harness.connection().last_synced_at).toBe(harness.accountOf("acct-002").last_synced_at);
    expect(harness.connection().last_synced_at).not.toBe(harness.now().toISOString());

    // All three in one run: synced as of now.
    durationMs = 1_000;
    await harness.run();
    expect(harness.connection().last_synced_at).toBe(harness.now().toISOString());
  });

  it("counts a run cut at SYNC_ACCOUNT_LIMIT accounts as partial: the connection is synced as of its oldest account's read (boundary: more included accounts than one sync lists)", async () => {
    // 0.1 s an account, so no run reaches the deadline: only the bound stops one.
    const harness = timeLimitSetup(SYNC_ACCOUNT_LIMIT + 1, () => 100);
    const idOf = (index: number) => `acct-${String(index).padStart(3, "0")}`;

    expect((await harness.run()).ids).toHaveLength(SYNC_ACCOUNT_LIMIT);
    expect(harness.connection().last_synced_at).toBeNull();

    // The account never read comes first, and the one read last in the first run is left out.
    const second = await harness.run();
    expect(second.ids[0]).toBe(idOf(SYNC_ACCOUNT_LIMIT + 1));
    expect(second.ids).not.toContain(idOf(SYNC_ACCOUNT_LIMIT));
    expect(harness.connection().last_synced_at).toBe(harness.accountOf(idOf(SYNC_ACCOUNT_LIMIT)).last_synced_at);
    expect(harness.connection().last_synced_at).not.toBe(harness.now().toISOString());
  });

  it("goes on at the next tick while the first round of reads has accounts it never started, then waits a poll interval (#760)", async () => {
    // Accounts of 20 s, five a run: the first round of 25 takes five ticks, a minute apart.
    const harness = timeLimitSetup(25, () => 20_000);
    const ticks: Array<{ reads: number; endedAt: string; nextSyncAt: string | null }> = [];
    for (let tick = 0; tick < 6; tick += 1) {
      const { ids } = await harness.tick();
      ticks.push({ reads: ids.length, endedAt: harness.now().toISOString(), nextSyncAt: harness.connection().next_sync_at });
      harness.advance(60_000);
    }

    // The sixth tick finds the connection not due.
    expect(ticks.map((tick) => tick.reads)).toEqual([5, 5, 5, 5, 5, 0]);
    // Due again at once while an account was never started, and a poll interval out once none is.
    const [first, second, third, fourth, fifth] = ticks;
    for (const tick of [first, second, third, fourth]) expect(tick?.nextSyncAt).toBe(tick?.endedAt);
    expect(fifth?.nextSyncAt).toBe(new Date(Date.parse(fifth?.endedAt ?? "") + 3_600_000).toISOString());
    // Every account read once: synced as of the round's first read.
    expect(harness.connection().last_synced_at).toBe(harness.accountOf("acct-001").last_synced_at);
  });

  it("writes nothing to the connection when the deadline comes before its first account, so a failure episode stays open (boundary: nothing read)", async () => {
    const harness = setup();
    Object.assign(connectionOf(harness), {
      status: "failed",
      consecutive_failures: 5,
      last_error_code: "rate_limited",
      last_error_reference: "REF-EARLIER",
      last_synced_at: "2026-10-13T10:00:00.000Z",
      next_sync_at: "2026-10-14T09:00:00.000Z",
    });
    const before = { ...connectionOf(harness) };

    // No more time left than one request's timeout, 1 s in this harness.
    const outcome = await runSyncJob(claimedSync(harness, 1), harness.deps, new Date(harness.now().getTime() + 1000));

    expect(outcome).toEqual({ status: "succeeded" });
    expect(connectionOf(harness)).toEqual(before);
    expect(harness.store.accounts.every((account) => account.last_sync_started_at === null)).toBe(true);
    expect(harness.alertCalls).toHaveLength(0);
    expect(harness.achievementCalls).toHaveLength(0);
  });

  it.each([
    { name: "exactly its budget left", leftMs: AFTER_SYNC_BUDGET_MS, passes: 1 },
    { name: "a millisecond less", leftMs: AFTER_SYNC_BUDGET_MS - 1, passes: 0 },
  ])("starts the after-sync pass only while its budget ends by the deadline (boundary: $name)", async ({ leftMs, passes }) => {
    const harness = setup();

    const outcome = await runSyncJob(claimedSync(harness, 1), harness.deps, new Date(harness.now().getTime() + leftMs));

    expect(outcome).toEqual({ status: "succeeded" });
    expect(connectionOf(harness).last_synced_at).toBe(harness.now().toISOString());
    expect(harness.sourceWebhookCalls).toHaveLength(passes);
  });
});

describe("sync job: a connection cut off by the tick (settleSyncOverrun, #760)", () => {
  // A sync whose job's lease expired while it ran: the next tick hands it to settleSyncOverrun.
  it("records lease_expired on the connection and retries while the job has attempts left (acceptance: overrun recorded)", async () => {
    const harness = setup();
    const outcome = await settleSyncOverrun({ job: claimedSync(harness, 1), key: { workspaceId: WORKSPACE_ID, connectionId: harness.connectionId }, deps: harness.deps });

    expect(outcome).toMatchObject({ status: "retry", errorCode: "lease_expired" });
    const connection = connectionOf(harness);
    expect(connection.status).toBe("active");
    expect(connection.last_error_code).toBe("lease_expired");
    expect(connection.consecutive_failures).toBe(1);
    // No episode event yet: the connection is still active and syncing.
    expect(harness.failureEvents()).toHaveLength(0);
  });

  it("fails the connection with one sync_failed event and the hourly retry on the last attempt (acceptance: repeated overruns reach failed)", async () => {
    const harness = setup();
    // Four overruns that record and retry, then a fifth on the final attempt.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const outcome = await settleSyncOverrun({ job: claimedSync(harness, attempt), key: { workspaceId: WORKSPACE_ID, connectionId: harness.connectionId }, deps: harness.deps });
      expect(outcome.status).toBe("retry");
    }
    expect(connectionOf(harness).status).toBe("active");

    const final = await settleSyncOverrun({ job: claimedSync(harness, 5), key: { workspaceId: WORKSPACE_ID, connectionId: harness.connectionId }, deps: harness.deps });
    expect(final).toMatchObject({ status: "failed", errorCode: "lease_expired" });
    const connection = connectionOf(harness);
    expect(connection.status).toBe("failed");
    expect(connection.last_error_code).toBe("lease_expired");
    expect(connection.next_sync_at).toBe(new Date(harness.now().getTime() + BACKOFF_CAP_MS).toISOString());

    const events = harness.failureEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.severity).toBe("warning");
    expect(events[0]?.body).toContain("did not finish within StackDash's time limit");
  });

  it("fails an already failed connection on one overrun and adds no second episode event (boundary: already failed)", async () => {
    const harness = setup();
    Object.assign(connectionOf(harness), { status: "failed", consecutive_failures: 5, last_error_code: "rate_limited" });
    const outcome = await settleSyncOverrun({ job: claimedSync(harness, 1), key: { workspaceId: WORKSPACE_ID, connectionId: harness.connectionId }, deps: harness.deps });
    expect(outcome).toMatchObject({ status: "failed", errorCode: "lease_expired" });
    // A connection already failed gets one attempt per run, so a single overrun fails it again. Its
    // episode's event was written when it first failed, so no second one is added.
    expect(connectionOf(harness).last_error_code).toBe("lease_expired");
    expect(harness.failureEvents()).toHaveLength(0);
  });

  it("leaves a connection that is gone or waiting for the user alone (boundary: needs_attention)", async () => {
    const harness = setup();
    Object.assign(connectionOf(harness), { status: "needs_attention" });
    const outcome = await settleSyncOverrun({ job: claimedSync(harness, 3), key: { workspaceId: WORKSPACE_ID, connectionId: harness.connectionId }, deps: harness.deps });
    expect(outcome).toEqual({ status: "succeeded" });
    expect(connectionOf(harness).last_error_code).toBeNull();
    expect(harness.failureEvents()).toHaveLength(0);
  });
});

describe("sync job: an account that cannot be read (#761)", () => {
  function accountOf(harness: Harness, externalId: string) {
    const row = harness.store.accounts.find((account) => account.external_id === externalId);
    if (row === undefined) throw new Error(`no account ${externalId}`);
    return row;
  }

  // The fake provider, recording each account it is asked to read in order. `failure` returns the
  // error an account's read fails with, or undefined to read it as the fake provider does.
  function recordingAdapter(failure: (externalAccountId: string) => Error | undefined = () => undefined) {
    const reads: string[] = [];
    const adapter: ProviderAdapter = {
      ...fakeAdapter,
      sync: (input, ctx) => {
        reads.push(input.externalAccountId);
        const error = failure(input.externalAccountId);
        return error === undefined ? fakeAdapter.sync(input, ctx) : Promise.reject(error);
      },
    };
    return { adapter, reads };
  }

  // Three accounts, read in order: `failure` returns the error an account's read fails with, or
  // undefined to read nothing new from it.
  function threeAccounts(failure: (externalAccountId: string) => Error | undefined) {
    const reads: string[] = [];
    const adapter: ProviderAdapter = {
      ...fakeAdapter,
      sync: async ({ externalAccountId }) => {
        reads.push(externalAccountId);
        const error = failure(externalAccountId);
        if (error !== undefined) throw error;
        return { metrics: [], events: [], cursor: `synced:${externalAccountId}` };
      },
    };
    const harness = setup({ adapter, random: 0 });
    harness.store.addAccount({ workspace_id: WORKSPACE_ID, connection_id: harness.connectionId, external_id: "fake-acct-3" });
    return { harness, reads };
  }

  it("records the account that cannot be read with a reference and syncs the others (acceptance: the other accounts still sync)", async () => {
    const harness = setup();
    // The fake provider answers 404 for an account it does not have, as a provider does for a
    // deleted project: invalid_response.
    harness.store.addAccount({ workspace_id: WORKSPACE_ID, connection_id: harness.connectionId, external_id: "fake-acct-deleted" });

    await harness.tick();

    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(harness.references).toHaveLength(1);
    expect(accountOf(harness, "fake-acct-deleted")).toMatchObject({
      last_error_code: "invalid_response",
      last_error_reference: harness.references[0],
      last_synced_at: null,
      not_covered_since: null,
    });
    for (const externalId of ["fake-acct-1", "fake-acct-2"]) {
      expect(accountOf(harness, externalId)).toMatchObject({ last_synced_at: "2026-10-14T10:00:00.000Z", last_error_code: null });
    }
    // 2 accounts x 5 metrics, one row per account, metric, and UTC day.
    expect(harness.store.snapshots).toHaveLength(10);
    const connection = connectionOf(harness);
    expect(connection).toMatchObject({ status: "active", consecutive_failures: 0, last_error_code: null, last_error_reference: null });
    expect(harness.failureEvents()).toHaveLength(0);
    // Not synced as of any time while one included account has never been read (#760), and due a
    // poll interval out rather than at once: every account was started.
    expect(connection.last_synced_at).toBeNull();
    expect(connection.next_sync_at).toBe("2026-10-14T11:00:00.000Z");
  });

  it("clears an account's failure once a read of it completes (boundary: recovered account)", async () => {
    let down = true;
    const { adapter } = recordingAdapter((externalAccountId) =>
      down && externalAccountId === "fake-acct-2" ? new ProviderUnavailableError("down for one account") : undefined,
    );
    const harness = setup({ adapter });
    await harness.tick();
    expect(accountOf(harness, "fake-acct-2")).toMatchObject({ last_error_code: "provider_unavailable", last_error_reference: harness.references[0] });

    down = false;
    harness.advance(3_600_000);
    await harness.tick();

    expect(accountOf(harness, "fake-acct-2")).toMatchObject({
      last_error_code: null,
      last_error_reference: null,
      last_synced_at: harness.now().toISOString(),
    });
    expect(connectionOf(harness).last_synced_at).toBe(harness.now().toISOString());
  });

  it("fails the connection with the first account's error when every account's read fails, each failure on record (boundary: every account failed)", async () => {
    const harness = setup({ mode: "unavailable", random: 0 });

    await harness.tick();

    const job = lastSyncJob(harness);
    expect(job).toMatchObject({ status: "queued", attempts: 1, error_code: "provider_unavailable" });
    expect(harness.references).toHaveLength(3);
    const [first, second, connectionReference] = harness.references;
    expect(accountOf(harness, "fake-acct-1")).toMatchObject({ last_error_code: "provider_unavailable", last_error_reference: first });
    expect(accountOf(harness, "fake-acct-2")).toMatchObject({ last_error_code: "provider_unavailable", last_error_reference: second });
    expect(connectionOf(harness)).toMatchObject({
      status: "active",
      consecutive_failures: 1,
      last_error_code: "provider_unavailable",
      last_error_reference: connectionReference,
    });
    expect(job.error_reference).toBe(connectionReference);
  });

  it("stops after two accounts in a row the provider did not answer with none read, and the retry starts with the account it never asked (boundary: a provider outage)", async () => {
    let outage = true;
    const { harness, reads } = threeAccounts((externalAccountId) =>
      outage || externalAccountId !== "fake-acct-3" ? new AdapterTimeoutError("no answer in time") : undefined,
    );

    await harness.tick();

    // The provider's outage, not two accounts' own failures: the third account is never asked, and
    // the connection fails with the first account's error, retried as a sync that read nothing is.
    expect(reads).toEqual(["fake-acct-1", "fake-acct-2"]);
    expect(lastSyncJob(harness)).toMatchObject({ status: "queued", attempts: 1, error_code: "timeout" });
    expect(connectionOf(harness)).toMatchObject({ status: "active", consecutive_failures: 1, last_error_code: "timeout" });
    expect(accountOf(harness, "fake-acct-3").last_sync_started_at).toBeNull();

    // The provider answers again, except for the two accounts it timed out on.
    outage = false;
    harness.advance(60_000);
    await harness.tick();

    // The account never asked goes first; once it is read, the other two failures are their own,
    // recorded on them, and the connection recovers.
    expect(reads).toEqual(["fake-acct-1", "fake-acct-2", "fake-acct-3", "fake-acct-1", "fake-acct-2"]);
    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(connectionOf(harness)).toMatchObject({ status: "active", consecutive_failures: 0, last_error_code: null });
    expect(accountOf(harness, "fake-acct-3")).toMatchObject({ last_synced_at: harness.now().toISOString(), last_error_code: null });
    for (const externalId of ["fake-acct-1", "fake-acct-2"]) expect(accountOf(harness, externalId).last_error_code).toBe("timeout");
  });

  it.each([
    {
      name: "stops at an error answer, then no answer in time (boundary: both are the provider's)",
      failures: [() => new ProviderUnavailableError("503"), () => new AdapterTimeoutError("no answer in time"), undefined],
      asked: 2,
      job: "queued",
    },
    {
      name: "goes on past two with another failure between them (boundary: not in a row)",
      failures: [() => new AdapterTimeoutError("no answer in time"), () => new InvalidResponseError("404"), () => new AdapterTimeoutError("no answer in time")],
      asked: 3,
      job: "queued",
    },
    {
      name: "goes on past two once an account was read (boundary: an account read)",
      failures: [undefined, () => new AdapterTimeoutError("no answer in time"), () => new AdapterTimeoutError("no answer in time")],
      asked: 3,
      job: "succeeded",
    },
  ])("accounts the provider did not answer: $name", async ({ failures, asked, job }) => {
    const order = ["fake-acct-1", "fake-acct-2", "fake-acct-3"];
    const { harness, reads } = threeAccounts((externalAccountId) => failures[order.indexOf(externalAccountId)]?.());

    await harness.tick();

    expect(reads).toEqual(order.slice(0, asked));
    expect(lastSyncJob(harness).status).toBe(job);
  });

  it.each([
    { name: "a revoked credential", error: () => new AuthRevokedError("revoked"), status: "needs_attention", errorCode: "auth_revoked" },
    {
      name: "a missing permission",
      error: () => new PermissionMissingError("refused", ["usage:read"]),
      status: "needs_attention",
      errorCode: "permission_missing",
    },
    { name: "a rate limit", error: () => new RateLimitedError("slow down", 1000), status: "active", errorCode: "rate_limited" },
  ])("stops at $name, which is the whole connection's, reading and marking no other account (boundary: connection-wide error)", async ({ error, status, errorCode }) => {
    const { adapter, reads } = recordingAdapter(() => error());
    const harness = setup({ adapter });

    await harness.tick();

    expect(reads).toEqual(["fake-acct-1"]);
    expect(connectionOf(harness)).toMatchObject({ status, last_error_code: errorCode });
    expect(harness.store.accounts.map((account) => account.last_error_code)).toEqual([null, null]);
  });

  it("marks an account the adapter says the credential does not cover and never asks for it again (acceptance: not retried as internal_error)", async () => {
    const { adapter, reads } = recordingAdapter((externalAccountId) =>
      externalAccountId === "fake-acct-2" ? new AccountNotCoveredError("another team's account") : undefined,
    );
    const harness = setup({ adapter });

    await harness.tick();

    expect(lastSyncJob(harness).status).toBe("succeeded");
    expect(accountOf(harness, "fake-acct-2")).toMatchObject({
      not_covered_since: "2026-10-14T10:00:00.000Z",
      last_error_code: "account_not_covered",
      last_error_reference: harness.references[0],
    });
    // Every account the grant covers was read: synced as of now, and due a poll interval out.
    expect(connectionOf(harness)).toMatchObject({
      status: "active",
      consecutive_failures: 0,
      last_synced_at: "2026-10-14T10:00:00.000Z",
      next_sync_at: "2026-10-14T11:00:00.000Z",
    });

    harness.advance(3_600_000);
    await harness.tick();

    expect(reads).toEqual(["fake-acct-1", "fake-acct-2", "fake-acct-1"]);
    expect(connectionOf(harness).last_synced_at).toBe(harness.now().toISOString());
  });

  it("skips an account a reconnect left not covered, and reads it again once a grant covers it (acceptance: after a reconnect, an account the grant no longer lists is skipped)", async () => {
    const { adapter, reads } = recordingAdapter();
    const harness = setup({ adapter });
    // As mark_accounts_not_covered leaves an account the reconnect's grant did not list.
    accountOf(harness, "fake-acct-2").not_covered_since = "2026-10-14T09:30:00.000Z";

    await harness.tick();

    expect(reads).toEqual(["fake-acct-1"]);
    // Skipped, it neither fails the sync nor holds back the connection's last sync.
    expect(connectionOf(harness)).toMatchObject({ status: "active", last_synced_at: "2026-10-14T10:00:00.000Z" });
    expect(accountOf(harness, "fake-acct-2")).toMatchObject({ last_sync_started_at: null, last_error_code: null });

    // A later reconnect whose grant lists it again clears the mark (completeConnection).
    accountOf(harness, "fake-acct-2").not_covered_since = null;
    harness.advance(3_600_000);
    await harness.tick();

    expect(reads).toEqual(["fake-acct-1", "fake-acct-2", "fake-acct-1"]);
  });

  it("writes the connection when every account it started was found not covered, ending its failure episode (boundary: nothing read)", async () => {
    const { adapter } = recordingAdapter(() => new AccountNotCoveredError("another account's grant"));
    const harness = setup({ adapter, accounts: 1 });
    Object.assign(connectionOf(harness), { status: "failed", consecutive_failures: 5, last_error_code: "internal_error", last_error_reference: "REF-EARLIER" });

    const outcome = await runSyncJob(claimedSync(harness, 1), harness.deps);

    expect(outcome).toEqual({ status: "succeeded" });
    // Nothing is left to read until a reconnect covers the account again.
    expect(connectionOf(harness)).toMatchObject({
      status: "active",
      consecutive_failures: 0,
      last_error_code: null,
      last_synced_at: "2026-10-14T10:00:00.000Z",
    });
    expect(accountOf(harness, "fake-acct-1").not_covered_since).toBe("2026-10-14T10:00:00.000Z");
  });
});
