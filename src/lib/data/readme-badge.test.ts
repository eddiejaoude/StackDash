import { afterEach, describe, expect, it, vi } from "vitest";

import { log } from "@/lib/log/logger";
import { ACCOUNTS_LIMIT } from "@/lib/public-metrics/supabase-store";
import { fakeSupabase, type Row } from "@/lib/supabase/fake-postgrest";

import { readReadmeBadge } from "./readme-badge";

/*
 * The README badge page's reads (#705) against the fake PostgREST, with the real metric store and
 * engine: which project it targets, which accounts a metric counts and publishing would assign,
 * which metric it can show, and when a count that needs more history can.
 */

vi.mock("server-only", () => ({}));

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date("2026-12-01T09:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const WORKSPACE_ID = "70500000-0000-4000-8000-000000000001";
const WORKSPACE = { id: WORKSPACE_ID, name: "Acme", slug: "acme01", handle: null };

let next = 0;
function id(): string {
  next += 1;
  return `70500000-0000-4000-8000-${String(next).padStart(12, "0")}`;
}

type Tables = Record<string, Row[]>;

function emptyTables(): Tables {
  return { published_metrics: [], projects: [], project_pages: [], external_accounts: [], connections: [], usage_snapshots: [], activity_events: [] };
}

function connection(tables: Tables, provider: string, createdAt: Date, extra: Partial<Record<string, string>> = {}): string {
  const connectionId = id();
  tables.connections?.push({
    id: connectionId,
    workspace_id: WORKSPACE_ID,
    provider,
    status: extra.status ?? "active",
    created_at: createdAt.toISOString(),
    last_synced_at: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
    granted_scopes: [],
  });
  return connectionId;
}

function account(tables: Tables, connectionId: string, displayName: string, projectId: string | null = null): string {
  const accountId = id();
  tables.external_accounts?.push({
    id: accountId,
    workspace_id: WORKSPACE_ID,
    connection_id: connectionId,
    project_id: projectId,
    included: true,
    display_name: displayName,
    kind: "organization",
  });
  return accountId;
}

function stars(tables: Tables, accountId: string, value: number): void {
  const retrievedAt = new Date(NOW.getTime() - 5 * 60_000);
  tables.usage_snapshots?.push({
    id: id(),
    workspace_id: WORKSPACE_ID,
    external_account_id: accountId,
    metric_key: "github.stars.total",
    kind: "usage",
    snapshot_date: retrievedAt.toISOString().slice(0, 10),
    value,
    period_start: null,
    period_end: null,
    resets_at: null,
    retrieved_at: retrievedAt.toISOString(),
  });
}

function deployment(tables: Tables, accountId: string, occurredAt: Date): void {
  tables.activity_events?.push({
    id: id(),
    workspace_id: WORKSPACE_ID,
    external_account_id: accountId,
    type_id: "vercel.deployment.succeeded",
    occurred_at: occurredAt.toISOString(),
  });
}

function project(tables: Tables, name: string): string {
  const projectId = id();
  tables.projects?.push({ id: projectId, workspace_id: WORKSPACE_ID, name });
  return projectId;
}

async function read(tables: Tables) {
  return readReadmeBadge(fakeSupabase(tables).db, WORKSPACE, NOW);
}

describe("readReadmeBadge", () => {
  it("previews GitHub stars in a project to create, named after the workspace, assigning the unassigned account", async () => {
    const tables = emptyTables();
    const accountId = account(tables, connection(tables, "github", new Date("2026-11-01T00:00:00Z")), "example-org");
    stars(tables, accountId, 1204);

    const state = await read(tables);
    if (state.state !== "preview") throw new Error("Expected a preview");
    expect(state.target).toEqual({ projectId: null, name: "Acme", pageEnabled: false });
    expect(state.options.map((option) => option.metricId)).toEqual(["github-stars"]);
    expect(state.chosen).toBe("github-stars");
    const [option] = state.options;
    expect(option?.values[0]).toMatchObject({ status: "available", value: 1204, simulated: false });
    // The only snapshot is today's, so a week ago has no value.
    expect(option?.values[7]).toMatchObject({ status: "unavailable" });
    expect(option?.accounts).toEqual([{ id: accountId, provider: "github", displayName: "example-org", kind: "organization", inProject: false }]);
    expect(option?.assignIds).toEqual([accountId]);
    expect(option?.alsoChanges).toEqual([]);
    expect(state.blocked.map((blocked) => [blocked.metricId, blocked.reason])).toEqual([
      ["vercel-deployments-30d", "not_connected"],
      ["supabase-signups-30d", "not_connected"],
      ["resend-emails-month", "not_connected"],
    ]);
    expect(state.elsewhere).toEqual({ counts: [], complete: true });
  });

  it("reuses the project named like the workspace, ignoring case but not LIKE wildcards, and never counts another project's account (boundary: name match)", async () => {
    const tables = emptyTables();
    const workspace = { ...WORKSPACE, name: "Acme_web 100%" };
    const decoy = project(tables, "AcmeXweb 100 percent");
    const target = project(tables, "ACME_WEB 100%");
    const github = connection(tables, "github", new Date("2026-11-01T00:00:00Z"));
    const inTarget = account(tables, github, "b-org", target);
    const unassigned = account(tables, github, "a-org");
    const elsewhere = account(tables, github, "other-org", decoy);
    for (const accountId of [inTarget, unassigned, elsewhere]) stars(tables, accountId, 100);
    tables.project_pages?.push({ workspace_id: WORKSPACE_ID, project_id: target, slug: "acme", enabled: true });

    const state = await readReadmeBadge(fakeSupabase(tables).db, workspace, NOW);
    if (state.state !== "preview") throw new Error("Expected a preview");
    expect(state.target).toEqual({ projectId: target, name: "ACME_WEB 100%", pageEnabled: true });
    const [option] = state.options;
    // Two accounts of 100 stars: the other project's account is not counted.
    expect(option?.values[0]).toMatchObject({ status: "available", value: 200 });
    expect(option?.accounts.map((counted) => [counted.displayName, counted.inProject])).toEqual([
      ["a-org", false],
      ["b-org", true],
    ]);
    expect(option?.assignIds).toEqual([unassigned]);
    expect(state.elsewhere).toEqual({ counts: [{ provider: "github", accounts: 1 }], complete: true });
  });

  it("reuses only the project whose name equals a workspace name with `*`, never one `*` matches as any character (boundary: `*` in the name)", async () => {
    const workspace = { ...WORKSPACE, name: "Acme*" };
    const tables = emptyTables();
    // Created first, so it sorts first by id: the read returns it before the exact match.
    const decoy = project(tables, "AcmeX");
    const target = project(tables, "ACME*");
    stars(tables, account(tables, connection(tables, "github", new Date("2026-11-01T00:00:00Z")), "example-org"), 10);

    const both = await readReadmeBadge(fakeSupabase(tables).db, workspace, NOW);
    if (both.state !== "preview") throw new Error("Expected a preview");
    expect(both.target).toEqual({ projectId: target, name: "ACME*", pageEnabled: false });

    tables.projects = (tables.projects ?? []).filter((row) => row.id === decoy);
    const decoyOnly = await readReadmeBadge(fakeSupabase(tables).db, workspace, NOW);
    if (decoyOnly.state !== "preview") throw new Error("Expected a preview");
    expect(decoyOnly.target).toEqual({ projectId: null, name: "Acme*", pageEnabled: false });
  });

  it("names the values the reused project publishes already that the accounts to add change (boundary: other live publications)", async () => {
    const tables = emptyTables();
    const target = project(tables, "Acme");
    const github = connection(tables, "github", new Date("2026-11-01T00:00:00Z"));
    stars(tables, account(tables, github, "example-org"), 10);
    const live = { workspace_id: WORKSPACE_ID, project_id: target, rounding: "exact", delay_days: 0 };
    tables.published_metrics?.push(
      { ...live, id: id(), metric_id: "github-actions-minutes-month", published_at: "2026-11-20T09:00:00Z", revoked_at: null },
      { ...live, id: id(), metric_id: "github-stars-gained-30d", published_at: "2026-11-10T09:00:00Z", revoked_at: null },
      // Counts no GitHub account, so adding one does not change it.
      { ...live, id: id(), metric_id: "vercel-deployments-7d", published_at: "2026-11-11T09:00:00Z", revoked_at: null },
      // No longer public.
      { ...live, id: id(), metric_id: "github-stars-gained-7d", published_at: "2026-11-09T09:00:00Z", revoked_at: "2026-11-12T09:00:00Z" },
    );

    const state = await read(tables);
    if (state.state !== "preview") throw new Error("Expected a preview");
    expect(state.target.projectId).toBe(target);
    expect(state.options[0]?.alsoChanges).toEqual([
      { metricId: "github-stars-gained-30d", label: "GitHub stars gained in 30 days" },
      { metricId: "github-actions-minutes-month", label: "GitHub Actions minutes this month" },
    ]);

    // With every account in the project already, nothing it publishes changes.
    tables.external_accounts = (tables.external_accounts ?? []).map((row) => ({ ...row, project_id: target }));
    const assigned = await read(tables);
    if (assigned.state !== "preview") throw new Error("Expected a preview");
    expect(assigned.options[0]?.assignIds).toEqual([]);
    expect(assigned.options[0]?.alsoChanges).toEqual([]);
  });

  it("falls through to deployments in 30 days without GitHub, counting a zero (boundary: second in the order)", async () => {
    const tables = emptyTables();
    const vercel = account(tables, connection(tables, "vercel", new Date(NOW.getTime() - 40 * DAY_MS)), "acme-team");
    deployment(tables, vercel, new Date(NOW.getTime() - 35 * DAY_MS));

    const state = await read(tables);
    if (state.state !== "preview") throw new Error("Expected a preview");
    expect(state.options.map((option) => option.metricId)).toEqual(["vercel-deployments-30d"]);
    expect(state.chosen).toBe("vercel-deployments-30d");
    expect(state.options[0]?.values[0]).toMatchObject({ status: "available", value: 0 });
  });

  it("says when a count connected today can show, and offers nothing (boundary: not enough history)", async () => {
    const tables = emptyTables();
    const connectedAt = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
    account(tables, connection(tables, "vercel", connectedAt), "acme-team");

    const state = await read(tables);
    if (state.state !== "preview") throw new Error("Expected a preview");
    expect(state.options).toEqual([]);
    expect(state.chosen).toBeNull();
    expect(state.blocked).toContainEqual({
      metricId: "vercel-deployments-30d",
      label: "Deployments in 30 days",
      reason: "not_enough_history",
      canShowFrom: new Date(connectedAt.getTime() + 30 * DAY_MS),
    });
    expect(state.blocked).toContainEqual({ metricId: "github-stars", label: "GitHub stars", reason: "not_connected", canShowFrom: null });
  });

  it("offers nothing past the account bound, saying why for every metric (boundary: one past ACCOUNTS_LIMIT)", async () => {
    const tables = emptyTables();
    const github = connection(tables, "github", new Date("2026-11-01T00:00:00Z"));
    for (let index = 0; index <= ACCOUNTS_LIMIT; index += 1) account(tables, github, `org-${index}`);
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);

    const state = await read(tables);
    if (state.state !== "preview") throw new Error("Expected a preview");
    expect(state.options).toEqual([]);
    expect(state.chosen).toBeNull();
    expect(state.blocked.map((blocked) => blocked.reason)).toEqual(["too_many_accounts", "too_many_accounts", "too_many_accounts", "too_many_accounts"]);
    expect(warn).toHaveBeenCalledExactlyOnceWith("readme_badge.accounts_over_limit", { workspaceId: WORKSPACE_ID, projectId: null });
  });

  it("shows the oldest live badge metric's publication, with its project", async () => {
    const tables = emptyTables();
    const target = project(tables, "Acme web");
    const accountId = account(tables, connection(tables, "github", new Date("2026-11-01T00:00:00Z")), "example-org", target);
    stars(tables, accountId, 1204);
    const live = { workspace_id: WORKSPACE_ID, project_id: target, rounding: "hundreds", delay_days: 0, revoked_at: null };
    tables.published_metrics?.push(
      { ...live, id: id(), metric_id: "github-stars", published_at: "2026-11-20T09:00:00Z" },
      // Not a badge metric, so it never decides the page.
      { ...live, id: id(), metric_id: "stripe-customers-30d", published_at: "2026-11-10T09:00:00Z" },
    );

    const state = await read(tables);
    if (state.state !== "published") throw new Error("Expected the published badge");
    expect(state.project).toEqual({ id: target, name: "Acme web" });
    expect(state.projectPage).toBeNull();
    expect(state.publication).toMatchObject({ metricId: "github-stars", rounding: "hundreds", value: { status: "available", value: 1200, atLeast: true } });
  });
});
