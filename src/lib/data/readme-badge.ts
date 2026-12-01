import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { ProviderId } from "@/lib/adapters/types";
import type { WorkspaceRef } from "@/lib/data/workspaces";
import { log } from "@/lib/log/logger";
import { countsProvider, PUBLIC_METRIC_IDS, publicMetricDefinition, type PublicMetricId, type PublishedMetricRounding } from "@/lib/public-metrics/definitions";
import { computePublicMetrics, historyStart, type PublicMetricStore, type SourceAccount, type UnavailableReason } from "@/lib/public-metrics/engine";
import { projectPagePath } from "@/lib/public-metrics/project-page";
import { computePublishedEngineMetrics, unavailablePublishedEngineMetrics, type PublishedEngineMetric } from "@/lib/public-metrics/published";
import { chooseReadmeBadgeMetric, README_BADGE_METRICS, type ReadmeBadgeChoice, type ReadmeBadgeMetricId } from "@/lib/public-metrics/readme-badge";
import type { ShareProjectPage } from "@/lib/public-metrics/share";
import { AccountBoundError, ACCOUNTS_LIMIT, createSupabaseMetricStore } from "@/lib/public-metrics/supabase-store";
import type { Database } from "@/lib/supabase/database.types";
import { createClient } from "@/lib/supabase/server";

/*
 * The README badge page (#705, plan step 11 of #411): what one confirm would publish, or the badge
 * already published. Reads run as the signed-in member, so row level security limits them to the
 * workspace; the Server Action beside the page calls this again before it publishes, so what it
 * writes is what the owner was shown.
 *
 * The target project, in this order:
 * 1. The project holding the workspace's oldest live publication of a README badge metric: the
 *    page shows that badge.
 * 2. The project named like the workspace, ignoring case.
 * 3. A new project with the workspace's name, created when the badge is published.
 *
 * The preview counts the target's included accounts and the unassigned ones, on connections that
 * are not disconnected (the metric store's rule). An account in another project is never counted
 * or moved: that project scopes its budgets, alert rules, and published values. Assigning accounts
 * to a project that already publishes values counted over its accounts changes those values too,
 * so the preview names them.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** The late timing the preview offers beside the current value (PUBLISHED_METRIC_DELAYS). */
const LATE_DAYS = 7;
// Names are unique per workspace ignoring case, so the name read returns one row, or a few more
// when a `*` in the name stands for any one character (see `namePattern`).
const NAME_MATCHES_LIMIT = 20;

/** Every provider a README badge metric counts, in definition order. */
const BADGE_PROVIDERS: readonly ProviderId[] = [...new Set(README_BADGE_METRICS.flatMap((id) => publicMetricDefinition(id).providers))];

export type ReadmeBadgeAccount = Readonly<{
  id: string;
  provider: ProviderId;
  displayName: string;
  kind: string;
  /** Already in the target project; the others are assigned to it on publish. */
  inProject: boolean;
}>;

/** A metric the target project publishes already, whose value counts the accounts publishing adds. */
export type ReadmeBadgeAlsoChanges = Readonly<{ metricId: PublicMetricId; label: string }>;

/** A metric that can show now, with the accounts its value counts. */
export type ReadmeBadgeOption = ReadmeBadgeChoice &
  Readonly<{
    /** By provider, then name. */
    accounts: readonly ReadmeBadgeAccount[];
    /** The counted accounts with no project yet, which publishing assigns to the target, in id order. */
    assignIds: readonly string[];
    /** The target's live publications that assigning `assignIds` changes, in the order they were published. */
    alsoChanges: readonly ReadmeBadgeAlsoChanges[];
  }>;

/** A metric that cannot show now, why, and for a count that needs more history, from when it can. */
export type ReadmeBadgeBlocked = Readonly<{
  metricId: ReadmeBadgeMetricId;
  label: string;
  reason: UnavailableReason;
  canShowFrom: Date | null;
}>;

/** `projectId` null: the project is created, with `name`, when the badge is published. */
export type ReadmeBadgeTarget = Readonly<{ projectId: string | null; name: string; pageEnabled: boolean }>;

/** Included accounts of the badge's providers that other projects hold, by provider. */
export type AccountsElsewhere = Readonly<{
  counts: readonly Readonly<{ provider: ProviderId; accounts: number }>[];
  /** False when there were more than the read's bound, so each count is a lower bound. */
  complete: boolean;
}>;

export type ReadmeBadgeState =
  | Readonly<{
      state: "published";
      project: Readonly<{ id: string; name: string }>;
      /** The project page while it is on, which the badge then links to. */
      projectPage: ShareProjectPage | null;
      publication: PublishedEngineMetric;
    }>
  | Readonly<{
      state: "preview";
      target: ReadmeBadgeTarget;
      /** The metrics that can show, in README_BADGE_METRICS order. */
      options: readonly ReadmeBadgeOption[];
      /** The one the page preselects (chooseReadmeBadgeMetric), or null when none can show. */
      chosen: ReadmeBadgeMetricId | null;
      /** The metrics that cannot, in the same order. */
      blocked: readonly ReadmeBadgeBlocked[];
      elsewhere: AccountsElsewhere;
    }>;

type Db = SupabaseClient<Database>;
type Workspace = Pick<WorkspaceRef, "id" | "name" | "slug" | "handle">;

/** The README badge page as the signed-in member sees it at `now`. */
export async function loadReadmeBadge(workspace: Workspace, now: Date): Promise<ReadmeBadgeState> {
  return readReadmeBadge(await createClient(), workspace, now);
}

/** `loadReadmeBadge` with the client injected, for tests. */
export async function readReadmeBadge(db: Db, workspace: Workspace, now: Date): Promise<ReadmeBadgeState> {
  // published_metrics_workspace_live_idx: the workspace's rows that are not revoked.
  const live = await db
    .from("published_metrics")
    .select("id, project_id, metric_id, rounding, delay_days, published_at")
    .eq("workspace_id", workspace.id)
    .is("revoked_at", null)
    .in("metric_id", README_BADGE_METRICS)
    .order("published_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);
  if (live.error) throw new Error("Failed to read the published README badge", { cause: live.error });
  const row = live.data[0];
  if (row === undefined || row.metric_id === null) return readPreview(db, workspace, now);
  return readPublished(db, workspace, now, { ...row, metric_id: row.metric_id });
}

type LiveRow = Readonly<{
  id: string;
  project_id: string;
  metric_id: PublicMetricId;
  rounding: PublishedMetricRounding;
  delay_days: number;
  published_at: string;
}>;

async function readPublished(db: Db, workspace: Workspace, now: Date, row: LiveRow): Promise<ReadmeBadgeState> {
  const engineRow = { id: row.id, metricId: row.metric_id, rounding: row.rounding, delayDays: row.delay_days, publishedAt: row.published_at };
  const store = createSupabaseMetricStore(db, workspace.id, { kind: "project", projectId: row.project_id });
  const [project, page, publication] = await Promise.all([
    db.from("projects").select("id, name").eq("workspace_id", workspace.id).eq("id", row.project_id).limit(1),
    db.from("project_pages").select("slug, enabled").eq("workspace_id", workspace.id).eq("project_id", row.project_id).limit(1),
    computePublishedEngineMetrics(store, [engineRow], now).catch((error: unknown) => {
      // The badge reads "too many accounts" here as it does publicly; any other failure is the page's.
      if (!(error instanceof AccountBoundError)) throw error;
      log.warn("readme_badge.accounts_over_limit", { workspaceId: workspace.id, projectId: row.project_id });
      return unavailablePublishedEngineMetrics([engineRow], now, "too_many_accounts");
    }),
  ]);
  if (project.error) throw new Error("Failed to read the README badge's project", { cause: project.error });
  if (page.error) throw new Error("Failed to read the README badge's project page", { cause: page.error });
  const name = project.data[0]?.name;
  const [published] = publication;
  // A live publication's project cannot be gone: deleting a project deletes its publications.
  if (name === undefined || published === undefined) throw new Error("The README badge's project or publication is missing");
  const settings = page.data[0];
  return {
    state: "published",
    project: { id: row.project_id, name },
    projectPage: settings?.enabled === true ? { path: projectPagePath(workspace, settings.slug), projectName: name } : null,
    publication: published,
  };
}

/**
 * A PostgREST `ilike` pattern that matches `name` and nothing else, ignoring case: `%`, `_`, and
 * `\` are escaped. PostgREST reads `*` as `%` and has no escape for it, so a `*` becomes `_`, any
 * one character, and the caller keeps only the rows that equal the name.
 */
function namePattern(name: string): string {
  return name.replace(/[\\%_]/g, (char) => `\\${char}`).replaceAll("*", "_");
}

async function resolveTarget(db: Db, workspace: Workspace): Promise<ReadmeBadgeTarget> {
  const name = workspace.name.trim();
  // projects_workspace_name_key is on (workspace_id, lower(name)); ilike reads the workspace's rows.
  const { data, error } = await db
    .from("projects")
    .select("id, name")
    .eq("workspace_id", workspace.id)
    .ilike("name", namePattern(name))
    .order("id", { ascending: true })
    .limit(NAME_MATCHES_LIMIT);
  if (error) throw new Error("Failed to read the project named after the workspace", { cause: error });
  const lower = name.toLocaleLowerCase("en-US");
  const project = name.includes("*") ? data.find((candidate) => candidate.name.toLocaleLowerCase("en-US") === lower) : data[0];
  if (project === undefined) return { projectId: null, name, pageEnabled: false };

  const page = await db.from("project_pages").select("enabled").eq("workspace_id", workspace.id).eq("project_id", project.id).limit(1);
  if (page.error) throw new Error("Failed to read the project page settings", { cause: page.error });
  return { projectId: project.id, name: project.name, pageEnabled: page.data[0]?.enabled === true };
}

/** A store whose account read runs once, however many computations ask for it. */
function readAccountsOnce(store: PublicMetricStore): PublicMetricStore {
  let accounts: Promise<readonly SourceAccount[]> | null = null;
  return { ...store, accounts: () => (accounts ??= store.accounts()) };
}

async function readPreview(db: Db, workspace: Workspace, now: Date): Promise<ReadmeBadgeState> {
  const target = await resolveTarget(db, workspace);
  const store = readAccountsOnce(createSupabaseMetricStore(db, workspace.id, { kind: "project_or_unassigned", projectId: target.projectId }));

  const [sources, elsewhere, published] = await Promise.all([
    store.accounts().catch((error: unknown) => {
      // Past the bound no number may be computed (#220): every metric says so, and nothing is offered.
      if (!(error instanceof AccountBoundError)) throw error;
      log.warn("readme_badge.accounts_over_limit", { workspaceId: workspace.id, projectId: target.projectId });
      return null;
    }),
    readAccountsElsewhere(db, workspace, target.projectId),
    readTargetPublications(db, workspace, target.projectId),
  ]);
  if (sources === null) {
    const blocked = README_BADGE_METRICS.map((metricId) => ({
      metricId,
      label: publicMetricDefinition(metricId).label,
      reason: "too_many_accounts" as const,
      canShowFrom: null,
    }));
    return { state: "preview", target, options: [], chosen: null, blocked, elsewhere };
  }

  const late = new Date(now.getTime() - LATE_DAYS * DAY_MS);
  const [computed, details] = await Promise.all([
    computePublicMetrics(
      store,
      README_BADGE_METRICS.flatMap((metricId) => [
        { metricId, asOf: now },
        { metricId, asOf: late },
      ]),
    ),
    readAccountDetails(db, workspace, sources),
  ]);

  const options: ReadmeBadgeOption[] = [];
  const blockedRequests: Promise<ReadmeBadgeBlocked>[] = [];
  README_BADGE_METRICS.forEach((metricId, index) => {
    const definition = publicMetricDefinition(metricId);
    const current = computed[index * 2];
    const delayed = computed[index * 2 + 1];
    if (current === undefined || delayed === undefined) throw new Error("computePublicMetrics returned fewer results than requested");
    const { result } = current;
    if (result.status === "unavailable") {
      blockedRequests.push(blockedMetric(store, metricId, result.reason));
      return;
    }
    const accounts = sources
      .filter((source) => countsProvider(definition, source.provider))
      .flatMap((source): ReadmeBadgeAccount[] => {
        const detail = details.get(source.accountId);
        return detail === undefined ? [] : [{ id: source.accountId, provider: source.provider, ...detail }];
      })
      .sort((a, b) => BADGE_PROVIDERS.indexOf(a.provider) - BADGE_PROVIDERS.indexOf(b.provider) || a.displayName.localeCompare(b.displayName, "en-US"));
    const assigned = accounts.filter((account) => !account.inProject);
    options.push({
      metricId,
      label: definition.label,
      unit: definition.unit,
      provenance: definition.provenance,
      values: { 0: result, 7: delayed.result },
      accounts,
      assignIds: assigned.map((account) => account.id).sort(),
      // The target has no live README badge metric here (that would be the published state), so
      // each of these is another metric.
      alsoChanges: published.flatMap((publishedId) => {
        const other = publicMetricDefinition(publishedId);
        return assigned.some((account) => countsProvider(other, account.provider)) ? [{ metricId: publishedId, label: other.label }] : [];
      }),
    });
  });
  const chosen = chooseReadmeBadgeMetric(computed.filter((_, index) => index % 2 === 0));
  return {
    state: "preview",
    target,
    options,
    chosen: README_BADGE_METRICS.find((metricId) => metricId === chosen?.metricId) ?? null,
    blocked: await Promise.all(blockedRequests),
    elsewhere,
  };
}

/** The engine metrics the target publishes now, oldest first; none for a project to create. */
async function readTargetPublications(db: Db, workspace: Workspace, projectId: string | null): Promise<readonly PublicMetricId[]> {
  if (projectId === null) return [];
  // published_metrics_live_metric_key: at most one live row per metric.
  const { data, error } = await db
    .from("published_metrics")
    .select("metric_id")
    .eq("workspace_id", workspace.id)
    .eq("project_id", projectId)
    .is("revoked_at", null)
    .not("metric_id", "is", null)
    .order("published_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(PUBLIC_METRIC_IDS.length);
  if (error) throw new Error("Failed to read what the README badge's project publishes", { cause: error });
  return data.flatMap((row) => (row.metric_id === null ? [] : [row.metric_id]));
}

async function blockedMetric(store: PublicMetricStore, metricId: ReadmeBadgeMetricId, reason: UnavailableReason): Promise<ReadmeBadgeBlocked> {
  const definition = publicMetricDefinition(metricId);
  let canShowFrom: Date | null = null;
  // A count needs stored history covering its whole window (engine.ts), so it can show once its
  // history start is that window old.
  if (reason === "not_enough_history" && definition.windowDays > 0) {
    const start = await historyStart(store, metricId);
    if (start !== null) canShowFrom = new Date(start.getTime() + definition.windowDays * DAY_MS);
  }
  return { metricId, label: definition.label, reason, canShowFrom };
}

/** Names and kinds of the accounts the store read, and whether each is in the target already. */
async function readAccountDetails(
  db: Db,
  workspace: Workspace,
  sources: readonly SourceAccount[],
): Promise<ReadonlyMap<string, Omit<ReadmeBadgeAccount, "id" | "provider">>> {
  if (sources.length === 0) return new Map();
  // At most ACCOUNTS_LIMIT ids: the store refused anything past it.
  const { data, error } = await db
    .from("external_accounts")
    .select("id, display_name, kind, project_id")
    .eq("workspace_id", workspace.id)
    .in(
      "id",
      sources.map((source) => source.accountId),
    )
    .limit(sources.length);
  if (error) throw new Error("Failed to read the README badge's accounts", { cause: error });
  return new Map(data.map((row) => [row.id, { displayName: row.display_name, kind: row.kind, inProject: row.project_id !== null }]));
}

async function readAccountsElsewhere(db: Db, workspace: Workspace, targetId: string | null): Promise<AccountsElsewhere> {
  const assigned = db
    .from("external_accounts")
    .select("connection_id")
    .eq("workspace_id", workspace.id)
    .eq("included", true)
    .not("project_id", "is", null);
  // Served by external_accounts_workspace_project_idx.
  const accounts = await (targetId === null ? assigned : assigned.neq("project_id", targetId)).order("id").limit(ACCOUNTS_LIMIT + 1);
  if (accounts.error) throw new Error("Failed to read accounts in other projects", { cause: accounts.error });
  const read = accounts.data.slice(0, ACCOUNTS_LIMIT);
  const complete = accounts.data.length <= ACCOUNTS_LIMIT;
  if (read.length === 0) return { counts: [], complete };

  const connectionIds = [...new Set(read.map((account) => account.connection_id))];
  const connections = await db
    .from("connections")
    .select("id, provider")
    .eq("workspace_id", workspace.id)
    .in("id", connectionIds)
    .neq("status", "revoked")
    .in("provider", BADGE_PROVIDERS)
    .limit(connectionIds.length);
  if (connections.error) throw new Error("Failed to read the connections of accounts in other projects", { cause: connections.error });
  const providers = new Map(connections.data.map((connection) => [connection.id, connection.provider]));
  const counts = new Map<ProviderId, number>();
  for (const account of read) {
    const provider = providers.get(account.connection_id);
    if (provider !== undefined) counts.set(provider, (counts.get(provider) ?? 0) + 1);
  }
  return {
    counts: BADGE_PROVIDERS.flatMap((provider) => {
      const count = counts.get(provider);
      return count === undefined ? [] : [{ provider, accounts: count }];
    }),
    complete,
  };
}
