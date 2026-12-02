import { aggregateDashboard, type CurrencyAmounts } from "@/lib/dashboard/aggregate";
import { toSnapshotRow } from "@/lib/jobs/ingest";
import type { LogFields } from "@/lib/log/logger";
import { AchievementSchema, achievementRuleMetricKey, achievementRuleTypeIds } from "./achievements";
import { eventsCoveredFromProblem } from "./backfill";
import { EventTypeSchema, validateAdapterEvents } from "./events";
import { CurrencySchema, validateAdapterMetrics, type AdapterMetric, type MetricValidationOptions } from "./metrics";
import {
  connectionModes,
  Secret,
  type AdapterCapabilities,
  type BatchValidation,
  type FetchLike,
  type OAuthContext,
  type ProviderAdapter,
  type SyncResult,
  type WebhookOutcome,
} from "./types";

/**
 * Contract harness for provider adapters (docs/adapters.md). It runs an adapter against recorded
 * provider responses with a fixed clock and no network, and checks what the sync runner, the
 * connect screen, and the dashboard rely on, so an adapter's own tests only have to assert its
 * provider-specific mapping. Each check returns a list of problems in plain words, empty when the
 * adapter keeps the contract, so `expect(check(...)).toEqual([])` prints every problem at once.
 * Test support only: nothing in the app imports it.
 */

export type RecordedRequest = Readonly<{
  method: string;
  url: URL;
  headers: Headers;
  body: string | undefined;
  // True when the request carried an abort signal, which is how `fetchJson` applies the timeout.
  hasTimeout: boolean;
}>;

/** One recorded provider answer. `body` is sent as JSON; leave it out for an empty body. */
export type RecordedResponse = Readonly<{
  status?: number;
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
}>;

/**
 * Recorded answers keyed by method, origin, and path (`GET https://api.example.com/v1/accounts`).
 * The query string is not part of the key: a function route reads it from the request.
 */
export type RecordedRoutes = Readonly<
  Record<string, RecordedResponse | ((request: RecordedRequest) => RecordedResponse)>
>;

export type LogEntry = Readonly<{ level: "info" | "warn" | "error"; event: string; fields: LogFields | undefined }>;

export type AdapterHarness = Readonly<{
  ctx: OAuthContext;
  /** Every request the adapter sent, in order. */
  requests: readonly RecordedRequest[];
  /** Requests no recorded route answered. Each got a 404, and each is a contract problem. */
  unmatched: readonly RecordedRequest[];
  /** Everything the adapter logged, in order. */
  logs: readonly LogEntry[];
  /** The OAuth client secret the harness hands the adapter, for request assertions. */
  clientSecret: string;
  /** Every secret the harness hands the adapter: the client secret and each `extra` value. */
  handedSecrets: readonly string[];
}>;

export type HarnessOptions = Readonly<{
  routes: RecordedRoutes;
  now: Date;
  // Replaces HARNESS_CLIENT_ID.
  clientId?: string;
  // Settings beyond the client id and secret, keyed like `OAuthDescriptor.extraEnv` (an app's
  // private key, say). The adapter gets each one as a `Secret`; `checkTraffic` scans for them.
  extra?: Readonly<Record<string, string>>;
  // Replaces HARNESS_TIMEOUT_MS.
  timeoutMs?: number;
}>;

export const HARNESS_CLIENT_ID = "harness-client-id";
const HARNESS_CLIENT_SECRET = "harness-client-value";
const HARNESS_TIMEOUT_MS = 5000;

export function routeKey(method: string, url: URL): string {
  return `${method.toUpperCase()} ${url.origin}${url.pathname}`;
}

function bodyText(body: RequestInit["body"]): string | undefined {
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  return undefined;
}

function respond(answer: RecordedResponse): Response {
  const status = answer.status ?? 200;
  // A 204 or 304 may not carry a body at all.
  const text = answer.body === undefined || status === 204 || status === 304 ? null : JSON.stringify(answer.body);
  return new Response(text, { status, headers: { "Content-Type": "application/json", ...answer.headers } });
}

/**
 * A context for one test: `fetch` answers from `routes` only (never the network), the clock is
 * fixed at `now`, and the logger records. The client secret is synthetic and never sent anywhere.
 */
export function createAdapterHarness(options: HarnessOptions): AdapterHarness {
  const requests: RecordedRequest[] = [];
  const unmatched: RecordedRequest[] = [];
  const logs: LogEntry[] = [];

  const fetch: FetchLike = async (input, init) => {
    const request: RecordedRequest = {
      method: (init?.method ?? "GET").toUpperCase(),
      url: new URL(input),
      headers: new Headers(init?.headers),
      body: bodyText(init?.body),
      hasTimeout: init?.signal instanceof AbortSignal,
    };
    requests.push(request);
    const route = options.routes[routeKey(request.method, request.url)];
    if (route === undefined) {
      unmatched.push(request);
      return respond({ status: 404, body: { error: "no recorded response for this request" } });
    }
    return respond(typeof route === "function" ? route(request) : route);
  };

  const record = (level: LogEntry["level"]) => (event: string, fields?: LogFields) => {
    logs.push({ level, event, fields });
  };

  const extraValues = options.extra ?? {};
  const extra = Object.fromEntries(Object.entries(extraValues).map(([key, value]) => [key, new Secret(value)] as const));

  return {
    ctx: {
      fetch,
      now: () => options.now,
      timeoutMs: options.timeoutMs ?? HARNESS_TIMEOUT_MS,
      logger: { info: record("info"), warn: record("warn"), error: record("error") },
      client: { clientId: options.clientId ?? HARNESS_CLIENT_ID, clientSecret: new Secret(HARNESS_CLIENT_SECRET), extra },
    },
    requests,
    unmatched,
    logs,
    clientSecret: HARNESS_CLIENT_SECRET,
    handedSecrets: [HARNESS_CLIENT_SECRET, ...Object.values(extraValues)],
  };
}

// A provider id is the prefix of every key the adapter owns (`AdapterScopedKeySchema`).
const PROVIDER_ID = /^[a-z][a-z0-9]*$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const MIN_POLL_INTERVAL_SECONDS = 60;
const DAY_MS = 86_400_000;

function blank(value: string): boolean {
  return value.trim().length === 0;
}

/**
 * What the registry, the connect screen, and the dashboard read from the adapter before any sync:
 * its id, the permissions it explains, the data it lists, the event types it declares, the keys it
 * marks as projections or daily totals, and its webhook declaration.
 */
export function checkAdapterDeclaration(adapter: ProviderAdapter<string>): string[] {
  const problems: string[] = [];
  const prefix = `${adapter.id}.`;
  const ownKey = (key: string) => key.startsWith(prefix);

  if (!PROVIDER_ID.test(adapter.id)) problems.push(`id "${adapter.id}" must be lowercase letters and digits`);
  if (blank(adapter.displayName)) problems.push("displayName is empty");

  if (adapter.permissions.length === 0) problems.push("permissions is empty: the connect screen has nothing to show");
  const explained = new Set(adapter.permissions.map((permission) => permission.scope));
  for (const permission of adapter.permissions) {
    if (blank(permission.description)) problems.push(`permission ${permission.scope} has no description`);
    if (permission.access === "full" && blank(permission.fullAccessReason)) {
      problems.push(`permission ${permission.scope} is full access without a fullAccessReason`);
    }
  }
  for (const scope of adapter.oauth.scopes) {
    if (!explained.has(scope)) problems.push(`requested scope ${scope} has no permission entry for the connect screen`);
  }

  if (adapter.dataCollected.length === 0 || adapter.dataCollected.some(blank)) {
    problems.push("dataCollected must list what the adapter reads, one non-empty line each");
  }

  const eventTypeIds = new Set<string>();
  for (const eventType of adapter.eventTypes) {
    const parsed = EventTypeSchema.safeParse(eventType);
    if (!parsed.success) problems.push(`event type ${eventType.id} is invalid: ${parsed.error.issues[0]?.message ?? ""}`);
    if (!ownKey(eventType.id)) problems.push(`event type ${eventType.id} must start with ${prefix}`);
    if (eventTypeIds.has(eventType.id)) problems.push(`event type ${eventType.id} is declared twice`);
    eventTypeIds.add(eventType.id);
  }
  if (adapter.capabilities.events !== adapter.eventTypes.length > 0) {
    problems.push(
      adapter.capabilities.events
        ? "capabilities.events is true but no event types are declared"
        : "event types are declared but capabilities.events is false",
    );
  }

  for (const [field, keys] of [
    ["projectedSpend", adapter.projectedSpend ?? []],
    ["signupDailyTotals", adapter.signupDailyTotals ?? []],
    ["dailyTotals", adapter.dailyTotals ?? []],
  ] as const) {
    for (const key of keys) {
      if (!ownKey(key)) problems.push(`${field} key ${key} must start with ${prefix}`);
    }
  }
  if ((adapter.projectedSpend ?? []).length > 0 && !adapter.capabilities.spending) {
    problems.push("projectedSpend is declared but capabilities.spending is false");
  }
  if (adapter.spendCurrency !== undefined) {
    if (!adapter.capabilities.spending) problems.push("spendCurrency is declared but capabilities.spending is false");
    if (!CurrencySchema.safeParse(adapter.spendCurrency).success) {
      problems.push(`spendCurrency ${adapter.spendCurrency} must be an ISO 4217 code of three uppercase letters`);
    }
  }
  for (const [field, keys] of [
    ["signupDailyTotals", adapter.signupDailyTotals ?? []],
    ["dailyTotals", adapter.dailyTotals ?? []],
  ] as const) {
    if (keys.length > 0 && !adapter.capabilities.usage) problems.push(`${field} is declared but capabilities.usage is false`);
  }
  // A key in both would also count as signups on the dashboard headline (#173).
  const signupTotals = new Set(adapter.signupDailyTotals ?? []);
  for (const key of adapter.dailyTotals ?? []) {
    if (signupTotals.has(key)) problems.push(`dailyTotals key ${key} is also declared in signupDailyTotals`);
  }

  // Achievement ids are stored on every earned row, so each must be the adapter's own and unique,
  // and every rule must read evidence this adapter writes: one of its event types (with or
  // without a category), or one of its metric keys.
  const achievementIds = new Set<string>();
  const dailyTotals = new Set([...signupTotals, ...(adapter.dailyTotals ?? [])]);
  for (const achievement of adapter.achievements ?? []) {
    const label = `achievement ${achievement.id}`;
    if (!ownKey(achievement.id)) problems.push(`${label} must start with ${prefix}`);
    if (achievementIds.has(achievement.id)) problems.push(`${label} is declared twice`);
    achievementIds.add(achievement.id);

    const parsed = AchievementSchema.safeParse(achievement);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) problems.push(`${label} is invalid: ${issue.path.join(".")}: ${issue.message}`);
      continue;
    }
    const { rule } = parsed.data;
    for (const typeId of achievementRuleTypeIds(rule)) {
      if (!eventTypeIds.has(typeId)) problems.push(`${label} reads event type ${typeId}, which the adapter does not declare`);
    }
    const metricKey = achievementRuleMetricKey(rule);
    if (metricKey !== undefined && !ownKey(metricKey)) problems.push(`${label} reads metric ${metricKey}, which must start with ${prefix}`);
    if (rule.kind === "daily_total_threshold" && !dailyTotals.has(rule.metricKey)) {
      problems.push(`${label} sums ${rule.metricKey}, which is not declared in signupDailyTotals or dailyTotals`);
    }
  }

  if (adapter.beta !== undefined && blank(adapter.beta.reason)) problems.push("beta is set without a reason");

  if (!Number.isInteger(adapter.pollIntervalSeconds) || adapter.pollIntervalSeconds < MIN_POLL_INTERVAL_SECONDS) {
    problems.push(`pollIntervalSeconds must be a whole number of at least ${MIN_POLL_INTERVAL_SECONDS}`);
  }

  const { clientIdEnv, clientSecretEnv, extraEnv = {}, optionalExtraKeys = [] } = adapter.oauth;
  const registration = adapter.webhooks?.registration;
  const webhookSecretEnv =
    registration?.kind === "app" ? [registration.secretEnv, ...(registration.testModeSecretEnv === undefined ? [] : [registration.testModeSecretEnv])] : [];
  // A delivery only the test mode secret verifies must name test mode (#481), which only an adapter
  // that records a connection's mode can do.
  if (registration?.kind === "app" && registration.testModeSecretEnv !== undefined && adapter.modeOf === undefined) {
    problems.push("webhooks.registration names a testModeSecretEnv, but the adapter does not declare modeOf");
  }
  for (const name of [clientIdEnv, clientSecretEnv, ...Object.values(extraEnv), ...webhookSecretEnv]) {
    if (!ENV_NAME.test(name)) problems.push(`environment variable name ${name} must be UPPER_SNAKE_CASE`);
    if (name.startsWith("NEXT_PUBLIC_")) problems.push(`${name} would be sent to the browser; drop NEXT_PUBLIC_`);
  }
  for (const key of optionalExtraKeys) {
    if (!Object.hasOwn(extraEnv, key)) problems.push(`optional extra ${key} is not a key of extraEnv`);
  }

  // A webhook only ever delivers timeline events, so declaring one without event types means the
  // deliveries have nothing to map onto. The subscriptions are shown on the provider page and the
  // setup panel, so each is listed once.
  if (adapter.webhooks !== undefined) {
    const { subscriptions } = adapter.webhooks;
    if (!adapter.capabilities.events) problems.push("webhooks are declared but capabilities.events is false");
    if (subscriptions.length === 0 || subscriptions.some(blank)) {
      problems.push("webhooks.subscriptions must list the provider's event names, one non-empty name each");
    }
    const subscribed = new Set<string>();
    for (const name of subscriptions) {
      if (subscribed.has(name)) problems.push(`webhook subscription ${name} is listed twice`);
      subscribed.add(name);
    }
  }

  // The setup panel shows these steps and permissions as they are (#426): a blank step leaves the
  // user without an instruction, and an extra scope the first consent already asks for would make
  // every connection hold the write access automatic setup is supposed to ask for separately.
  if (registration?.kind === "connection") {
    const { manualSteps, removalSteps, automatic } = registration.setup;
    for (const [field, steps] of [
      ["manualSteps", manualSteps],
      ["removalSteps", removalSteps],
    ] as const) {
      if (steps.length === 0 || steps.some(blank)) problems.push(`webhooks.registration.setup.${field} must list the steps, one non-empty step each`);
    }
    // Shown above the sources a disconnect left webhooks in (#534), where no other steps apply.
    if (automatic?.per === "source" && (automatic.removalSteps.length === 0 || automatic.removalSteps.some(blank))) {
      problems.push("webhooks.registration.setup.automatic.removalSteps must list the steps, one non-empty step each");
    }
    const extraScopes = new Set<string>();
    for (const permission of automatic?.extraPermissions ?? []) {
      const label = `automatic webhook setup permission ${permission.scope}`;
      if (blank(permission.description) || blank(permission.fullAccessReason)) problems.push(`${label} needs a description and a fullAccessReason`);
      if (adapter.oauth.scopes.includes(permission.scope)) problems.push(`${label} is already requested by oauth.scopes`);
      if (extraScopes.has(permission.scope)) problems.push(`${label} is listed twice`);
      extraScopes.add(permission.scope);
    }
    if (extraScopes.size > 0) problems.push(...extraScopeRequestProblems(adapter, [...extraScopes]));
    // One webhook per source is listed on the panel by its noun (#428): without one, the copy
    // speaks of a single webhook and the page lists no sources.
    const { sourceNoun } = registration.setup;
    if (automatic?.per === "source" && (sourceNoun === undefined || blank(sourceNoun.one) || blank(sourceNoun.many))) {
      problems.push("webhooks.registration.setup.sourceNoun must name the sources of a per-source automatic setup");
    }
  }

  return problems;
}

// Every value of the authorize URL's query, split the way providers join scopes (space, comma, plus).
function requestedScopes(url: URL): ReadonlySet<string> {
  return new Set([...url.searchParams.values()].flatMap((value) => value.split(/[\s,+]+/)));
}

/**
 * Automatic webhook setup's write scopes are requested exactly when the start route passes them as
 * `extraScopes`: an adapter that ignores them shows the write access consent and gets a read-only
 * grant, and one that always asks for them holds write access on every connection. The client has
 * no `extra` values, so an adapter whose `buildAuthorizeUrl` reads one (Sentry's and Vercel's slug)
 * would throw here; none of the providers planned for automatic setup has `extraEnv`.
 */
function extraScopeRequestProblems(adapter: ProviderAdapter<string>, extraScopes: readonly string[]): string[] {
  const params = {
    client: { clientId: HARNESS_CLIENT_ID, clientSecret: new Secret(HARNESS_CLIENT_SECRET), extra: {} },
    state: "harness-state",
    redirectUri: `https://stackdash.example/api/connections/${adapter.id}/callback`,
    codeChallenge: "harness-code-challenge",
  };
  let without: ReadonlySet<string>;
  let withExtra: ReadonlySet<string>;
  try {
    without = requestedScopes(adapter.buildAuthorizeUrl(params));
    withExtra = requestedScopes(adapter.buildAuthorizeUrl({ ...params, extraScopes }));
  } catch (error) {
    return [`buildAuthorizeUrl threw while checking automatic webhook setup's scopes: ${error instanceof Error ? error.message : String(error)}`];
  }
  return extraScopes.flatMap((scope) => [
    ...(withExtra.has(scope) ? [] : [`automatic webhook setup permission ${scope} is not requested when passed in extraScopes`]),
    ...(without.has(scope) ? [`automatic webhook setup permission ${scope} is requested without extraScopes`] : []),
  ]);
}

// The capability that must be declared for the dashboard to show each metric kind (#269 leaves
// out what a provider never declares).
export const KIND_CAPABILITY: Readonly<Record<AdapterMetric["kind"], keyof AdapterCapabilities>> = {
  usage: "usage",
  verified_spend: "spending",
  estimated_spend: "spending",
  included_allowance: "allowance",
  remaining_allowance: "allowance",
  credit_balance: "credits",
  revenue: "revenue",
  recurring_revenue: "revenue",
};

function batchProblems(label: string, batch: BatchValidation<unknown>): string[] {
  return batch.ok ? [] : batch.issues.map((issue) => `${label}[${issue.index}].${issue.path}: ${issue.message}`);
}

/** What `checkSyncResult` needs besides the result: the metrics' `backfillFrom`, and the clock. */
export type SyncResultCheckOptions = MetricValidationOptions &
  Readonly<{
    /** When the sync ran, so a coverage date after its UTC day is a problem. */
    now?: Date | undefined;
  }>;

/**
 * One `sync` result against the gates the sync runner applies before storing anything
 * (`src/lib/jobs/sync-connection.ts`), plus what the dashboard and achievements assume: every
 * metric kind is a declared capability, a declared projection is estimated spend, and a declared
 * daily total is usage over exactly one whole UTC day. Pass `backfillFrom` for a result of an
 * account's first sync, as the sync runner does (`SyncInput.backfillFrom`): without it, any past
 * day (`AdapterMetric.forDate`) other than a finished day is a problem. Pass `now` to check that
 * `eventsCoveredFrom` is not after the sync's UTC day, as the sync runner does; without it only the
 * date's form is checked.
 */
export function checkSyncResult(
  adapter: ProviderAdapter<string>,
  externalAccountId: string,
  result: SyncResult,
  options: SyncResultCheckOptions = {},
): string[] {
  const problems = [
    ...batchProblems("metrics", validateAdapterMetrics(adapter.id, result.metrics, options)),
    ...batchProblems("events", validateAdapterEvents(adapter.eventTypes, result.events)),
  ];
  if (result.eventsCoveredFrom !== undefined) {
    const problem = eventsCoveredFromProblem(result.eventsCoveredFrom, options.now);
    if (problem !== undefined) problems.push(problem);
    if (!adapter.capabilities.events) problems.push("eventsCoveredFrom is set but capabilities.events is false");
  }

  const items = [
    ...result.metrics.map((item, index) => [`metrics[${index}]`, item.externalAccountId] as const),
    ...result.events.map((item, index) => [`events[${index}]`, item.externalAccountId] as const),
  ];
  for (const [label, account] of items) {
    if (account !== externalAccountId) problems.push(`${label} belongs to account ${account}, not ${externalAccountId}`);
  }

  const projected = new Set(adapter.projectedSpend ?? []);
  const dailyTotals = [
    ["signupDailyTotals", new Set(adapter.signupDailyTotals ?? [])],
    ["dailyTotals", new Set(adapter.dailyTotals ?? [])],
  ] as const;
  result.metrics.forEach((metric, index) => {
    const capability = KIND_CAPABILITY[metric.kind];
    if (!adapter.capabilities[capability]) {
      problems.push(`metrics[${index}] is ${metric.kind} but capabilities.${capability} is false`);
    }
    if (projected.has(metric.metricKey) && metric.kind !== "estimated_spend") {
      problems.push(`metrics[${index}] ${metric.metricKey} is declared in projectedSpend but is ${metric.kind}`);
    }
    // The alert offered at connect sizes its spend rule in the declared currency, and a rule counts
    // spend in its own currency only, so spend in any other would never reach it.
    if (
      adapter.spendCurrency !== undefined &&
      (metric.kind === "verified_spend" || metric.kind === "estimated_spend") &&
      metric.currency !== adapter.spendCurrency
    ) {
      problems.push(`metrics[${index}] is ${metric.kind} in ${metric.currency} but spendCurrency is ${adapter.spendCurrency}`);
    }
    for (const [field, keys] of dailyTotals) {
      if (!keys.has(metric.metricKey)) continue;
      if (metric.kind !== "usage") problems.push(`metrics[${index}] ${metric.metricKey} is declared in ${field} but is ${metric.kind}`);
      // `daily_total_threshold` dates a total by its period's start and falls back to the stored
      // date for any other timeframe, so anything but one whole UTC day would date it wrong.
      const { timeframe } = metric;
      const wholeUtcDay =
        timeframe.type === "period" &&
        timeframe.start.getTime() % DAY_MS === 0 &&
        timeframe.end.getTime() - timeframe.start.getTime() === DAY_MS;
      if (!wholeUtcDay) {
        problems.push(`metrics[${index}] ${metric.metricKey} is declared in ${field} but its timeframe is not one whole UTC day`);
      }
    }
  });

  const requested = new Set([...adapter.oauth.scopes, ...adapter.permissions.map((permission) => permission.scope)]);
  (result.partialErrors ?? []).forEach((partial, index) => {
    for (const scope of partial.missingScopes) {
      if (!requested.has(scope)) {
        problems.push(`partialErrors[${index}] names ${scope}, which the adapter never requests, so reconnecting cannot fix it`);
      }
    }
  });

  return problems;
}

/** One currency's spend as the dashboard shows it, in minor units; `null` where it shows none. */
export type ShownSpend = Readonly<{ currency: string; verifiedMinor: number | null; estimatedMinor: number | null }>;

function shown(amounts: readonly CurrencyAmounts[]): ShownSpend[] {
  return amounts.map(({ currency, verified, estimated }) => ({
    currency,
    verifiedMinor: verified?.amountMinor ?? null,
    estimatedMinor: estimated?.amountMinor ?? null,
  }));
}

/**
 * The spend the dashboard shows after one sync (#605): every metric stored as the sync runner
 * stores it (`toSnapshotRow`), under one active connection holding each account the metrics name,
 * then reduced by `aggregateDashboard` at `now`, the sync's clock, with the adapter's declared
 * projections. `provider` is the connection's card, `totals` the headline. A test pins both to the
 * one total its recorded responses hold, so a breakdown, a shorter window, or a projection counted
 * beside that total fails it.
 *
 * The connection row's provider is the `fake` test provider whatever the adapter's id, so an adapter
 * not registered yet (a copy of the example) is reduced the same way. The dashboard reads a
 * connection's provider only to order and label cards, never to count spend; the spend rules come
 * from the metrics and `adapter.projectedSpend`.
 */
export function dashboardSpendAfterSync(
  adapter: ProviderAdapter<string>,
  metrics: readonly AdapterMetric[],
  now: Date,
): Readonly<{ provider: ShownSpend[]; totals: ShownSpend[] }> {
  const connection = { id: "harness-connection", workspace_id: "harness-workspace" };
  const accountIds = [...new Set(metrics.map((metric) => metric.externalAccountId))];
  const view = aggregateDashboard({
    snapshots: metrics.map((metric) => toSnapshotRow(metric, connection, { id: metric.externalAccountId })),
    connections: [
      {
        id: connection.id,
        provider: "fake",
        display_name: adapter.displayName,
        status: "active",
        last_synced_at: now.toISOString(),
        last_sync_requested_at: null,
        poll_interval_seconds: adapter.pollIntervalSeconds,
        granted_scopes: [...adapter.oauth.scopes],
      },
    ],
    accounts: accountIds.map((id) => ({ id, connection_id: connection.id, display_name: id, project_id: null })),
    projects: [],
    projectedSpend: adapter.projectedSpend ?? [],
    now,
  });
  const [card] = view.byProvider;
  if (card === undefined) throw new Error("the dashboard shows no card for the one connection");
  return { provider: shown(card.spend), totals: shown(view.totals) };
}

/**
 * One parsed webhook delivery against what the delivery job stores (#28): its events pass the same
 * gate as a sync's, every event belongs to the account the delivery names, because that account
 * picks which connections receive it, and an uninstall names an account or an installation and
 * carries a real time, which the job compares with the connection's grant. Only an adapter that
 * declares `installationIdOf` may name an installation, on an uninstall (#480) or on events (#497):
 * without it no connection records one, so the job could never find its connections.
 * A `mode` (#481) needs `modeOf` for the same reason, and must be `"live"` or `"test"`, which the
 * webhook route and the stored outcome also refuse otherwise, so a `parse` that copies an
 * unchecked value fails here rather than with a 422 in production.
 */
export function checkWebhookOutcome(adapter: ProviderAdapter<string>, outcome: WebhookOutcome): string[] {
  if (outcome.kind === "ignored") return blank(outcome.reason) ? ["an ignored delivery has no reason"] : [];
  const problems: string[] = [];
  const checkInstallation = (installationId: string) => {
    if (blank(installationId)) problems.push(`the ${outcome.kind} outcome has no installationId`);
    if (adapter.installationIdOf === undefined) {
      problems.push(`the ${outcome.kind} outcome names an installation, but the adapter does not declare installationIdOf`);
    }
  };
  if (outcome.mode !== undefined) {
    if (adapter.modeOf === undefined) problems.push(`the ${outcome.kind} outcome names a mode, but the adapter does not declare modeOf`);
    if (!connectionModes.some((mode) => mode === outcome.mode)) {
      problems.push(`the ${outcome.kind} outcome names mode ${String(outcome.mode)}, which is not "live" or "test"`);
    }
  }
  if (outcome.kind === "uninstalled") {
    if (outcome.by === "installation") {
      checkInstallation(outcome.installationId);
    } else if (blank(outcome.externalAccountId)) {
      problems.push("the uninstalled outcome has no externalAccountId");
    }
    if (Number.isNaN(outcome.occurredAt.getTime())) problems.push("the uninstalled outcome has an invalid occurredAt");
    return problems;
  }
  if (blank(outcome.externalAccountId)) problems.push(`the ${outcome.kind} outcome has no externalAccountId`);
  if (outcome.installationId !== undefined) checkInstallation(outcome.installationId);
  problems.push(...batchProblems("events", validateAdapterEvents(adapter.eventTypes, outcome.events)));
  outcome.events.forEach((event, index) => {
    if (event.externalAccountId !== outcome.externalAccountId) {
      problems.push(`events[${index}] belongs to account ${event.externalAccountId}, not ${outcome.externalAccountId}`);
    }
  });
  return problems;
}

// Writes an `Error` the way the app's logger does (`redactError`, src/lib/log/redact.ts): its name,
// message, cause, and own fields. `JSON.stringify` alone writes an `Error` as `{}`.
function writtenAsLogged(_key: string, value: unknown): unknown {
  return value instanceof Error ? { ...value, name: value.name, message: value.message, cause: value.cause } : value;
}

/**
 * What the adapter sent and logged during the test: every request answered by a recording, sent
 * over https with a timeout, and no secret (every secret the harness handed the adapter, plus
 * `secrets`, normally the test credential's tokens) in any log line, including inside a logged
 * `Error`.
 */
export function checkTraffic(harness: AdapterHarness, secrets: readonly string[] = []): string[] {
  const problems: string[] = [];
  for (const request of harness.unmatched) {
    problems.push(`${routeKey(request.method, request.url)} has no recorded response`);
  }
  for (const request of harness.requests) {
    const key = routeKey(request.method, request.url);
    if (request.url.protocol !== "https:") problems.push(`${key} is not https`);
    if (!request.hasTimeout) problems.push(`${key} was sent without a timeout; send it through fetchJson`);
  }
  // The line is JSON, where a newline, quote, or backslash inside a string is escaped, so each
  // secret is compared in its escaped form: a multi line private key is found too.
  const needles = [...harness.handedSecrets, ...secrets]
    .filter((value) => value.length > 0)
    .map((value) => JSON.stringify(value).slice(1, -1));
  harness.logs.forEach((entry, index) => {
    const line = JSON.stringify([entry.event, entry.fields ?? {}], writtenAsLogged);
    if (needles.some((needle) => line.includes(needle))) problems.push(`log ${index} (${entry.event}) contains a secret`);
  });
  return problems;
}
