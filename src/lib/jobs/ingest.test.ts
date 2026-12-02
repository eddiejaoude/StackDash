import { describe, expect, it } from "vitest";

import type { ActivityEvent } from "@/lib/adapters/events";
import type { AdapterMetric } from "@/lib/adapters/metrics";

import {
  adapterEventDedupeKey,
  allowanceResetEvents,
  ingestSyncResult,
  toEventRow,
  toSnapshotRow,
  utcDate,
} from "./ingest";
import { MemoryJobStore } from "./memory-store";
import type { EventRow, SnapshotRow } from "./store";

const connection = { id: "conn-1", workspace_id: "ws-1" };
const account = { id: "acct-row-1", display_name: "Example team" };
const retrievedAt = new Date("2026-11-01T00:30:00.000Z");

function allowance(kind: "included_allowance" | "remaining_allowance", resetsAt: Date | undefined): AdapterMetric {
  return {
    kind,
    metricKey: kind === "included_allowance" ? "fake.requests.included" : "fake.requests.remaining",
    label: "Requests included in the plan",
    timeframe: { type: "period", start: new Date("2026-11-01T00:00:00.000Z"), end: new Date("2026-12-01T00:00:00.000Z") },
    value: 50_000,
    unit: "requests",
    externalAccountId: "fake-acct-1",
    retrievedAt,
    provenance: { source: "provider_api" },
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

describe("utcDate", () => {
  it("puts 23:59:59.999 UTC and 00:00:00.000 UTC on different days", () => {
    expect(utcDate(new Date("2026-10-31T23:59:59.999Z"))).toBe("2026-10-31");
    expect(utcDate(new Date("2026-11-01T00:00:00.000Z"))).toBe("2026-11-01");
  });

  it("ignores the London offset (01:00 BST is still the previous UTC day)", () => {
    expect(utcDate(new Date("2026-07-01T00:30:00+01:00"))).toBe("2026-06-30");
  });
});

describe("toSnapshotRow", () => {
  it("maps money metrics to amount and currency with a point timeframe", () => {
    const row = toSnapshotRow(
      {
        kind: "credit_balance",
        metricKey: "fake.credits.balance",
        label: "Credit balance",
        timeframe: { type: "point", at: retrievedAt },
        amountMinor: -250,
        currency: "USD",
        externalAccountId: "fake-acct-1",
        retrievedAt,
        provenance: { source: "provider_api", endpoint: "https://api.example.com/credits" },
      },
      connection,
      account,
    );
    expect(row).toMatchObject({
      amount_minor: -250,
      currency: "USD",
      value: null,
      unit: null,
      point_at: retrievedAt.toISOString(),
      period_start: null,
      period_end: null,
      resets_at: null,
      snapshot_date: "2026-11-01",
      retrieved_at: "2026-11-01T00:30:00.000Z",
      provenance_endpoint: "https://api.example.com/credits",
      pricing_source: null,
      external_account_id: "acct-row-1",
    });
  });

  it("maps recurring revenue to amount and currency, as money, never as a quantity", () => {
    const row = toSnapshotRow(
      {
        kind: "recurring_revenue",
        metricKey: "fake.mrr.usd",
        label: "Monthly recurring revenue (USD)",
        timeframe: { type: "point", at: retrievedAt },
        amountMinor: 0,
        currency: "USD",
        externalAccountId: "fake-acct-1",
        retrievedAt,
        provenance: { source: "provider_api" },
      },
      connection,
      account,
    );
    expect(row).toMatchObject({ kind: "recurring_revenue", amount_minor: 0, currency: "USD", value: null, unit: null });
  });

  it("maps quantity metrics to value and unit with a period timeframe", () => {
    const row = toSnapshotRow(allowance("included_allowance", new Date("2026-12-01T00:00:00.000Z")), connection, account);
    expect(row).toMatchObject({
      value: 50_000,
      unit: "requests",
      amount_minor: null,
      currency: null,
      period_start: "2026-11-01T00:00:00.000Z",
      period_end: "2026-12-01T00:00:00.000Z",
      point_at: null,
      resets_at: "2026-12-01T00:00:00.000Z",
    });
  });

  it("stores a past day under its forDate, keeping when it was read (#706)", () => {
    const live: AdapterMetric = {
      kind: "verified_spend",
      metricKey: "fake.spend.month",
      label: "Spend this month",
      timeframe: { type: "period", start: new Date("2026-10-31T00:00:00.000Z"), end: new Date("2026-11-01T00:00:00.000Z") },
      amountMinor: 120,
      currency: "USD",
      externalAccountId: "fake-acct-1",
      retrievedAt,
      provenance: { source: "provider_api" },
    };
    expect(toSnapshotRow({ ...live, forDate: "2026-10-31" }, connection, account)).toMatchObject({
      snapshot_date: "2026-10-31",
      retrieved_at: "2026-11-01T00:30:00.000Z",
      period_start: "2026-10-31T00:00:00.000Z",
      period_end: "2026-11-01T00:00:00.000Z",
    });
    // The same metric without a forDate is stored on the day it was read (boundary).
    expect(toSnapshotRow(live, connection, account).snapshot_date).toBe("2026-11-01");
  });
});

describe("allowanceResetEvents", () => {
  const next = new Date("2026-12-01T00:00:00.000Z");

  it("raises one event when the stored reset passed and the new one is later", () => {
    const rows = allowanceResetEvents({
      metrics: [allowance("included_allowance", next), allowance("remaining_allowance", next)],
      previousResets: new Map([
        ["fake.requests.included", "2026-11-01T00:00:00.000Z"],
        ["fake.requests.remaining", "2026-11-01T00:00:00.000Z"],
      ]),
      connection,
      account,
      providerName: "Example provider",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type_id: "stackdash.allowance_reset",
      provider: null,
      occurred_at: "2026-11-01T00:00:00.000Z",
      dedupe_key: "allowance_reset:acct-row-1:fake.requests.included:2026-11-01T00:00:00.000Z",
      title: "Example provider allowance reset for Example team",
    });
  });

  it("raises nothing when the stored reset is still in the future (exactly at retrievedAt counts as passed)", () => {
    const base = { connection, account, providerName: "Example provider" };
    expect(
      allowanceResetEvents({
        ...base,
        metrics: [allowance("included_allowance", next)],
        previousResets: new Map([["fake.requests.included", "2026-11-01T00:30:00.001Z"]]),
      }),
    ).toHaveLength(0);
    expect(
      allowanceResetEvents({
        ...base,
        metrics: [allowance("included_allowance", next)],
        previousResets: new Map([["fake.requests.included", "2026-11-01T00:30:00.000Z"]]),
      }),
    ).toHaveLength(1);
  });

  it("raises nothing without a previous snapshot, a previous reset, or a later new reset", () => {
    const base = { connection, account, providerName: "Example provider" };
    expect(allowanceResetEvents({ ...base, metrics: [allowance("included_allowance", next)], previousResets: new Map() })).toHaveLength(0);
    expect(
      allowanceResetEvents({ ...base, metrics: [allowance("included_allowance", next)], previousResets: new Map([["fake.requests.included", null]]) }),
    ).toHaveLength(0);
    expect(
      allowanceResetEvents({
        ...base,
        metrics: [allowance("included_allowance", new Date("2026-11-01T00:00:00.000Z"))],
        previousResets: new Map([["fake.requests.included", "2026-11-01T00:00:00.000Z"]]),
      }),
    ).toHaveLength(0);
  });

  it("falls back to remaining_allowance when the provider reports no included allowance", () => {
    const rows = allowanceResetEvents({
      metrics: [allowance("remaining_allowance", next)],
      previousResets: new Map([["fake.requests.remaining", "2026-11-01T00:00:00.000Z"]]),
      connection,
      account,
      providerName: "Example provider",
    });
    expect(rows.map((row) => row.dedupe_key)).toEqual([
      "allowance_reset:acct-row-1:fake.requests.remaining:2026-11-01T00:00:00.000Z",
    ]);
  });
});

describe("adapterEventDedupeKey", () => {
  it("prefixes the provider so adapters cannot collide", () => {
    expect(adapterEventDedupeKey("fake", "fake.signup:a:2026-11-01")).toBe("fake:fake.signup:a:2026-11-01");
  });
});

describe("ingestSyncResult events", () => {
  const syncAccount = {
    id: account.id,
    external_id: "fake-acct-1",
    display_name: account.display_name,
    sync_cursor: null,
    first_synced_at: null,
    events_covered_from: null,
    last_error_code: null,
  };

  function failure(body: string | undefined, overrides: Partial<ActivityEvent> = {}): ActivityEvent {
    return {
      typeId: "fake.deployment.failed",
      occurredAt: new Date("2026-11-01T10:00:00.000Z"),
      severity: "critical",
      title: "Production deployment of web failed",
      externalAccountId: "fake-acct-1",
      dedupeKey: "deployment:1:failed",
      url: "https://example.com/deployments/1",
      ...(body === undefined ? {} : { body }),
      ...overrides,
    };
  }

  // What the later write disagrees on besides its body: none of it may reach the stored event.
  const later: Partial<ActivityEvent> = {
    occurredAt: new Date("2026-11-01T10:05:00.000Z"),
    severity: "warning",
    title: "Preview deployment of web failed",
    url: "https://example.com/deployments/1/inspect",
  };

  function ingest(store: MemoryJobStore, events: readonly ActivityEvent[], target = connection): Promise<void> {
    return ingestSyncResult({
      store,
      provider: "fake",
      connection: target,
      account: syncAccount,
      metrics: [],
      events,
      cursor: undefined,
      syncedAt: retrievedAt,
    });
  }

  it.each([
    ["null to value: a stored event without a body takes the later one", undefined, "Error code: BUILD_FAILED", "Error code: BUILD_FAILED"],
    ["value to other value: a stored body is never replaced", "Error code: BUILD_FAILED", "Error code: OTHER", "Error code: BUILD_FAILED"],
    ["value to null: a stored body is never cleared", "Error code: BUILD_FAILED", undefined, "Error code: BUILD_FAILED"],
    ["null to null: a stored event without a body keeps none", undefined, undefined, null],
  ])("%s, and no other column changes (boundary)", async (_case, first, second, stored) => {
    const store = new MemoryJobStore(() => retrievedAt);
    await ingest(store, [failure(first)]);
    // A copy: the store fills its row in place.
    const written = { ...store.events[0] };
    await ingest(store, [failure(second, later)]);

    expect(store.events).toEqual([{ ...written, body: stored }]);
  });

  it("counts a filled in event as nothing new", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    expect(await store.insertEvents([toEventRow(failure(undefined), "fake", connection, account)])).toBe(1);
    expect(await store.insertEvents([toEventRow(failure("Error code: BUILD_FAILED"), "fake", connection, account)])).toBe(0);
    expect(store.events.map((event) => event.body)).toEqual(["Error code: BUILD_FAILED"]);
  });

  it("writes the first row of a key named twice in one batch, body included (boundary)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    await ingest(store, [failure(undefined), failure("Error code: BUILD_FAILED", later)]);

    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({ title: "Production deployment of web failed", body: null });
  });

  it("fills in only the workspace whose event is written (boundary)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const other = { id: "conn-2", workspace_id: "ws-2" };
    await ingest(store, [failure(undefined)]);
    await ingest(store, [failure(undefined)], other);
    await ingest(store, [failure("Error code: BUILD_FAILED")]);

    expect(store.events.map((event) => [event.workspace_id, event.body])).toEqual([
      ["ws-1", "Error code: BUILD_FAILED"],
      ["ws-2", null],
    ]);
  });

  it("writes extra rows in the adapter's batch, once however often the sync is retried (boundary: retry)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const batches: string[][] = [];
    const insert = store.insertEvents.bind(store);
    store.insertEvents = (rows) => {
      batches.push(rows.map((row) => row.dedupe_key));
      return insert(rows);
    };
    const summary: EventRow = {
      workspace_id: connection.workspace_id,
      connection_id: connection.id,
      external_account_id: account.id,
      provider: null,
      type_id: "stackdash.first_sync_summary",
      severity: "info",
      title: "Fake first sync summary for Example team",
      body: "1 deploy since 2026-11-01 (1 failed).",
      url: null,
      occurred_at: retrievedAt.toISOString(),
      dedupe_key: "first_sync_summary:acct-row-1",
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await ingestSyncResult({
        store,
        provider: "fake",
        connection,
        account: syncAccount,
        metrics: [],
        events: [failure(undefined)],
        extraEvents: [summary],
        cursor: undefined,
        syncedAt: retrievedAt,
      });
    }

    const keys = ["fake:deployment:1:failed", "first_sync_summary:acct-row-1"];
    expect(batches).toEqual([keys, keys]);
    expect(store.events.map((event) => event.dedupe_key)).toEqual(keys);
  });

  it("marks the account first synced in the same update as its cursor, and never moves it (#677)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const stored = store.addAccount({ workspace_id: connection.workspace_id, connection_id: connection.id, external_id: "fake-acct-1" });
    const updates: unknown[] = [];
    const update = store.updateAccount.bind(store);
    store.updateAccount = (workspaceId, externalAccountId, patch) => {
      updates.push(patch);
      return update(workspaceId, externalAccountId, patch);
    };
    const sync = (syncedAt: Date, cursor: string | undefined) =>
      ingestSyncResult({
        store,
        provider: "fake",
        connection,
        account: { ...stored },
        metrics: [],
        events: [],
        cursor,
        syncedAt,
      });

    // First sync, nothing found and no cursor: still marked, so no later sync is a first sync.
    await sync(retrievedAt, undefined);
    // A later sync that stores a cursor: the first sync time stays, last sync time moves.
    await sync(new Date("2026-11-01T01:30:00.000Z"), "cursor-1");
    // A later sync with nothing else new: still records when it synced (#760).
    await sync(new Date("2026-11-01T02:30:00.000Z"), "cursor-1");

    expect(updates).toEqual([
      { last_synced_at: retrievedAt.toISOString(), first_synced_at: retrievedAt.toISOString() },
      { last_synced_at: "2026-11-01T01:30:00.000Z", sync_cursor: "cursor-1" },
      { last_synced_at: "2026-11-01T02:30:00.000Z" },
    ]);
    expect(stored).toMatchObject({
      sync_cursor: "cursor-1",
      first_synced_at: retrievedAt.toISOString(),
      last_synced_at: "2026-11-01T02:30:00.000Z",
    });
  });

  it("sets the cursor and the first sync time in one update on a first sync that stores a cursor (#677)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const stored = store.addAccount({ workspace_id: connection.workspace_id, connection_id: connection.id, external_id: "fake-acct-1" });
    const updates: unknown[] = [];
    const update = store.updateAccount.bind(store);
    store.updateAccount = (workspaceId, externalAccountId, patch) => {
      updates.push(patch);
      return update(workspaceId, externalAccountId, patch);
    };

    await ingestSyncResult({
      store,
      provider: "fake",
      connection,
      account: { ...stored },
      metrics: [],
      events: [],
      cursor: "cursor-1",
      syncedAt: retrievedAt,
    });

    expect(updates).toEqual([{ last_synced_at: retrievedAt.toISOString(), sync_cursor: "cursor-1", first_synced_at: retrievedAt.toISOString() }]);
  });

  it("records events_covered_from once, in the update that stores the cursor, and never moves it (#724)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const stored = store.addAccount({ workspace_id: connection.workspace_id, connection_id: connection.id, external_id: "fake-acct-1" });
    const updates: unknown[] = [];
    const update = store.updateAccount.bind(store);
    store.updateAccount = (workspaceId, externalAccountId, patch) => {
      updates.push(patch);
      return update(workspaceId, externalAccountId, patch);
    };
    const sync = (syncedAt: Date, cursor: string, eventsCoveredFrom: string | undefined) =>
      ingestSyncResult({ store, provider: "fake", connection, account: { ...stored }, metrics: [], events: [], cursor, syncedAt, eventsCoveredFrom });

    // A first sync that stopped at a page cap: no coverage yet.
    await sync(retrievedAt, "catching-up", undefined);
    // The sync that caught up reports the first sync's backfill start.
    await sync(new Date("2026-11-01T01:30:00.000Z"), "caught-up", "2026-08-31");
    // A later report, such as a read started again after an unreadable cursor, changes nothing.
    await sync(new Date("2026-11-01T02:30:00.000Z"), "caught-up", "2026-09-01");

    expect(updates).toEqual([
      { last_synced_at: retrievedAt.toISOString(), sync_cursor: "catching-up", first_synced_at: retrievedAt.toISOString() },
      { last_synced_at: "2026-11-01T01:30:00.000Z", sync_cursor: "caught-up", events_covered_from: "2026-08-31" },
      { last_synced_at: "2026-11-01T02:30:00.000Z" },
    ]);
    expect(stored).toMatchObject({ sync_cursor: "caught-up", events_covered_from: "2026-08-31" });
  });

  it("ends a failure the account's last read recorded in the update that marks it synced, and only when one is on record (#761)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const stored = store.addAccount({
      workspace_id: connection.workspace_id,
      connection_id: connection.id,
      external_id: "fake-acct-1",
      first_synced_at: retrievedAt.toISOString(),
      last_error_code: "timeout",
      last_error_reference: "REF-0A1B2C3D",
    });
    const updates: unknown[] = [];
    const update = store.updateAccount.bind(store);
    store.updateAccount = (workspaceId, externalAccountId, patch) => {
      updates.push(patch);
      return update(workspaceId, externalAccountId, patch);
    };
    const sync = (syncedAt: Date) =>
      ingestSyncResult({ store, provider: "fake", connection, account: { ...stored }, metrics: [], events: [], cursor: undefined, syncedAt });

    // The read that completes after a failed one: the failure ends with it, never in a write of its own.
    await sync(new Date("2026-11-01T01:30:00.000Z"));
    // The next read: no failure is on record, so none is cleared (boundary: nothing to clear).
    await sync(new Date("2026-11-01T02:30:00.000Z"));

    expect(updates).toEqual([
      { last_synced_at: "2026-11-01T01:30:00.000Z", last_error_code: null, last_error_reference: null },
      { last_synced_at: "2026-11-01T02:30:00.000Z" },
    ]);
    expect(stored).toMatchObject({ last_synced_at: "2026-11-01T02:30:00.000Z", last_error_code: null, last_error_reference: null });
  });
});

describe("ingestSyncResult: finished days on every sync", () => {
  // An account synced before, so its syncs are later syncs, which state only finished days.
  const syncAccount = {
    id: account.id,
    external_id: "fake-acct-1",
    display_name: account.display_name,
    sync_cursor: null,
    first_synced_at: "2026-10-01T00:00:00.000Z",
    events_covered_from: null,
    last_error_code: null,
  };
  const DAY_MS = 86_400_000;

  // One finished UTC day of spend read at `at`, as GitHub's daily spend per product: over `day`,
  // stored the day after it, which is the live reading when that is the day it was read.
  function finishedDay(day: string, amountMinor: number, at: Date): AdapterMetric {
    const start = new Date(`${day}T00:00:00.000Z`);
    const end = new Date(start.getTime() + DAY_MS);
    return {
      kind: "verified_spend",
      metricKey: "fake.spend.daily",
      label: "Spend for one day",
      timeframe: { type: "period", start, end },
      amountMinor,
      currency: "USD",
      externalAccountId: "fake-acct-1",
      retrievedAt: at,
      provenance: { source: "provider_api" },
      ...(utcDate(end) === utcDate(at) ? {} : { forDate: utcDate(end) }),
    };
  }

  function sync(store: MemoryJobStore, at: Date, amounts: Readonly<Record<string, number>>): Promise<void> {
    return ingestSyncResult({
      store,
      provider: "fake",
      connection,
      account: syncAccount,
      metrics: Object.entries(amounts).map(([day, amountMinor]) => finishedDay(day, amountMinor, at)),
      events: [],
      cursor: undefined,
      syncedAt: at,
    });
  }

  const stored = (store: MemoryJobStore) =>
    store.snapshots.map((row) => [row.snapshot_date, row.period_start, row.amount_minor, row.retrieved_at]).sort();

  it("stores each day on its own date, and a second sync of the same day replaces them (boundary: re-sync)", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const noon = new Date("2026-10-31T12:00:00.000Z");
    const later = new Date("2026-10-31T13:00:00.000Z");
    await sync(store, noon, { "2026-10-28": 100, "2026-10-29": 200, "2026-10-30": 300 });
    await sync(store, later, { "2026-10-28": 100, "2026-10-29": 250, "2026-10-30": 300 });

    expect(stored(store)).toEqual([
      ["2026-10-29", "2026-10-28T00:00:00.000Z", 100, later.toISOString()],
      ["2026-10-30", "2026-10-29T00:00:00.000Z", 250, later.toISOString()],
      ["2026-10-31", "2026-10-30T00:00:00.000Z", 300, later.toISOString()],
    ]);
  });

  it("replaces a day's live row with the next day's reading of the same day", async () => {
    const store = new MemoryJobStore(() => retrievedAt);
    const noon = new Date("2026-10-31T12:00:00.000Z");
    const nextDay = new Date("2026-11-01T00:30:00.000Z");
    await sync(store, noon, { "2026-10-30": 300 });
    // Late usage for the 30th, read the next day beside the 31st, now the live reading.
    await sync(store, nextDay, { "2026-10-30": 320, "2026-10-31": 50 });

    expect(stored(store)).toEqual([
      ["2026-10-31", "2026-10-30T00:00:00.000Z", 320, nextDay.toISOString()],
      ["2026-11-01", "2026-10-31T00:00:00.000Z", 50, nextDay.toISOString()],
    ]);
  });
});

describe("ingestSyncResult: snapshot order (#711)", () => {
  const firstSync = {
    id: account.id,
    external_id: "fake-acct-1",
    display_name: account.display_name,
    sync_cursor: null,
    first_synced_at: null,
    events_covered_from: null,
    last_error_code: null,
  };

  function stars(value: number, forDate?: string): AdapterMetric {
    return {
      kind: "usage",
      metricKey: "fake.stars",
      label: "Stars",
      timeframe: { type: "point", at: retrievedAt },
      value,
      unit: "stars",
      externalAccountId: "fake-acct-1",
      retrievedAt,
      provenance: { source: "provider_api" },
      ...(forDate === undefined ? {} : { forDate }),
    };
  }

  // Commits a first request of two rows, as the Supabase store does with larger ones, then fails request 2.
  class FailingSecondRequest extends MemoryJobStore {
    override async upsertSnapshots(rows: readonly SnapshotRow[]): Promise<void> {
      await super.upsertSnapshots(rows.slice(0, 2));
      throw new Error("canceling statement due to statement timeout");
    }
  }

  it("leaves the live row and the newest past day stored when request 2 fails, whatever order the adapter states", async () => {
    const store = new FailingSecondRequest(() => retrievedAt);
    const metrics = [stars(7, "2026-10-28"), stars(8, "2026-10-29"), stars(9, "2026-10-30"), stars(10, "2026-10-31"), stars(12)];

    await expect(
      ingestSyncResult({ store, provider: "fake", connection, account: firstSync, metrics, events: [], cursor: undefined, syncedAt: retrievedAt }),
    ).rejects.toThrow();

    expect(store.snapshots.map((row) => [row.snapshot_date, row.value]).sort()).toEqual([
      ["2026-10-31", 10],
      ["2026-11-01", 12],
    ]);
  });
});
