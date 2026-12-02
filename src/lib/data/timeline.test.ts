import { describe, expect, it, vi } from "vitest";

import { fakeSupabase, type Row } from "@/lib/supabase/fake-postgrest";
import { ID_FILTER_CHUNK_SIZE, MAX_REQUEST_TARGET_BYTES } from "@/lib/supabase/paging";
import { TIMELINE_PAGE_SIZE, type TimelineCursor } from "@/lib/timeline/query";

import { listTimelineEvents, type TimelineFilters } from "./timeline";

/*
 * The timeline's event list against the fake PostgREST (src/lib/supabase/fake-postgrest.ts), which
 * records each request's target: a project filter resolves to up to 1,000 accounts, read in lists
 * the gateway accepts (#735), and every page must hold what one read of every account would.
 */

const state = vi.hoisted(() => ({ db: null as unknown }));

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => state.db }));

const WORKSPACE = "73500000-0000-4000-8000-000000000001";
const OTHER_WORKSPACE = "73500000-0000-4000-8000-000000000002";
const PROJECT = "73500000-0000-4000-8000-000000000010";
const OTHER_PROJECT = "73500000-0000-4000-8000-000000000011";
const CONNECTION = "73500000-0000-4000-8000-000000000020";
const START = Date.parse("2026-11-01T12:00:00.000Z");
const MINUTE_MS = 60_000;

function uuid(prefix: number, index: number): string {
  return `${String(prefix).padStart(8, "0")}-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function event(id: string, accountId: string, minutesAgo: number, workspaceId = WORKSPACE): Row {
  return {
    id,
    workspace_id: workspaceId,
    type_id: "vercel.deployment.succeeded",
    severity: "info",
    title: `Deployment ${id}`,
    body: null,
    url: null,
    occurred_at: new Date(START - minutesAgo * MINUTE_MS).toISOString(),
    provider: "vercel",
    external_account_id: accountId,
    connection_id: CONNECTION,
    dedupe_key: id,
  };
}

/**
 * `accountCount` accounts in the project, two events each. Accounts a list apart share an instant
 * (event `j` of account `i` is `j * 100 + i % 100` minutes old), and later accounts hold later ids,
 * so the order of a tie is decided by the id across lists. One account of another project and one
 * event of another workspace are never listed.
 */
function workspace(accountCount: number) {
  const accounts = Array.from({ length: accountCount }, (_, index) => uuid(1, index));
  const events = [0, 1].flatMap((nth) => accounts.map((accountId, index) => event(uuid(5, nth * accountCount + index), accountId, nth * 100 + (index % 100))));
  const elsewhere = uuid(2, 0);
  const fake = fakeSupabase({
    external_accounts: [
      ...accounts.map((id, index) => ({
        id,
        workspace_id: WORKSPACE,
        project_id: PROJECT,
        connection_id: CONNECTION,
        display_name: `Account ${index}`,
        created_at: new Date(START + index * MINUTE_MS).toISOString(),
      })),
      { id: elsewhere, workspace_id: WORKSPACE, project_id: OTHER_PROJECT, connection_id: CONNECTION, display_name: "Elsewhere", created_at: new Date(START).toISOString() },
    ],
    connections: [{ id: CONNECTION, workspace_id: WORKSPACE, display_name: "Vercel", granted_scopes: [] }],
    activity_events: [...events, event(uuid(6, 0), elsewhere, 0), event(uuid(6, 1), accounts[0] ?? "", 0, OTHER_WORKSPACE)],
  });
  state.db = fake.db;
  // One read of every account: newest first, then the later id (fixed width text, so text order).
  const key = (row: Row) => `${String(row.occurred_at)}|${String(row.id)}`;
  const expected = events.toSorted((a, b) => (key(a) === key(b) ? 0 : key(a) < key(b) ? 1 : -1)).map((row) => row.id);
  return { expected, requests: fake.requests };
}

function filters(cursor: TimelineCursor | null): TimelineFilters {
  return {
    types: [],
    severities: [],
    from: null,
    to: null,
    timeRange: null,
    search: null,
    hiddenTypeIds: [],
    cursor,
    scope: { providers: [], projects: [PROJECT], accounts: [] },
  };
}

describe("listTimelineEvents of a project's accounts (#735)", () => {
  it.each([
    { name: "one under the list size", accounts: ID_FILTER_CHUNK_SIZE - 1 },
    { name: "exactly the list size", accounts: ID_FILTER_CHUNK_SIZE },
    { name: "one over the list size", accounts: ID_FILTER_CHUNK_SIZE + 1 },
    // The most accounts a project filter resolves to (PROJECT_ACCOUNTS_LIMIT in timeline.ts).
    { name: "1,000 accounts", accounts: 1_000 },
  ])("pages through every event once, in order, in requests the gateway accepts (boundary: $name)", async ({ accounts }) => {
    const { expected, requests } = workspace(accounts);
    const listed: string[] = [];
    let cursor: TimelineCursor | null = null;
    let pages = 0;
    do {
      const page = await listTimelineEvents(WORKSPACE, filters(cursor));
      expect(page.events.length).toBeLessThanOrEqual(TIMELINE_PAGE_SIZE);
      listed.push(...page.events.map((row) => row.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);

    expect(listed).toEqual(expected);
    expect(pages).toBe(Math.ceil(expected.length / TIMELINE_PAGE_SIZE));
    for (const request of requests) expect(request.target.length).toBeLessThanOrEqual(MAX_REQUEST_TARGET_BYTES);
  });

  it("names each event's account and connection from the same request (happy path)", async () => {
    workspace(ID_FILTER_CHUNK_SIZE + 1);
    const page = await listTimelineEvents(WORKSPACE, filters(null));
    expect(page.events[0]).toMatchObject({ id: uuid(5, ID_FILTER_CHUNK_SIZE), accountName: `Account ${ID_FILTER_CHUNK_SIZE}`, connectionName: "Vercel", simulated: false });
  });
});
