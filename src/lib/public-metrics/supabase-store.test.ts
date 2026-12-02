import { afterEach, describe, expect, it, vi } from "vitest";

import { log } from "@/lib/log/logger";
import { fakeSupabase, MAX_ROWS, type Row } from "@/lib/supabase/fake-postgrest";
import { ID_FILTER_CHUNK_SIZE, MAX_REQUEST_TARGET_BYTES } from "@/lib/supabase/paging";

import { computePublicMetrics, SNAPSHOT_READ_MAX_ROWS, type SnapshotPoint, type StoredEvent } from "./engine";
import { MemoryMetricStore } from "./memory-store";
import { AccountBoundError, ACCOUNTS_LIMIT, createSupabaseMetricStore, type MetricStoreScope } from "./supabase-store";
import { computeTrend } from "./trend";

/*
 * The Supabase store against the fake PostgREST (src/lib/supabase/fake-postgrest.ts), which answers
 * at most `max_rows` rows per request and says nothing about the rows it left out (#209). Every
 * result is compared with the in-memory store holding the same rows: the engine's own answer for
 * that data.
 */

const AS_OF = new Date("2026-11-05T12:00:00Z");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WORKSPACE_ID = "20900000-0000-4000-8000-000000000001";
const PROJECT_ID = "20900000-0000-4000-8000-000000000002";
const CONNECTION_ID = "20900000-0000-4000-8000-000000000003";
const STARS = "github.stars.total";

function uuid(prefix: number, index: number): string {
  return `${String(prefix).padStart(8, "0")}-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

/** `accountCount` GitHub accounts of one project, each with a star count per day for `dayCount` days. */
function starWorkspace(accountCount: number, dayCount: number) {
  const accountIds = Array.from({ length: accountCount }, (_, index) => uuid(1, index));
  const points: SnapshotPoint[] = accountIds.flatMap((accountId, index) =>
    Array.from({ length: dayCount }, (_, day): SnapshotPoint => {
      const retrievedAt = new Date(AS_OF.getTime() - day * DAY_MS - HOUR_MS);
      return {
        accountId,
        metricKey: STARS,
        snapshotDate: retrievedAt.toISOString().slice(0, 10),
        value: 5000 + index * 10 - day * (1 + (index % 3)),
        periodStart: null,
        periodEnd: null,
        resetsAt: null,
        retrievedAt,
      };
    }),
  );
  const snapshotRows: Row[] = points.map((point, index) => ({
    id: uuid(2, index),
    workspace_id: WORKSPACE_ID,
    external_account_id: point.accountId,
    metric_key: point.metricKey,
    kind: "usage",
    snapshot_date: point.snapshotDate,
    value: point.value,
    period_start: null,
    period_end: null,
    resets_at: null,
    retrieved_at: point.retrievedAt.toISOString(),
  }));
  const { db, requests } = fakeSupabase({
    external_accounts: accountIds.map((id) => ({ id, connection_id: CONNECTION_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, included: true })),
    connections: [
      {
        id: CONNECTION_ID,
        workspace_id: WORKSPACE_ID,
        provider: "github",
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        last_synced_at: AS_OF.toISOString(),
        granted_scopes: [],
      },
    ],
    usage_snapshots: snapshotRows,
  });
  const store = createSupabaseMetricStore(db, WORKSPACE_ID, { kind: "project", projectId: PROJECT_ID });
  return { store, points, accountIds, requests };
}

/** `count` daily moments ending at AS_OF, oldest first. */
function days(count: number): Date[] {
  return Array.from({ length: count }, (_, index) => new Date(AS_OF.getTime() - (count - 1 - index) * DAY_MS));
}

/** Every row of the workspace in the store's order: newest day first, then by id (account order here). */
function newestFirst(points: readonly SnapshotPoint[]): SnapshotPoint[] {
  return points.toSorted((a, b) => b.snapshotDate.localeCompare(a.snapshotDate));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createSupabaseMetricStore snapshots", () => {
  it("gives a card trend the same numbers as the rows hold when its window has more rows than one request returns (boundary: max_rows)", async () => {
    // 30 accounts over 37 days: 1110 rows, so one request is cut part way through a day.
    const { store, points } = starWorkspace(30, 37);
    expect(points.length).toBeGreaterThan(MAX_ROWS);
    const truth = new MemoryMetricStore(await store.accounts(), points, []);
    const moments = days(7);
    expect(await computeTrend(store, "github-stars-gained-30d", moments)).toEqual(await computeTrend(truth, "github-stars-gained-30d", moments));
  });

  it.each([
    { name: "empty", accounts: 5, days: 0, requests: 1 },
    { name: "one short page", accounts: 10, days: 37, requests: 1 },
    { name: "exactly max_rows", accounts: 25, days: 40, requests: 2 },
    { name: "one row past max_rows", accounts: 7, days: 143, requests: 2 },
    { name: "several pages", accounts: 25, days: 100, requests: 3 },
  ])("returns every row of the window once, newest first, in requests of at most max_rows (boundary: $name)", async ({ accounts, days: dayCount, requests: expected }) => {
    const { store, points, accountIds, requests } = starWorkspace(accounts, dayCount);
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const rows = await store.snapshots({ accountIds, metricKeys: [STARS], fromDate: "2026-01-01", toDate: "2026-11-05" });
    expect(rows).toEqual(newestFirst(points));
    const reads = requests.filter((request) => request.table === "usage_snapshots");
    expect(reads).toHaveLength(expected);
    expect(reads.every((request) => request.limit !== null && request.limit <= MAX_ROWS)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    {
      // 100 accounts over 105 days: 10,500 rows in one list, whose paged read stops at the bound.
      name: "one list past the bound",
      accounts: ID_FILTER_CHUNK_SIZE,
      days: 105,
      requests: SNAPSHOT_READ_MAX_ROWS / MAX_ROWS,
    },
    {
      // 150 accounts over 70 days: 10,500 rows in two lists of accounts (#735). Neither reaches the
      // bound on its own, so each is read whole: 7,000 rows (seven full pages and the empty one that
      // proves the end) and 3,500 rows (four pages); the merge makes the cut.
      name: "two lists cut by their merge",
      accounts: 150,
      days: 70,
      requests: 8 + 4,
    },
  ])("stops at SNAPSHOT_READ_MAX_ROWS, keeps the newest days, and logs the cut (boundary: $name)", async ({ accounts, days: dayCount, requests: expected }) => {
    const { store, points, accountIds, requests } = starWorkspace(accounts, dayCount);
    expect(points.length).toBeGreaterThan(SNAPSHOT_READ_MAX_ROWS);
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const rows = await store.snapshots({ accountIds, metricKeys: [STARS], fromDate: "2026-01-01", toDate: "2026-11-05" });
    expect(rows).toEqual(newestFirst(points).slice(0, SNAPSHOT_READ_MAX_ROWS));
    expect(requests.filter((request) => request.table === "usage_snapshots")).toHaveLength(expected);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "public_metrics.snapshots_truncated",
      expect.objectContaining({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, rows: SNAPSHOT_READ_MAX_ROWS }),
    );
  });

  it("gives no trend point where a window reaches the day the bound cut, and the rows' own number elsewhere (boundary: SNAPSHOT_READ_MAX_ROWS)", async () => {
    // 150 accounts over 70 days: the read stops after 66 whole days and 100 accounts of the next.
    const { store, points } = starWorkspace(150, 70);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const truth = new MemoryMetricStore(await store.accounts(), points, []);
    const moments = days(40);
    const trend = await computeTrend(store, "github-stars-gained-30d", moments);
    const expected = await Promise.all(
      moments.map(async (asOf, index) => {
        // The four oldest moments' 30 day windows start on the cut day or before it.
        if (index < 4) return null;
        const [computed] = await computePublicMetrics(truth, [{ metricId: "github-stars-gained-30d", asOf }]);
        return computed;
      }),
    );
    expect(trend).toEqual(expected);
    expect(trend[4]?.result).toMatchObject({ status: "available" });
  });
});

const PROJECT_SCOPE: MetricStoreScope = { kind: "project", projectId: PROJECT_ID };

/**
 * `accountCount` included GitHub accounts of one project, spread over the first of
 * `connectionCount` connections of the workspace in id order, and one account on the last one.
 */
function accountWorkspace(accountCount: number, connectionCount: number, scope: MetricStoreScope = PROJECT_SCOPE) {
  const connections: Row[] = Array.from({ length: connectionCount }, (_, index) => ({
    id: uuid(3, index),
    workspace_id: WORKSPACE_ID,
    provider: "github",
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
    last_synced_at: AS_OF.toISOString(),
    granted_scopes: [],
  }));
  const accounts: Row[] = Array.from({ length: accountCount }, (_, index) => ({
    id: uuid(1, index),
    // The last account sits on the connection with the highest id, past any first page of them.
    connection_id: uuid(3, index === accountCount - 1 ? connectionCount - 1 : 0),
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    included: true,
  }));
  const { db, requests } = fakeSupabase({ external_accounts: accounts, connections });
  return { store: createSupabaseMetricStore(db, WORKSPACE_ID, scope), requests };
}

describe("createSupabaseMetricStore accounts", () => {
  it.each([
    { name: "one account", accounts: 1, scope: PROJECT_SCOPE },
    { name: "exactly ACCOUNTS_LIMIT", accounts: ACCOUNTS_LIMIT, scope: PROJECT_SCOPE },
    { name: "exactly ACCOUNTS_LIMIT across the workspace", accounts: ACCOUNTS_LIMIT, scope: { kind: "workspace" } as const },
    {
      name: "exactly ACCOUNTS_LIMIT in the project or unassigned",
      accounts: ACCOUNTS_LIMIT,
      scope: { kind: "project_or_unassigned", projectId: PROJECT_ID } as const,
    },
  ])("returns every included account (boundary: $name)", async ({ accounts, scope }) => {
    const { store } = accountWorkspace(accounts, 2, scope);
    const read = await store.accounts();
    expect(read.map((account) => account.accountId)).toEqual(Array.from({ length: accounts }, (_, index) => uuid(1, index)));
  });

  it.each([
    { name: "for a project", scope: PROJECT_SCOPE },
    { name: "across the workspace", scope: { kind: "workspace" } as const },
    { name: "for a project or unassigned", scope: { kind: "project_or_unassigned", projectId: PROJECT_ID } as const },
  ])("refuses to return part of the accounts (boundary: one past ACCOUNTS_LIMIT $name)", async ({ scope }) => {
    const { store, requests } = accountWorkspace(ACCOUNTS_LIMIT + 1, 2, scope);
    const read = store.accounts();
    await expect(read).rejects.toBeInstanceOf(AccountBoundError);
    await expect(read).rejects.toThrow(`Public metrics read at most ${ACCOUNTS_LIMIT} included accounts`);
    // Nothing past the account read: no number can be computed from what it returned.
    expect(requests.map((request) => request.table)).toEqual(["external_accounts"]);
  });

  it("keeps an account whose connection sorts past ACCOUNTS_LIMIT connections of the workspace (boundary: one past the old connection bound)", async () => {
    const { store, requests } = accountWorkspace(3, ACCOUNTS_LIMIT + 1);
    const read = await store.accounts();
    expect(read.map((account) => account.accountId)).toEqual([uuid(1, 0), uuid(1, 1), uuid(1, 2)]);
    // Only the two connections the accounts use are read.
    expect(requests.find((request) => request.table === "connections")?.returned).toBe(2);
  });

  it.each([
    { name: "one under the list size", connections: ID_FILTER_CHUNK_SIZE - 1, lists: 1 },
    { name: "exactly the list size", connections: ID_FILTER_CHUNK_SIZE, lists: 1 },
    { name: "one over the list size", connections: ID_FILTER_CHUNK_SIZE + 1, lists: 2 },
    { name: "ACCOUNTS_LIMIT", connections: ACCOUNTS_LIMIT, lists: 2 },
  ])("reads every account on its own connection in requests the gateway accepts (boundary: $name)", async ({ connections: connectionCount, lists }) => {
    // One account per connection, and the last connection revoked, so its account drops out as in one read.
    const connections: Row[] = Array.from({ length: connectionCount }, (_, index) => ({
      id: uuid(3, index),
      workspace_id: WORKSPACE_ID,
      provider: "github",
      status: index === connectionCount - 1 ? "revoked" : "active",
      created_at: "2026-01-01T00:00:00.000Z",
      last_synced_at: null,
      granted_scopes: [],
    }));
    const accounts: Row[] = Array.from({ length: connectionCount }, (_, index) => ({
      id: uuid(1, index),
      connection_id: uuid(3, index),
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      included: true,
    }));
    const { db, requests } = fakeSupabase({ external_accounts: accounts, connections });
    const read = await createSupabaseMetricStore(db, WORKSPACE_ID, PROJECT_SCOPE).accounts();
    expect(read.map((account) => account.accountId)).toEqual(Array.from({ length: connectionCount - 1 }, (_, index) => uuid(1, index)));

    const connectionReads = requests.filter((request) => request.table === "connections");
    expect(connectionReads).toHaveLength(lists);
    // Each list is an `in.(…)` filter of at most ID_FILTER_CHUNK_SIZE ids, and together they ask for every connection once.
    const idLists = connectionReads.map((request) => request.filters.find(([column]) => column === "id")?.[1].replace(/^in\.\((.*)\)$/, "$1").split(",") ?? []);
    for (const ids of idLists) expect(ids.length).toBeLessThanOrEqual(ID_FILTER_CHUNK_SIZE);
    expect(idLists.flat().sort()).toEqual(Array.from({ length: connectionCount }, (_, index) => uuid(3, index)));
    for (const request of requests) expect(request.target.length).toBeLessThanOrEqual(MAX_REQUEST_TARGET_BYTES);
  });

  it("leaves out an account of a revoked connection (boundary: revoked)", async () => {
    const connections: Row[] = [
      { id: uuid(3, 0), workspace_id: WORKSPACE_ID, provider: "github", status: "active", created_at: "2026-01-01T00:00:00.000Z", last_synced_at: null, granted_scopes: [] },
      { id: uuid(3, 1), workspace_id: WORKSPACE_ID, provider: "github", status: "revoked", created_at: "2026-01-01T00:00:00.000Z", last_synced_at: null, granted_scopes: [] },
    ];
    const accounts: Row[] = [0, 1].map((index) => ({
      id: uuid(1, index),
      connection_id: uuid(3, index),
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      included: true,
    }));
    const { db } = fakeSupabase({ external_accounts: accounts, connections });
    const read = await createSupabaseMetricStore(db, WORKSPACE_ID, PROJECT_SCOPE).accounts();
    expect(read.map((account) => account.accountId)).toEqual([uuid(1, 0)]);
  });

  describe("a project or the accounts with no project (the README badge preview)", () => {
    const OTHER_PROJECT_ID = "20900000-0000-4000-8000-000000000004";
    // One account per case, each on its own active connection, so only the scope decides.
    const cases = [
      { index: 0, project_id: PROJECT_ID, included: true },
      { index: 1, project_id: null, included: true },
      { index: 2, project_id: OTHER_PROJECT_ID, included: true },
      { index: 3, project_id: null, included: false },
      { index: 4, project_id: PROJECT_ID, included: false },
    ];
    function mixedWorkspace() {
      return fakeSupabase({
        external_accounts: cases.map(({ index, project_id, included }) => ({
          id: uuid(1, index),
          connection_id: uuid(3, index),
          workspace_id: WORKSPACE_ID,
          project_id,
          included,
        })),
        connections: cases.map(({ index }) => ({
          id: uuid(3, index),
          workspace_id: WORKSPACE_ID,
          provider: "github",
          status: "active",
          created_at: "2026-01-01T00:00:00.000Z",
          last_synced_at: AS_OF.toISOString(),
          granted_scopes: [],
        })),
      }).db;
    }

    it("reads the project's included accounts and the unassigned ones, never another project's (boundary: three owners)", async () => {
      const read = await createSupabaseMetricStore(mixedWorkspace(), WORKSPACE_ID, { kind: "project_or_unassigned", projectId: PROJECT_ID }).accounts();
      expect(read.map((account) => account.accountId)).toEqual([uuid(1, 0), uuid(1, 1)]);
    });

    it("reads only the unassigned included accounts for a project that does not exist yet (boundary: null project)", async () => {
      const read = await createSupabaseMetricStore(mixedWorkspace(), WORKSPACE_ID, { kind: "project_or_unassigned", projectId: null }).accounts();
      expect(read.map((account) => account.accountId)).toEqual([uuid(1, 1)]);
    });

    it("refuses a project id that is not a uuid, which could add conditions to the filter (boundary: injected filter)", async () => {
      const injected = `${PROJECT_ID},project_id.eq.${OTHER_PROJECT_ID}`;
      const read = createSupabaseMetricStore(mixedWorkspace(), WORKSPACE_ID, { kind: "project_or_unassigned", projectId: injected }).accounts();
      await expect(read).rejects.toThrow("A metric store's project id must be a uuid");
    });
  });
});

const DEPLOYED = "vercel.deployment.succeeded";

/**
 * `accountCount` included accounts of one project, each with a star count on two days and two
 * deployments. The later an account sorts, the older its rows, so the earliest of every read is in
 * the last list of accounts; deployment `j` of account `i` is `j * accountCount + i + 1` hours old,
 * so newest first takes every list's turn before any account's second deployment. Row ids follow
 * the order rows are listed in, as the memory store's event ids do.
 */
function manyAccounts(accountCount: number) {
  const accountIds = Array.from({ length: accountCount }, (_, index) => uuid(1, index));
  const points: SnapshotPoint[] = accountIds.flatMap((accountId, index) =>
    [0, 1].map((day): SnapshotPoint => {
      const retrievedAt = new Date(AS_OF.getTime() - (index + day) * DAY_MS - HOUR_MS);
      return { accountId, metricKey: STARS, snapshotDate: retrievedAt.toISOString().slice(0, 10), value: 100 + index, periodStart: null, periodEnd: null, resetsAt: null, retrievedAt };
    }),
  );
  const events: StoredEvent[] = [0, 1].flatMap((deployment) =>
    accountIds.map((accountId, index) => ({ accountId, typeId: DEPLOYED, occurredAt: new Date(AS_OF.getTime() - (deployment * accountCount + index + 1) * HOUR_MS) })),
  );
  const { db, requests } = fakeSupabase({
    external_accounts: accountIds.map((id) => ({ id, connection_id: CONNECTION_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, included: true })),
    usage_snapshots: points.map((point, index) => ({
      id: uuid(2, index),
      workspace_id: WORKSPACE_ID,
      external_account_id: point.accountId,
      metric_key: point.metricKey,
      kind: "usage",
      snapshot_date: point.snapshotDate,
      value: point.value,
      period_start: null,
      period_end: null,
      resets_at: null,
      retrieved_at: point.retrievedAt.toISOString(),
    })),
    activity_events: events.map((event, index) => ({
      id: uuid(5, index),
      workspace_id: WORKSPACE_ID,
      external_account_id: event.accountId,
      type_id: event.typeId,
      occurred_at: event.occurredAt.toISOString(),
    })),
  });
  return {
    store: createSupabaseMetricStore(db, WORKSPACE_ID, PROJECT_SCOPE),
    // The engine's own answer for the same rows; these reads take their accounts as given.
    truth: new MemoryMetricStore([], points, events),
    points,
    accountIds,
    requests,
  };
}

describe("createSupabaseMetricStore reads of many accounts (#735)", () => {
  it.each([
    { name: "one under the list size", accounts: ID_FILTER_CHUNK_SIZE - 1, lists: 1 },
    { name: "exactly the list size", accounts: ID_FILTER_CHUNK_SIZE, lists: 1 },
    { name: "one over the list size", accounts: ID_FILTER_CHUNK_SIZE + 1, lists: 2 },
    { name: "ACCOUNTS_LIMIT", accounts: ACCOUNTS_LIMIT, lists: 2 },
  ])("answers every read as one read of every account would, in requests the gateway accepts (boundary: $name)", async ({ accounts, lists }) => {
    const { store, truth, points, accountIds, requests } = manyAccounts(accounts);
    const since = new Date(AS_OF.getTime() - accounts * HOUR_MS);

    expect(await store.snapshots({ accountIds, metricKeys: [STARS], fromDate: "2025-01-01", toDate: "2026-11-05" })).toEqual(newestFirst(points));
    expect(await store.earliestSnapshotDate({ accountIds, metricKey: STARS })).toBe(await truth.earliestSnapshotDate({ accountIds, metricKey: STARS }));
    // Every deployment, and a window that leaves each account's older one out.
    for (const from of [new Date(0), since]) {
      expect(await store.countEvents({ accountIds, typeIds: [DEPLOYED], from, to: AS_OF })).toBe(await truth.countEvents({ accountIds, typeIds: [DEPLOYED], from, to: AS_OF }));
    }
    expect(await store.earliestEvent({ accountIds, typeIds: [DEPLOYED] })).toEqual(await truth.earliestEvent({ accountIds, typeIds: [DEPLOYED] }));
    // A limit inside the first list's newest, one past every row, and a lower bound.
    for (const query of [{ limit: 5 }, { limit: accounts * 3 }, { since, limit: 1000 }]) {
      expect(await store.recentEvents({ accountIds, typeIds: [DEPLOYED], before: AS_OF, ...query })).toEqual(
        await truth.recentEvents({ accountIds, typeIds: [DEPLOYED], before: AS_OF, ...query }),
      );
    }
    // Read whole, and cut one row short of every row, which may leave older events out.
    for (const maxRows of [10_000, accounts * 2 - 1]) {
      const expected = await truth.eventsBefore({ accountIds, typeIds: [DEPLOYED], before: AS_OF, maxRows });
      expect(await store.eventsBefore({ accountIds, typeIds: [DEPLOYED], before: AS_OF, maxRows })).toEqual({
        rows: expected.rows.map((event) => ({ ...event, id: uuid(5, Number(event.id)) })),
        complete: expected.complete,
      });
    }

    // Each read asked for the accounts in `lists` lists, and no request outgrew the gateway's limit.
    expect(new Set(requests.map((request) => request.filters.find(([column]) => column === "external_account_id")?.[1])).size).toBe(lists);
    for (const request of requests) expect(request.target.length).toBeLessThanOrEqual(MAX_REQUEST_TARGET_BYTES);
  });
});
