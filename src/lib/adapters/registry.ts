import "server-only";

import { log } from "@/lib/log/logger";
import { eventTypeLabel } from "@/lib/timeline/query";

import { digitaloceanAdapter } from "./digitalocean";
import type { EventType } from "./events";
import { fakeAdapter, FAKE_PROVIDER_ENABLE_ENV } from "./fake";
import { githubAdapter } from "./github";
import { postHogAdapter } from "./posthog";
import { gitlabAdapter } from "./gitlab";
import { railwayAdapter } from "./railway";
import { resendAdapter } from "./resend";
import { polarAdapter } from "./polar";
import { sentryAdapter } from "./sentry";
import { isProviderSimulationEnabled, isSimulatedAdapter, simulatedAdapters } from "./simulated";
import { stripeAdapter } from "./stripe";
import { supabaseAdapter } from "./supabase";
import {
  liveProviderIds,
  Secret,
  type AdapterCapabilities,
  type AdapterContext,
  type FullAccessPermission,
  type LiveProviderId,
  type OAuthClient,
  type OAuthContext,
  type ProviderAdapter,
  type ProviderId,
  type WebhookDescriptor,
} from "./types";
import { vercelAdapter } from "./vercel";

/**
 * The one place that maps a provider id to its adapter: routes, pages, and the sync runner ask the
 * registry and never import an adapter themselves. Adding a provider is still far more than an
 * entry here: the id, its database enum value, names and brand mark, simulated twin, docs,
 * environment variables, landing page, and tests touch 24 files outside the adapter's folder, and
 * a few more when it reports deployments. docs/adapters.md, "Register the provider", lists every
 * one, checked against the GitLab adapter.
 */

const ADAPTER_TIMEOUT_MS = 15_000;

const liveAdapters: Readonly<Record<LiveProviderId, ProviderAdapter>> = {
  vercel: vercelAdapter,
  github: githubAdapter,
  resend: resendAdapter,
  stripe: stripeAdapter,
  supabase: supabaseAdapter,
  digitalocean: digitaloceanAdapter,
  posthog: postHogAdapter,
  polar: polarAdapter,
  sentry: sentryAdapter,
  railway: railwayAdapter,
  gitlab: gitlabAdapter,
};

/** Read on every call, not at module load, so the flag can never be baked into a build. */
export function isFakeProviderEnabled(): boolean {
  return process.env[FAKE_PROVIDER_ENABLE_ENV] === "1";
}

/**
 * The adapter for `id`. The fake provider exists only when STACKDASH_ENABLE_FAKE_PROVIDER is "1";
 * the live providers are replaced by their simulated twins while STACKDASH_SIMULATE_PROVIDERS is.
 */
export function getAdapter(id: ProviderId): ProviderAdapter {
  if (id === "fake") {
    if (!isFakeProviderEnabled()) {
      throw new Error(`The fake provider is disabled; set ${FAKE_PROVIDER_ENABLE_ENV}=1 to use it.`);
    }
    return fakeAdapter;
  }
  return isProviderSimulationEnabled() ? simulatedAdapters[id] : liveAdapters[id];
}

/**
 * True when `provider` is simulated in this process: simulation is on and the provider is live.
 * Only for screens with no connection yet (the catalog, the connect screen, the OAuth callback);
 * an existing connection is labeled from its own marker, `isSimulatedConnection`.
 */
export function isProviderSimulated(provider: ProviderId): boolean {
  return provider !== "fake" && isProviderSimulationEnabled();
}

/** Every provider a person can pick on this instance, in catalog order; the fake one last. */
export function availableProviders(): ProviderAdapter[] {
  const adapters = liveProviderIds.map((id) => getAdapter(id));
  return isFakeProviderEnabled() ? [...adapters, fakeAdapter] : adapters;
}

/**
 * The providers the catalog suggests first (#701, step 4 of #411): a common hosted stack for a solo
 * developer, and the three that #411's decision 1 backfills first. No adapter returns past days yet
 * (#411 step 6b is not built), and Vercel will only on Pro and Enterprise. Misjudging the set costs
 * a change to this constant only.
 */
export const START_HERE_PROVIDERS = ["vercel", "github", "stripe"] as const satisfies readonly LiveProviderId[];

/**
 * `availableProviders` split for the catalog: Start here in START_HERE_PROVIDERS order, then the
 * others in catalog order with the fake one last. Simulated twins keep their live ids, so the
 * groups hold while simulation is on.
 */
export function catalogGroups(): { startHere: ProviderAdapter[]; others: ProviderAdapter[] } {
  const startHereIds: readonly ProviderId[] = START_HERE_PROVIDERS;
  return {
    startHere: START_HERE_PROVIDERS.map((id) => getAdapter(id)),
    others: availableProviders().filter((adapter) => !startHereIds.includes(adapter.id)),
  };
}

/**
 * What adapters declare for figures across providers: every event type, every usage metric that
 * is a daily signup total or another daily total, every estimated spend metric that is a
 * projection, and the providers that report revenue or spend. The fake provider's are included
 * whatever the flag says, because its stored data outlives the flag; simulated twins declare the
 * live adapters' own.
 */
const declaringAdapters: readonly ProviderAdapter[] = [...Object.values(liveAdapters), fakeAdapter];
export const declaredEventTypes: readonly EventType[] = declaringAdapters.flatMap((adapter) => adapter.eventTypes);
export const declaredSignupDailyTotals: readonly string[] = declaringAdapters.flatMap((adapter) => adapter.signupDailyTotals ?? []);
export const declaredDailyTotals: readonly string[] = declaringAdapters.flatMap((adapter) => adapter.dailyTotals ?? []);
export const declaredProjectedSpend: readonly string[] = declaringAdapters.flatMap((adapter) => adapter.projectedSpend ?? []);
export const revenueProviderIds: readonly ProviderId[] = declaringAdapters
  .filter((adapter) => adapter.capabilities.revenue)
  .map((adapter) => adapter.id);
export const spendProviderIds: readonly ProviderId[] = declaringAdapters
  .filter((adapter) => adapter.capabilities.spending)
  .map((adapter) => adapter.id);

// A Map: the key is a stored type id, which may be one no adapter declares any more.
const declaredEventTypeLabels: ReadonlyMap<string, string> = new Map(declaredEventTypes.map((type) => [type.id, type.label]));

/**
 * The adapter's own name for an event type, "Payment succeeded" for `stripe.charge.succeeded`, so
 * every timeline surface names a type the way its events read (#294). A type no adapter declares
 * any more falls back to the name `eventTypeLabel` derives from its id.
 */
export function eventTypeName(typeId: string): string {
  return declaredEventTypeLabels.get(typeId) ?? eventTypeLabel(typeId);
}

/**
 * What the adapter for `provider` declares it reports, whatever the flags say: a simulated twin
 * declares its live adapter's, and stored fake provider data outlives its flag. The dashboard's
 * provider cards leave out what a provider never reports (#269).
 */
export function declaredCapabilities(provider: ProviderId): AdapterCapabilities {
  return provider === "fake" ? fakeAdapter.capabilities : liveAdapters[provider].capabilities;
}

/** The fixed currency `provider`'s spend is reported in (`spendCurrency`), whatever the flags say; null when it has none. */
export function declaredSpendCurrency(provider: ProviderId): string | null {
  return (provider === "fake" ? fakeAdapter.spendCurrency : liveAdapters[provider].spendCurrency) ?? null;
}

/**
 * How a provider's events reach StackDash as they happen, besides the scheduled sync, for its
 * public integration page: `app` when the provider sends them to StackDash's own registration with
 * nothing for a member to set up; `connection` when a member sets up webhooks from the connection's
 * page, which StackDash can do for them when `automatic` is set, asking first for
 * `extraPermissions` when there are any; `none` when the sync is the only way in.
 */
export type IntegrationWebhooks =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "app" }>
  | Readonly<{ kind: "connection"; automatic: Readonly<{ extraPermissions: readonly FullAccessPermission[] }> | null }>;

/**
 * What a public integration page (#542) says about a live provider: its live adapter's own
 * declarations, whatever the flags say, so simulation never changes a public page and the
 * test-only fake provider never has one. Declarations only: no OAuth settings, environment
 * variable names, or functions.
 */
export type IntegrationSummary = Pick<
  ProviderAdapter,
  "displayName" | "dataCollected" | "eventTypes" | "capabilities" | "permissions" | "pollIntervalSeconds" | "beta"
> &
  Readonly<{ id: LiveProviderId; webhooks: IntegrationWebhooks }>;

function integrationWebhooks(webhooks: WebhookDescriptor | undefined): IntegrationWebhooks {
  if (webhooks === undefined) return { kind: "none" };
  const { registration } = webhooks;
  if (registration.kind === "app") return { kind: "app" };
  const { automatic } = registration.setup;
  return { kind: "connection", automatic: automatic === undefined ? null : { extraPermissions: automatic.extraPermissions } };
}

function summarize(id: LiveProviderId): IntegrationSummary {
  const adapter = liveAdapters[id];
  return {
    id,
    displayName: adapter.displayName,
    dataCollected: adapter.dataCollected,
    eventTypes: adapter.eventTypes,
    capabilities: adapter.capabilities,
    permissions: adapter.permissions,
    pollIntervalSeconds: adapter.pollIntervalSeconds,
    ...(adapter.beta === undefined ? {} : { beta: adapter.beta }),
    webhooks: integrationWebhooks(adapter.webhooks),
  };
}

/** Every live provider's integration page summary, in catalog order. */
export function integrationSummaries(): IntegrationSummary[] {
  return liveProviderIds.map(summarize);
}

/**
 * The integration page summary for a URL segment, or null for anything that is not a live
 * provider id: the fake provider, a mis-cased id, or an Object prototype key such as `constructor`.
 */
export function integrationSummary(provider: string): IntegrationSummary | null {
  const id = liveProviderIds.find((candidate) => candidate === provider);
  return id === undefined ? null : summarize(id);
}

function readEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
}

// Simulated adapters never send their client anywhere; this only satisfies the OAuth contract.
const SIMULATED_CLIENT: OAuthClient = {
  clientId: "simulated",
  clientSecret: new Secret("simulated"),
  extra: {},
};

/**
 * The variables `adapter`'s OAuth app needs that are empty on this instance, in declaration order;
 * none means the app is registered. Extra keys listed in `optionalExtraKeys` are never required.
 */
export function missingOAuthEnv(adapter: ProviderAdapter): string[] {
  const { clientIdEnv, clientSecretEnv, extraEnv, optionalExtraKeys } = adapter.oauth;
  const optional = new Set(optionalExtraKeys ?? []);
  const required = [
    clientIdEnv,
    clientSecretEnv,
    ...Object.entries(extraEnv ?? {})
      .filter(([key]) => !optional.has(key))
      .map(([, envName]) => envName),
  ];
  return required.filter((envName) => readEnv(envName) === undefined);
}

/**
 * The OAuth app settings this instance registered for `adapter`, or null when any required
 * variable is empty: the catalog then says the provider is not set up here. Extra keys listed in
 * `optionalExtraKeys` are passed through only when set and never make the provider unavailable.
 */
export function loadOAuthClient(adapter: ProviderAdapter): OAuthClient | null {
  // Identity, not id: only adapters the simulator built get the local client, and only while
  // simulation is on, so a simulated adapter can never sync once the flag is gone.
  if (isSimulatedAdapter(adapter)) {
    return isProviderSimulationEnabled() ? SIMULATED_CLIENT : null;
  }
  const { clientIdEnv, clientSecretEnv, extraEnv } = adapter.oauth;
  const clientId = readEnv(clientIdEnv);
  const clientSecret = readEnv(clientSecretEnv);
  if (clientId === undefined || clientSecret === undefined || missingOAuthEnv(adapter).length > 0) return null;

  const extra: Record<string, Secret> = {};
  for (const [key, envName] of Object.entries(extraEnv ?? {})) {
    const value = readEnv(envName);
    if (value !== undefined) extra[key] = new Secret(value);
  }
  return { clientId, clientSecret: new Secret(clientSecret), extra };
}

/**
 * Whether each live provider's OAuth app is registered on this instance, in catalog order, from the
 * live adapters even while simulation replaces them, so the answer is about the real setup.
 */
export function liveProviderSetup(): { provider: LiveProviderId; missing: string[] }[] {
  return liveProviderIds.map((provider) => ({ provider, missing: missingOAuthEnv(liveAdapters[provider]) }));
}

/** True when this instance has registered the provider's OAuth app. Never exposes the values. */
export function isProviderConfigured(adapter: ProviderAdapter): boolean {
  return loadOAuthClient(adapter) !== null;
}

export function createAdapterContext(): AdapterContext {
  return {
    fetch: (input, init) => fetch(input, init),
    now: () => new Date(),
    timeoutMs: ADAPTER_TIMEOUT_MS,
    logger: {
      info: (event, fields) => log.info(event, fields),
      warn: (event, fields) => log.warn(event, fields),
      error: (event, fields) => log.error(event, fields),
    },
  };
}

export function createOAuthContext(client: OAuthClient): OAuthContext {
  return { ...createAdapterContext(), client };
}
