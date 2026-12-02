import { z } from "zod";
import type { Achievement } from "@/lib/adapters/achievements";
import {
  AuthRevokedError,
  InvalidResponseError,
  PermissionMissingError,
  fetchJson,
  fetchNoContent,
  readOAuthErrorCode,
} from "@/lib/adapters/errors";
import { backfillFrom, eventsBackfillFrom } from "@/lib/adapters/backfill";
import { titleWithAmount, type ActivityEvent, type EventSeverity, type EventType } from "@/lib/adapters/events";
import type { AdapterMetric } from "@/lib/adapters/metrics";
import {
  Secret,
  type AdapterContext,
  type CreateWebhookInput,
  type ExternalAccount,
  type FetchLike,
  type FullAccessPermission,
  type OAuthContext,
  type OAuthCredential,
  type Permission,
  type ProviderAdapter,
  type RemoveWebhookInput,
  type SyncInput,
  type SyncResult,
  type WebhookOutcome,
  type WebhookRequest,
} from "@/lib/adapters/types";
import { addDecimals, InvalidDecimalError, parseDecimal, toMinorUnits, type Decimal } from "@/lib/money";
import { PROVIDER_NAMES } from "@/lib/providers";
import {
  STANDARD_WEBHOOK_HEADERS,
  standardWebhookKey,
  standardWebhookSignature,
  verifyStandardWebhook,
} from "@/lib/webhooks/standard-webhooks";
import {
  CustomerSchema,
  MetricPeriodSchema,
  MetricsLimitsSchema,
  MetricsResponseSchema,
  OrderDeliverySchema,
  OrderSchema,
  OrganizationSchema,
  RefundDeliverySchema,
  RefundSchema,
  RevokeResponseSchema,
  SubscriptionDeliverySchema,
  SubscriptionSchema,
  TokenResponseSchema,
  WebhookEndpointSchema,
  WebhookTypeSchema,
  polarListSchema,
  type MetricPeriod,
  type MetricsResponse,
  type Order,
  type PolarList,
  type Refund,
  type Subscription,
  type TokenResponse,
} from "./schemas";

/**
 * Polar adapter (adapter pattern over the Polar REST API, issue #114). Facts, endpoints, and
 * privacy rules come from docs/providers/polar.md; "Unverified #n" refers to that page's
 * Unverified list. Nothing here has been run against a real Polar account yet.
 *
 * OAuth 2.0 authorization code flow with PKCE (S256) as a confidential client. Money, recurring
 * revenue, and counts come from Polar's own analytics (`GET /v1/metrics/`); the timeline polls
 * orders, subscriptions, and refunds.
 *
 * Webhooks (#429): one per connection, on the connection's own URL, in one of the connection's
 * organizations: a Polar endpoint belongs to one organization and has its own secret, while a
 * connection has one URL and one secret, so automatic setup is refused before any consent unless
 * the connection includes exactly one organization (`accounts: "one"`). Set up by hand, which keeps
 * the grant read-only, or, when the user chooses it, created with `POST /v1/webhooks/endpoints` and
 * deleted with `DELETE /v1/webhooks/endpoints/{id}` under `webhooks:write`, which a second consent
 * asks for. Polar generates the secret on create; its setup guide says the dashboard also lets a
 * user type one, so setup by hand asks for a generated one. Deliveries are signed with Standard
 * Webhooks over the delivery id, the timestamp, and the raw body, so a captured delivery replayed
 * under a new id fails the signature, and one replayed under its own id is a duplicate. Each
 * delivery maps through the sync's own event builders and its floor, 00:00 UTC 62 days back, so a
 * change seen both ways has one type and dedupe key and is stored once, and no delivery stores what
 * the sync never would.
 */

const AUTHORIZE_URL = "https://polar.sh/oauth2/authorize";
const API_BASE = "https://api.polar.sh";
const TOKEN_URL = `${API_BASE}/v1/oauth2/token`;
const REVOKE_URL = `${API_BASE}/v1/oauth2/revoke`;
const ORGANIZATIONS_URL = `${API_BASE}/v1/organizations/`;
const METRICS_URL = `${API_BASE}/v1/metrics/`;
const METRICS_LIMITS_URL = `${API_BASE}/v1/metrics/limits`;
const CUSTOMERS_URL = `${API_BASE}/v1/customers/`;
const ORDERS_URL = `${API_BASE}/v1/orders/`;
const SUBSCRIPTIONS_URL = `${API_BASE}/v1/subscriptions/`;
const REFUNDS_URL = `${API_BASE}/v1/refunds/`;
const WEBHOOK_ENDPOINTS_URL = `${API_BASE}/v1/webhooks/endpoints`;
// RFC 9207: Polar's discovery document sets `authorization_response_iss_parameter_supported`.
const POLAR_ISSUER = "https://api.polar.sh";
// Pinned on every call, the OAuth2 token and revoke requests too (both are in the 2026-10
// OpenAPI document): without the header Polar uses its Current version, which changes every
// quarter. 2026-10 is removed in the first week of April 2027, then every call answers 404: bump
// it first (docs/providers/polar.md, Limitations).
const POLAR_API_VERSION = "2026-10";
// Form encoded OAuth2 requests: token (exchange and refresh) and revoke.
const OAUTH_FORM_HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  Accept: "application/json",
  "Polar-Version": POLAR_API_VERSION,
};

// Polar's metrics endpoint has no currency field; amounts are cents in Polar's settlement
// currency, USD (Unverified #3).
const METRICS_CURRENCY = "USD";

// The slugs the adapter reads, one `metrics` parameter each: Polar then runs only the queries they
// need instead of every series in its schema (Get metrics reference, 2026-10).
const METRIC_SLUGS = Object.keys(MetricPeriodSchema.shape).filter((key) => key !== "timestamp");

const PAGE_LIMIT = 100;
const MAX_PAGES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
// Later syncs read events from one day before the previous sync, so an order paid late or a refund
// confirmed late is still seen. Dedupe keys absorb the overlap. An organization's first sync reads
// from its backfill start, 62 days back (#724), and a sync after a longer gap no further back.
const EVENTS_OVERLAP_MS = DAY_MS;

const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

type Scope =
  | "organizations:read"
  | "metrics:read"
  | "orders:read"
  | "subscriptions:read"
  | "customers:read"
  | "refunds:read";

const permissions: readonly (Permission & { scope: Scope })[] = [
  {
    scope: "organizations:read",
    access: "read",
    description: "Read the names of your Polar organizations so you can choose which ones to track",
  },
  {
    scope: "metrics:read",
    access: "read",
    description: "Read revenue, Polar fees, recurring revenue, and order and subscription counts from Polar's analytics",
  },
  {
    scope: "orders:read",
    access: "read",
    description: "Read paid orders to show them on your StackDash timeline. StackDash does not store customer names or emails",
  },
  { scope: "subscriptions:read", access: "read", description: "Read new and canceled subscriptions to show them on your timeline" },
  {
    scope: "customers:read",
    access: "read",
    description: "Count new customers. StackDash does not store customer names, emails, or addresses",
  },
  { scope: "refunds:read", access: "read", description: "Read refunds to show them on your timeline" },
];

const requestedScopes: readonly Scope[] = permissions.map((permission) => permission.scope);

// Exported, like the metric and event builders below, for the local simulator (#131).
// No `category` (#173): a paid order and a started subscription are payments by a customer, not
// signups or deploys, so the headline's signups leave them out, as they do Stripe's customer and
// subscription events. Polar's revenue reaches the headline through its revenue metric instead.
export const eventTypes = [
  {
    id: "polar.order.paid",
    label: "Order paid",
    description: "An order on your Polar organization was paid, including subscription renewals.",
    shownByDefault: true,
    emoji: "💳",
  },
  {
    id: "polar.subscription.started",
    label: "Subscription started",
    description: "A subscription on your Polar organization started.",
    shownByDefault: true,
    emoji: "🔁",
  },
  {
    id: "polar.subscription.canceled",
    label: "Subscription canceled",
    description: "A customer canceled a subscription on your Polar organization. Access can continue until the paid period ends.",
    shownByDefault: true,
    emoji: "🚪",
  },
  {
    id: "polar.refund.succeeded",
    label: "Order refunded",
    description: "An order on your Polar organization was refunded in full or in part.",
    shownByDefault: true,
    emoji: "↩️",
  },
] as const satisfies readonly EventType[];

// Achievements (#413): counts only, never amounts. Shared with Stripe: keep the ids, thresholds,
// and wording in step with Stripe's (docs/adapters.md, "Achievements"). Polar has no customer
// event, so it has no customer ones.
const achievements: readonly Achievement[] = [
  {
    id: "polar.payments.first",
    title: "First Polar payment recorded",
    publicTitle: "First Polar payment recorded",
    description: "Earned when StackDash records the first successful Polar payment.",
    rule: { kind: "event_count", typeIds: ["polar.order.paid"], count: 1 },
  },
  {
    id: "polar.payments.10",
    title: "10 Polar payments recorded",
    publicTitle: "10 Polar payments recorded",
    description: "Earned when StackDash records the 10th successful Polar payment.",
    rule: { kind: "event_count", typeIds: ["polar.order.paid"], count: 10 },
  },
  {
    id: "polar.payments.100",
    title: "100 Polar payments recorded",
    publicTitle: "100 Polar payments recorded",
    description: "Earned when StackDash records the 100th successful Polar payment.",
    rule: { kind: "event_count", typeIds: ["polar.order.paid"], count: 100 },
  },
  {
    id: "polar.payments.1000",
    title: "1,000 Polar payments recorded",
    publicTitle: "1,000 Polar payments recorded",
    description: "Earned when StackDash records the 1,000th successful Polar payment.",
    rule: { kind: "event_count", typeIds: ["polar.order.paid"], count: 1000 },
  },
  {
    id: "polar.payments.payday",
    title: "Payday: 10 payments in one day",
    publicTitle: "Payday: 10 payments in one day",
    description: "Earned when StackDash records 10 successful Polar payments on one London calendar day.",
    rule: { kind: "events_in_window", typeIds: ["polar.order.paid"], count: 10, window: "day" },
  },
  {
    id: "polar.payments.while_you_slept",
    title: "While you slept: a payment between midnight and 5 am",
    publicTitle: "While you slept: a payment between midnight and 5 am",
    description: "Earned when StackDash records a successful Polar payment between midnight and 5 am London time.",
    rule: { kind: "event_at_local_time", typeIds: ["polar.order.paid"], fromHour: 0, toHour: 5 },
  },
  {
    id: "polar.subscriptions.first",
    title: "First Polar subscription recorded",
    publicTitle: "First Polar subscription recorded",
    description: "Earned when StackDash records the first new Polar subscription.",
    rule: { kind: "event_count", typeIds: ["polar.subscription.started"], count: 1 },
  },
  {
    id: "polar.subscriptions.10",
    title: "10 Polar subscriptions recorded",
    publicTitle: "10 Polar subscriptions recorded",
    description: "Earned when StackDash records the 10th new Polar subscription.",
    rule: { kind: "event_count", typeIds: ["polar.subscription.started"], count: 10 },
  },
];

type EventTypeId = (typeof eventTypes)[number]["id"];

// Order statuses that mean the money arrived; `draft`, `pending`, and `void` orders are not events.
const PAID_ORDER_STATUSES: Readonly<Record<string, true>> = { paid: true, refunded: true, partially_refunded: true };

const ORDER_TITLES: Readonly<Record<string, string>> = {
  purchase: "Order paid",
  subscription_create: "Order paid for a new subscription",
  subscription_cycle: "Subscription renewed",
  subscription_update: "Order paid for a subscription change",
};

// Polar's enum values in words. `other` and unknown values get no reason rather than a guess.
const CANCELLATION_REASONS: Readonly<Record<string, string>> = {
  too_expensive: "too expensive",
  missing_features: "missing features",
  switched_service: "switched service",
  unused: "unused",
  customer_service: "customer service",
  low_quality: "low quality",
  too_complex: "too complex",
};

const REFUND_REASONS: Readonly<Record<string, string>> = {
  duplicate: "duplicate",
  fraudulent: "fraudulent",
  customer_request: "customer request",
  service_disruption: "service disruption",
  satisfaction_guarantee: "satisfaction guarantee",
  dispute_prevention: "dispute prevention",
  tax_refund: "tax refund",
  vat_reverse_charge_correction: "VAT reverse charge correction",
};

/**
 * Token endpoint call, for the code exchange and the refresh. Only `invalid_grant` (RFC 6749
 * section 5.2: a code or refresh token that is used, expired, or revoked) means the grant is gone,
 * so only it becomes auth revoked and asks the user to reconnect; the exact error Polar sends for a
 * spent refresh token is Unverified #2. `invalid_client`, `invalid_request`, and
 * `unsupported_grant_type` are this instance's configuration, not the user's grant: they stay
 * invalid responses, retried and logged, even when `invalid_client` comes as a 401, which
 * `fetchJson` alone would call auth revoked.
 */
async function tokenRequest(ctx: OAuthContext, form: Readonly<Record<string, string>>): Promise<TokenResponse> {
  let oauthError: string | undefined;
  const capturingFetch: FetchLike = async (input, init) => {
    const response = await ctx.fetch(input, init);
    if (response.status === 400 || response.status === 401) {
      oauthError = await readOAuthErrorCode(response.clone());
    }
    return response;
  };
  try {
    return await fetchJson(
      { ...ctx, fetch: capturingFetch },
      TOKEN_URL,
      {
        method: "POST",
        headers: OAUTH_FORM_HEADERS,
        // client_secret_post, as in Polar's token request reference. Never logged.
        body: new URLSearchParams({
          ...form,
          client_id: ctx.client.clientId,
          client_secret: ctx.client.clientSecret.reveal(),
        }).toString(),
      },
      TokenResponseSchema,
    );
  } catch (error) {
    if (error instanceof InvalidResponseError && error.status === 400 && oauthError === "invalid_grant") {
      throw new AuthRevokedError("Polar rejected the authorization grant (invalid_grant); reconnect Polar", {
        cause: error,
        status: 400,
        endpoint: TOKEN_URL,
      });
    }
    if (error instanceof AuthRevokedError && error.status === 401 && oauthError === "invalid_client") {
      throw new InvalidResponseError("Polar rejected this instance's OAuth client credentials (invalid_client)", {
        cause: error,
        status: 401,
        endpoint: TOKEN_URL,
      });
    }
    throw error;
  }
}

function toCredential(token: TokenResponse, issuedAt: Date, previousRefresh: Secret | undefined): OAuthCredential {
  // A refresh answer without a refresh token keeps the one that is still valid (Unverified #2).
  const refreshToken = token.refresh_token == null ? previousRefresh : new Secret(token.refresh_token);
  return {
    accessToken: new Secret(token.access_token),
    ...(refreshToken === undefined ? {} : { refreshToken }),
    // 864000 seconds (10 days) in Polar's example; taken from the response, never assumed.
    expiresAt: new Date(issuedAt.getTime() + token.expires_in * 1000),
    scopes: token.scope.split(" ").filter((scope) => scope.length > 0),
    tokenType: token.token_type,
  };
}

// Every REST call: the bearer token and the pinned API version.
function bearerHeaders(credential: OAuthCredential): Record<string, string> {
  return {
    Authorization: `Bearer ${credential.accessToken.reveal()}`,
    Accept: "application/json",
    "Polar-Version": POLAR_API_VERSION,
  };
}

async function polarGet<T>(
  ctx: AdapterContext,
  credential: OAuthCredential,
  url: string,
  params: URLSearchParams,
  schema: z.ZodType<T>,
  scope: Scope,
): Promise<T> {
  const target = new URL(url);
  target.search = params.toString();
  try {
    return await fetchJson(
      ctx,
      target,
      {
        method: "GET",
        headers: bearerHeaders(credential),
      },
      schema,
    );
  } catch (error) {
    if (error instanceof PermissionMissingError && error.missingScopes.length === 0) {
      throw new PermissionMissingError(`Polar refused ${url}; the grant needs ${scope}`, [scope], {
        cause: error,
        status: 403,
        endpoint: url,
      });
    }
    throw error;
  }
}

type Paged<T> = { items: T[]; truncated: boolean; lastPage: number };

/**
 * Page and limit pagination, from `firstPage` for at most `maxPages` pages. `stopAt` ends the walk
 * early on a list sorted newest first, at the first item older than the window.
 */
async function listPages<T>(
  ctx: AdapterContext,
  credential: OAuthCredential,
  url: string,
  baseParams: URLSearchParams,
  schema: z.ZodType<PolarList<T>>,
  scope: Scope,
  stopAt?: (item: T) => boolean,
  { firstPage = 1, maxPages = MAX_PAGES }: Readonly<{ firstPage?: number; maxPages?: number }> = {},
): Promise<Paged<T>> {
  const items: T[] = [];
  const lastPage = firstPage + maxPages - 1;
  for (let page = firstPage; page <= lastPage; page += 1) {
    const params = new URLSearchParams(baseParams);
    params.set("page", String(page));
    params.set("limit", String(PAGE_LIMIT));
    const list = await polarGet(ctx, credential, url, params, schema, scope);
    for (const item of list.items) {
      if (stopAt?.(item) === true) return { items, truncated: false, lastPage: page };
      items.push(item);
    }
    if (list.items.length === 0 || page >= list.pagination.max_page) return { items, truncated: false, lastPage: page };
  }
  return { items, truncated: true, lastPage };
}

function utcMonthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

function utcDayStartMs(at: Date): number {
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
}

// Polar returns currency values in cents, sometimes with a fraction. As a decimal in dollars they
// go through the app's one rounding rule (src/lib/money.ts): summed exactly, rounded once.
function centsToDollars(cents: number): Decimal {
  const decimal = parseDecimal(cents);
  return { coefficient: decimal.coefficient, scale: decimal.scale + 2 };
}

function toUsdMinor(values: readonly Decimal[]): number {
  try {
    return toMinorUnits(addDecimals(values), METRICS_CURRENCY);
  } catch (error) {
    if (!(error instanceof InvalidDecimalError)) throw error;
    throw new InvalidResponseError("Polar metrics hold an amount StackDash cannot store", {
      cause: error,
      endpoint: METRICS_URL,
    });
  }
}

type PeriodField = Exclude<keyof MetricPeriod, "timestamp">;

/** Every period's value, or undefined when any period lacks it: a gap is unavailable, never zero. */
function seriesOf(periods: readonly MetricPeriod[], field: PeriodField): number[] | undefined {
  const values: number[] = [];
  for (const period of periods) {
    const value = period[field];
    if (value === null || value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

const COUNTS = [
  { field: "orders", metricKey: "polar.orders.month", noun: "Orders", unit: "orders" },
  { field: "new_subscriptions", metricKey: "polar.subscriptions.new.month", noun: "New subscriptions", unit: "subscriptions" },
  { field: "canceled_subscriptions", metricKey: "polar.subscriptions.canceled.month", noun: "Canceled subscriptions", unit: "subscriptions" },
] as const;

const RATES = [
  { field: "monthly_recurring_revenue", metricKey: "polar.mrr.usd", noun: "Monthly recurring revenue" },
  { field: "annual_recurring_revenue", metricKey: "polar.arr.usd", noun: "Annual recurring revenue" },
] as const;

/** What every metric of one span shares: this month or now when live, one UTC day when `forDate` is set. */
type Span = Pick<AdapterMetric, "externalAccountId" | "retrievedAt" | "provenance" | "timeframe" | "forDate">;

/** Metrics of one span, and the fields a period lacked, which leave their metric out. */
type SpanMetrics = { metrics: AdapterMetric[]; missing: PeriodField[] };

/**
 * The flows (revenue, fees, orders, new and canceled subscriptions) over `periods`, each the sum
 * of the periods: this month's running total, or one past day's daily amount.
 */
function flowMetrics(periods: readonly MetricPeriod[], span: Span, ctx: AdapterContext): SpanMetrics {
  const metrics: AdapterMetric[] = [];
  const missing: PeriodField[] = [];
  const series = (field: PeriodField) => {
    const values = seriesOf(periods, field);
    if (values === undefined) missing.push(field);
    return values;
  };
  const when = span.forDate ?? "this month";
  const revenue = series("revenue");
  if (revenue !== undefined) {
    const dollars = revenue.map(centsToDollars);
    metrics.push({
      ...span,
      kind: "revenue",
      metricKey: "polar.revenue.month.usd",
      label: `Revenue before fees, ${when} (${METRICS_CURRENCY})`,
      amountMinor: toUsdMinor(dollars),
      currency: METRICS_CURRENCY,
    });
    const netRevenue = series("net_revenue");
    if (netRevenue !== undefined) {
      // Net revenue is revenue after Polar's platform and payment processor fees, so the
      // difference is what Polar kept. Never inferred from a price list.
      const fees = netRevenue.map((cents) => {
        const net = centsToDollars(cents);
        return { coefficient: -net.coefficient, scale: net.scale };
      });
      const feesMinor = toUsdMinor([...dollars, ...fees]);
      if (feesMinor >= 0) {
        metrics.push({
          ...span,
          kind: "verified_spend",
          metricKey: "polar.fees.month.usd",
          label: `Polar fees, ${when} (${METRICS_CURRENCY})`,
          amountMinor: feesMinor,
          currency: METRICS_CURRENCY,
        });
      } else {
        // More net than gross cannot be shown as spend.
        ctx.logger.warn("polar.fees.net_credit", { currency: METRICS_CURRENCY, ...(span.forDate === undefined ? {} : { forDate: span.forDate }) });
      }
    }
  }
  for (const { field, metricKey, noun, unit } of COUNTS) {
    const values = series(field);
    if (values === undefined) continue;
    const label = span.forDate === undefined ? `${noun} this month` : `${noun} on ${span.forDate}`;
    metrics.push({ ...span, kind: "usage", metricKey, label, value: values.reduce((sum, value) => sum + value, 0), unit });
  }
  return { metrics, missing };
}

/**
 * MRR, ARR, and active subscriptions as `period` holds them, a point: now from the latest day, or
 * the end of a past day, when Polar counts them (Analytics: "at the end of each interval").
 */
function pointMetrics(period: MetricPeriod, span: Span): SpanMetrics {
  const metrics: AdapterMetric[] = [];
  const missing: PeriodField[] = [];
  const at = span.forDate === undefined ? "" : ` at the end of ${span.forDate}`;
  for (const { field, metricKey, noun } of RATES) {
    const cents = period[field];
    if (cents === null || cents === undefined) {
      missing.push(field);
      continue;
    }
    metrics.push({
      ...span,
      kind: "recurring_revenue",
      metricKey,
      label: `${noun}${at} (${METRICS_CURRENCY})`,
      amountMinor: toUsdMinor([centsToDollars(cents)]),
      currency: METRICS_CURRENCY,
    });
  }
  const active = period.active_subscriptions;
  if (active === null || active === undefined) {
    missing.push("active_subscriptions");
  } else {
    metrics.push({ ...span, kind: "usage", metricKey: "polar.subscriptions.active", label: `Active subscriptions${at}`, value: active, unit: "subscriptions" });
  }
  return { metrics, missing };
}

/**
 * Metrics from one `GET /v1/metrics/` response read at `now` with a daily interval up to today.
 * Flows (revenue, fees, orders, new and canceled subscriptions) are the sum of this month's days;
 * run rates and the active count are the latest day's value.
 *
 * On an account's first sync, each UTC day the response holds from `pastFromMs` (the later of
 * `backfillFrom` and where the read started) to yesterday is also stated: the flows as that day's
 * daily amount, the rest as a point at the end of the day (docs/adapters.md, "Past days on the
 * first sync"). Only keys this batch reads live, since a past day needs its live reading. A value
 * Polar does not have leaves that day of that metric out, and is logged; so is a day Polar sends
 * no period for.
 */
export function analyticsMetrics(
  response: MetricsResponse,
  now: Date,
  externalAccountId: string,
  ctx: AdapterContext,
  pastFromMs?: number,
): AdapterMetric[] {
  const monthStart = utcMonthStart(now);
  const periods = response.periods
    .filter((period) => period.timestamp.getTime() >= monthStart.getTime() && period.timestamp.getTime() <= now.getTime())
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  const common = { externalAccountId, retrievedAt: now, provenance: { source: "provider_api", endpoint: METRICS_URL } } as const;
  const metrics: AdapterMetric[] = [];

  // At the first instant of a month the period would be empty, which a timeframe cannot be.
  if (monthStart.getTime() < now.getTime() && periods.length > 0) {
    metrics.push(...flowMetrics(periods, { ...common, timeframe: { type: "period", start: monthStart, end: now } }, ctx).metrics);
  }
  const latest = periods.at(-1);
  if (latest !== undefined) metrics.push(...pointMetrics(latest, { ...common, timeframe: { type: "point", at: now } }).metrics);
  if (pastFromMs === undefined) return metrics;

  const live = new Set(metrics.map((metric) => metric.metricKey));
  const todayMs = utcDayStartMs(now);
  const read = new Set<number>();
  for (const period of response.periods) {
    const startMs = utcDayStartMs(period.timestamp);
    if (startMs < pastFromMs || startMs >= todayMs) continue;
    read.add(startMs);
    const day = { ...common, forDate: new Date(startMs).toISOString().slice(0, 10) };
    const flows = flowMetrics([period], { ...day, timeframe: { type: "period", start: new Date(startMs), end: new Date(startMs + DAY_MS) } }, ctx);
    const points = pointMetrics(period, { ...day, timeframe: { type: "point", at: new Date(startMs + DAY_MS - 1) } });
    metrics.push(...[...flows.metrics, ...points.metrics].filter((metric) => live.has(metric.metricKey)));
    const missing = [...flows.missing, ...points.missing];
    if (missing.length > 0) ctx.logger.warn("polar.metrics.day_missing", { forDate: day.forDate, metrics: missing });
  }
  // A day the read asked for and Polar sent no period for has no readings at all.
  const absent: string[] = [];
  for (let dayMs = pastFromMs; dayMs < todayMs; dayMs += DAY_MS) {
    if (!read.has(dayMs)) absent.push(new Date(dayMs).toISOString().slice(0, 10));
  }
  if (absent.length > 0) ctx.logger.warn("polar.metrics.days_absent", { forDates: absent });
  return metrics;
}

/** New customers this month, from a count of customers created since the first of the UTC month. */
export function newCustomersMetric(count: number, now: Date, externalAccountId: string): AdapterMetric[] {
  const monthStart = utcMonthStart(now);
  if (monthStart.getTime() >= now.getTime()) return [];
  return [
    {
      kind: "usage",
      metricKey: "polar.customers.new.month",
      label: "New customers this month",
      timeframe: { type: "period", start: monthStart, end: now },
      externalAccountId,
      retrievedAt: now,
      provenance: { source: "provider_api", endpoint: CUSTOMERS_URL },
      value: count,
      unit: "customers",
    },
  ];
}

/**
 * Where the first sync's metrics read starts: `backfillFrom`, moved later when Polar's metrics
 * start later (`min_date`) or a daily read cannot span that far (`max_days`), both from
 * `GET /v1/metrics/limits`.
 */
async function backfillStartMs(credential: OAuthCredential, backfillFrom: string, now: Date, ctx: AdapterContext): Promise<number> {
  const limits = await polarGet(ctx, credential, METRICS_LIMITS_URL, new URLSearchParams(), MetricsLimitsSchema, "metrics:read");
  const backfillMs = Date.parse(`${backfillFrom}T00:00:00.000Z`);
  const maxDays = limits.intervals.day.max_days;
  // Polar refuses a range whose end minus start, in days, exceeds `max_days`, with a 422 before it
  // reads anything (`is_under_limits` in server/polar/kit/time_queries.py, raised as a
  // PolarRequestValidationError by server/polar/metrics/endpoints.py). Counting both ends keeps the
  // range one day inside that.
  const startMs = Math.max(backfillMs, Date.parse(`${limits.min_date}T00:00:00.000Z`), utcDayStartMs(now) - (maxDays - 1) * DAY_MS);
  if (startMs > backfillMs) ctx.logger.warn("polar.metrics.backfill_shortened", { backfillFrom, minDate: limits.min_date, maxDays });
  return startMs;
}

async function syncAnalytics(
  credential: OAuthCredential,
  externalAccountId: string,
  now: Date,
  backfillFrom: string | undefined,
  ctx: AdapterContext,
): Promise<AdapterMetric[]> {
  // Totals cover the whole month to date, so every sync reads it again; no cursor here. The first
  // sync reads from `backfillFrom` too, in the same request.
  const monthStartMs = utcMonthStart(now).getTime();
  const startMs = backfillFrom === undefined ? monthStartMs : Math.min(monthStartMs, await backfillStartMs(credential, backfillFrom, now, ctx));
  const params = new URLSearchParams({
    start_date: new Date(startMs).toISOString().slice(0, 10),
    end_date: now.toISOString().slice(0, 10),
    interval: "day",
    timezone: "UTC",
    organization_id: externalAccountId,
  });
  for (const slug of METRIC_SLUGS) params.append("metrics", slug);
  const response = await polarGet(ctx, credential, METRICS_URL, params, MetricsResponseSchema, "metrics:read");
  // Past days start at `backfillFrom`, or where the read started when Polar's limits moved it later.
  const pastFromMs = backfillFrom === undefined ? undefined : Math.max(Date.parse(`${backfillFrom}T00:00:00.000Z`), startMs);
  return analyticsMetrics(response, now, externalAccountId, ctx, pastFromMs);
}

async function syncNewCustomers(
  credential: OAuthCredential,
  externalAccountId: string,
  now: Date,
  ctx: AdapterContext,
): Promise<AdapterMetric[]> {
  const monthStartMs = utcMonthStart(now).getTime();
  // The customer list has no date filter, so it is read newest first until the month began.
  const params = new URLSearchParams({ organization_id: externalAccountId, sorting: "-created_at" });
  const { items, truncated } = await listPages(
    ctx,
    credential,
    CUSTOMERS_URL,
    params,
    polarListSchema(CustomerSchema),
    "customers:read",
    (customer) => customer.created_at.getTime() < monthStartMs,
  );
  if (truncated) {
    // A partial count would understate new customers, so none is reported.
    ctx.logger.warn("polar.customers.truncated", { maxPages: MAX_PAGES, pageLimit: PAGE_LIMIT });
    return [];
  }
  return newCustomersMetric(items.length, now, externalAccountId);
}

type TimelineEntry = { typeId: EventTypeId; occurredAt: Date; severity: EventSeverity; title: string; body?: string; dedupeKey: string };

function toEvent(entry: TimelineEntry, externalAccountId: string): ActivityEvent {
  return {
    typeId: entry.typeId,
    occurredAt: entry.occurredAt,
    severity: entry.severity,
    title: entry.title,
    ...(entry.body === undefined ? {} : { body: entry.body }),
    externalAccountId,
    // Polar ids are stable across polls; the store upserts on them.
    dedupeKey: entry.dedupeKey,
  };
}

export function orderEvent(order: Order, externalAccountId: string): ActivityEvent | undefined {
  if (PAID_ORDER_STATUSES[order.status] !== true) return undefined;
  return toEvent(
    {
      typeId: "polar.order.paid",
      occurredAt: order.created_at,
      severity: "success",
      title: titleWithAmount(ORDER_TITLES[order.billing_reason] ?? "Order paid", order.total_amount, order.currency),
      dedupeKey: `order:${order.id}`,
    },
    externalAccountId,
  );
}

export function subscriptionStartedEvent(subscription: Subscription, externalAccountId: string): ActivityEvent | undefined {
  if (subscription.started_at === null) return undefined;
  return toEvent(
    {
      typeId: "polar.subscription.started",
      occurredAt: subscription.started_at,
      severity: "success",
      title: subscription.status === "trialing" ? "Trial started" : "Subscription started",
      dedupeKey: `subscription_started:${subscription.id}`,
    },
    externalAccountId,
  );
}

export function subscriptionCanceledEvent(subscription: Subscription, externalAccountId: string): ActivityEvent | undefined {
  if (subscription.canceled_at === null) return undefined;
  const reasonCode = subscription.customer_cancellation_reason;
  const reason = reasonCode === null || reasonCode === undefined ? undefined : CANCELLATION_REASONS[reasonCode];
  const sentences = [
    ...(reason === undefined ? [] : [`Reason: ${reason}.`]),
    ...(subscription.cancel_at_period_end ? ["Access continues until the paid period ends."] : []),
  ];
  return toEvent(
    {
      typeId: "polar.subscription.canceled",
      occurredAt: subscription.canceled_at,
      severity: "warning",
      title: "Subscription canceled",
      ...(sentences.length === 0 ? {} : { body: sentences.join(" ") }),
      dedupeKey: `subscription_canceled:${subscription.id}`,
    },
    externalAccountId,
  );
}

export function refundEvent(refund: Refund, externalAccountId: string): ActivityEvent | undefined {
  if (refund.status !== "succeeded") return undefined;
  const reason = REFUND_REASONS[refund.reason];
  // What the customer got back: the refund before tax plus the tax Polar refunded with it, both in
  // the refund's one currency. Without either part the total is unknown, so no amount is shown.
  const refundedMinor = refund.amount === undefined || refund.tax_amount === undefined ? undefined : refund.amount + refund.tax_amount;
  return toEvent(
    {
      typeId: "polar.refund.succeeded",
      occurredAt: refund.created_at,
      severity: "info",
      title: titleWithAmount("Order refunded", refundedMinor, refund.currency),
      ...(reason === undefined ? {} : { body: `Reason: ${reason}` }),
      dedupeKey: `refund:${refund.id}`,
    },
    externalAccountId,
  );
}

const STREAM_NAMES = ["orders", "subscriptions_started", "subscriptions_canceled", "refunds"] as const;
type StreamName = (typeof STREAM_NAMES)[number];
type PendingPages = Partial<Record<StreamName, number>>;

/**
 * The cursor is the ISO time of the previous sync; events are read from a day before it. While a
 * read from an organization's backfill start that stopped at the page cap catches up (#724), it is
 * JSON instead, with the same time as `since` and, for each stream still catching up, the page of
 * its read from 00:00 UTC on `backfill.from` that the next sync starts at: the last one read.
 */
const BackfillCursorSchema = z.strictObject({
  v: z.literal(2),
  since: z.iso.datetime(),
  backfill: z.strictObject({ from: z.iso.date(), pages: z.partialRecord(z.enum(STREAM_NAMES), z.int().positive()) }),
});
type TimelineCursor = Readonly<{ since: number; backfill?: Readonly<{ from: string; pages: PendingPages }> | undefined }>;

function readCursor(cursor: string | undefined, ctx: AdapterContext): TimelineCursor | undefined {
  if (cursor === undefined) return undefined;
  const previous = Date.parse(cursor);
  if (!Number.isNaN(previous) && new Date(previous).toISOString() === cursor) return { since: previous };
  let json: unknown;
  try {
    json = JSON.parse(cursor);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const parsed = BackfillCursorSchema.safeParse(json);
  if (parsed.success) return { since: Date.parse(parsed.data.since), backfill: parsed.data.backfill };
  ctx.logger.warn("polar.events.cursor_invalid", {});
  return undefined;
}

/** The first instant a later sync reads events from, and the webhook route accepts them from. */
function eventsFloorMs(now: Date): number {
  return Date.parse(`${backfillFrom(now)}T00:00:00.000Z`);
}

/** Where a later sync reads events from: a day before the previous sync, never before the floor. */
function eventsSince(previous: number, now: Date, ctx: AdapterContext): Date {
  const floor = eventsFloorMs(now);
  if (previous < floor) {
    // Syncs stopped for longer than the floor reaches back; the timeline has a gap before it.
    ctx.logger.warn("polar.events.gap", { cursor: new Date(previous).toISOString(), floor: new Date(floor).toISOString() });
  }
  return new Date(Math.max(previous - EVENTS_OVERLAP_MS, floor));
}

type StreamRead<T> = {
  name: StreamName;
  url: string;
  scope: Scope;
  params: URLSearchParams;
  schema: z.ZodType<PolarList<T>>;
  stopAt?: (item: T) => boolean;
  toEvent: (item: T, externalAccountId: string) => ActivityEvent | undefined;
};

type StreamResult = Readonly<{ events: ActivityEvent[]; truncated: boolean; lastPage: number; pagesRead: number }>;

async function readStream<T>(
  stream: StreamRead<T>,
  credential: OAuthCredential,
  externalAccountId: string,
  since: Date,
  ctx: AdapterContext,
  pages: Readonly<{ firstPage?: number; maxPages?: number }> = {},
): Promise<StreamResult> {
  const { items, truncated, lastPage } = await listPages(
    ctx,
    credential,
    stream.url,
    stream.params,
    stream.schema,
    stream.scope,
    stream.stopAt,
    pages,
  );
  if (truncated) {
    ctx.logger.warn("polar.events.truncated", { stream: stream.name, maxPages: MAX_PAGES, pageLimit: PAGE_LIMIT });
  }
  const events: ActivityEvent[] = [];
  for (const item of items) {
    const event = stream.toEvent(item, externalAccountId);
    // The filters are inclusive or approximate on Polar's side; the window is enforced here too.
    if (event !== undefined && event.occurredAt.getTime() >= since.getTime()) events.push(event);
  }
  return { events, truncated, lastPage, pagesRead: lastPage - (pages.firstPage ?? 1) + 1 };
}

function timelineStreams(externalAccountId: string, since: Date) {
  const sinceIso = since.toISOString();
  const org = { organization_id: externalAccountId };
  return [
    {
      name: "orders",
      url: ORDERS_URL,
      scope: "orders:read",
      params: new URLSearchParams({ ...org, created_after: sinceIso, sorting: "-created_at" }),
      schema: polarListSchema(OrderSchema),
      toEvent: orderEvent,
    } satisfies StreamRead<Order>,
    {
      name: "subscriptions_started",
      url: SUBSCRIPTIONS_URL,
      scope: "subscriptions:read",
      params: new URLSearchParams({ ...org, started_after: sinceIso, sorting: "-started_at" }),
      schema: polarListSchema(SubscriptionSchema),
      toEvent: subscriptionStartedEvent,
    } satisfies StreamRead<Subscription>,
    {
      name: "subscriptions_canceled",
      url: SUBSCRIPTIONS_URL,
      scope: "subscriptions:read",
      params: new URLSearchParams({ ...org, canceled_at_after: sinceIso }),
      schema: polarListSchema(SubscriptionSchema),
      toEvent: subscriptionCanceledEvent,
    } satisfies StreamRead<Subscription>,
    {
      // Refunds have no date filter: newest first, stopping at the first one before the window.
      // `succeeded=true` keeps pending and failed refunds, which never become events, off the page cap.
      name: "refunds",
      url: REFUNDS_URL,
      scope: "refunds:read",
      params: new URLSearchParams({ ...org, succeeded: "true", sorting: "-created_at" }),
      schema: polarListSchema(RefundSchema),
      stopAt: (refund: Refund) => refund.created_at.getTime() < since.getTime(),
      toEvent: refundEvent,
    } satisfies StreamRead<Refund>,
  ] as const;
}

/** A permission the grant lacks stops one part of the sync, not the whole sync. */
async function settle<T>(
  part: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: PermissionMissingError }> {
  try {
    return { ok: true, value: await part };
  } catch (error) {
    if (error instanceof PermissionMissingError) return { ok: false, error };
    throw error;
  }
}

type StreamSync = Readonly<{ name: StreamName; events: ActivityEvent[]; pending: number | undefined }>;
type StreamBackfill<T> = Readonly<{ stream: StreamRead<T>; from: Date; page: number | undefined }>;

/**
 * One stream's events from `since`, at most MAX_PAGES pages. On an organization's first sync that
 * read is the one from the backfill start, so a stream it cuts at the cap is pending from its last
 * page. On a later sync while a backfill is pending, a pending stream goes on from its page in the
 * pages the newer read left, reading that page again so an item that left the list meanwhile moves
 * nothing past it unread. So a catch-up needs two pages to move: with one left, it would read only
 * the page it read last time, and it waits for a later sync instead. A stream whose newer read is
 * cut starts its backfill again from the first page: the canceled subscriptions are filtered on one
 * time and sorted on another, so its pages do not line up with the newer read's.
 */
async function syncStream<T>(
  stream: StreamRead<T>,
  backfill: StreamBackfill<T> | undefined,
  firstSync: boolean,
  read: Readonly<{ credential: OAuthCredential; externalAccountId: string; since: Date }>,
  ctx: AdapterContext,
): Promise<StreamSync> {
  const forward = await readStream(stream, read.credential, read.externalAccountId, read.since, ctx);
  const sync = (events: ActivityEvent[], pending: number | undefined): StreamSync => ({ name: stream.name, events, pending });
  if (firstSync) return sync(forward.events, forward.truncated ? forward.lastPage : undefined);
  if (backfill === undefined) return sync(forward.events, undefined);
  if (forward.truncated) return sync(forward.events, 1);
  const pagesLeft = MAX_PAGES - forward.pagesRead;
  if (backfill.page === undefined || pagesLeft <= 1) return sync(forward.events, backfill.page);
  const rest = await readStream(backfill.stream, read.credential, read.externalAccountId, backfill.from, ctx, {
    firstPage: backfill.page,
    maxPages: pagesLeft,
  });
  return sync([...forward.events, ...rest.events], rest.truncated ? rest.lastPage : undefined);
}

type TimelineSync = Readonly<{
  events: ActivityEvent[];
  partialErrors: PermissionMissingError[];
  cursor: string | undefined;
  coveredFrom: string | undefined;
}>;

/**
 * Orders, subscriptions started and canceled, and refunds. An organization's first sync, or one
 * whose cursor came back unreadable, reads every stream from its backfill start (#724), and the
 * organization's events are covered from that day once every stream has reached it. A stream that
 * stops at the page cap is caught up by later syncs (`syncStream`), its page kept in the cursor.
 */
async function syncTimeline(input: SyncInput, now: Date, ctx: AdapterContext): Promise<TimelineSync> {
  const { credential, externalAccountId } = input;
  const previous = readCursor(input.cursor, ctx);
  let since: Date;
  let backfill: Readonly<{ from: string; start: Date; pages: PendingPages }> | undefined;
  if (previous === undefined) {
    const from = eventsBackfillFrom(input.backfillFrom, now);
    since = new Date(`${from}T00:00:00.000Z`);
    backfill = { from, start: since, pages: {} };
  } else {
    since = eventsSince(previous.since, now, ctx);
    backfill = previous.backfill === undefined ? undefined : { ...previous.backfill, start: new Date(`${previous.backfill.from}T00:00:00.000Z`) };
  }
  const read = { credential, externalAccountId, since };
  const [orders, started, canceled, refunds] = timelineStreams(externalAccountId, since);
  const back = backfill === undefined ? undefined : timelineStreams(externalAccountId, backfill.start);
  const backfillOf = <T>(stream: StreamRead<T> | undefined): StreamBackfill<T> | undefined =>
    stream === undefined || backfill === undefined ? undefined : { stream, from: backfill.start, page: backfill.pages[stream.name] };
  const firstSync = previous === undefined;
  const parts = await Promise.all([
    settle(syncStream(orders, backfillOf(back?.[0]), firstSync, read, ctx)),
    settle(syncStream(started, backfillOf(back?.[1]), firstSync, read, ctx)),
    settle(syncStream(canceled, backfillOf(back?.[2]), firstSync, read, ctx)),
    settle(syncStream(refunds, backfillOf(back?.[3]), firstSync, read, ctx)),
  ]);

  const events = new Map<string, ActivityEvent>();
  const partialErrors: PermissionMissingError[] = [];
  const pending: PendingPages = {};
  for (const part of parts) {
    if (!part.ok) {
      partialErrors.push(part.error);
      continue;
    }
    for (const event of part.value.events) events.set(event.dedupeKey, event);
    if (part.value.pending !== undefined) pending[part.value.name] = part.value.pending;
  }
  const sorted = [...events.values()].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || (a.dedupeKey < b.dedupeKey ? -1 : 1));
  // An unreadable stream keeps the previous cursor, so the next sync reads its window again.
  if (partialErrors.length > 0) return { events: sorted, partialErrors, cursor: input.cursor, coveredFrom: undefined };
  const nowIso = now.toISOString();
  if (backfill === undefined) return { events: sorted, partialErrors, cursor: nowIso, coveredFrom: undefined };
  return Object.keys(pending).length === 0
    ? { events: sorted, partialErrors, cursor: nowIso, coveredFrom: backfill.from }
    : {
        events: sorted,
        partialErrors,
        cursor: JSON.stringify({ v: 2, since: nowIso, backfill: { from: backfill.from, pages: pending } }),
        coveredFrom: undefined,
      };
}

/* Webhook -------------------------------------------------------------------------------------- */

// The deliveries that carry the timeline's four event types (2026-10 webhook events). Two more
// than polling strictly needs: `subscription.active`, because a subscription created before its
// first payment has no `started_at` yet, and `refund.updated`, because a refund created pending
// succeeds later. `subscription.active` is also sent when a past-due subscription's payment is
// recovered, and `subscription.revoked` at the end of a canceled subscription's paid period: both
// map to the event of the subscription's original start or cancellation, which the dedupe key
// absorbs, or which the sync's floor drops when it is older (`parseWebhook`).
// `order.refunded` is left out: it carries the order, not the refund, so it cannot produce the
// refund's own dedupe key, and the refund's deliveries already do.
const WEBHOOK_SUBSCRIPTIONS = [
  "order.paid",
  "subscription.created",
  "subscription.active",
  "subscription.canceled",
  "subscription.revoked",
  "refund.created",
  "refund.updated",
] as const;
type WebhookSubscription = (typeof WEBHOOK_SUBSCRIPTIONS)[number];

function isSubscribed(type: string): type is WebhookSubscription {
  return WEBHOOK_SUBSCRIPTIONS.some((subscribed) => subscribed === type);
}

// Polar has no read-only scope that can create a webhook; asked for only when the user chooses
// automatic setup (#424).
const WEBHOOK_WRITE_PERMISSION: FullAccessPermission = {
  scope: "webhooks:write",
  access: "full",
  description: "Create the webhook that sends paid orders, subscriptions, and refunds to StackDash, and delete it when you disconnect",
  fullAccessReason:
    "Polar has no read-only access that can create a webhook. This permission lets StackDash create, change, and delete any webhook in the Polar organizations it reaches, and a webhook can send order and customer details to any address. StackDash only adds its own webhook and deletes it when you disconnect. You can revoke access at any time in your Polar account settings.",
};

/**
 * The HMAC keys a Polar secret can stand for (Polar, "Handle & monitor webhook deliveries", Custom
 * validation): Standard Webhooks' (base64 after `whsec_`) for a secret made on or after
 * 2026-09-08, and Polar's original HMAC, keyed by the UTF-8 bytes of the whole `whsec_` string, for
 * an older one. Polar's own SDKs try both, so an endpoint added by hand before then still verifies.
 */
function signingKeys(secret: Secret): Buffer[] {
  const standard = standardWebhookKey(secret);
  const original = Buffer.from(secret.reveal().trim(), "utf8");
  return standard === null ? [original] : [standard, original];
}

/**
 * The `webhook-signature` value Polar sends for a delivery under a secret made since 2026-09-08:
 * `v1,` and the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<raw body>`. For tests and
 * e2e runs.
 */
export function polarWebhookSignature(secret: Secret, deliveryId: string, timestamp: string, rawBody: Uint8Array): string {
  const key = standardWebhookKey(secret);
  if (key === null) throw new RangeError("A Polar signing secret decodes to at least 16 bytes");
  return standardWebhookSignature(key, deliveryId, timestamp, rawBody);
}

// A subscribed delivery read through the sync's own builder: the organization it belongs to and
// its event, which is undefined when the sync would show nothing either (a pending refund, a
// subscription not started yet). Null when the body is not the shape Polar documents.
type MappedDelivery = Readonly<{ organizationId: string; event: ActivityEvent | undefined }> | null;

function mapDelivery(type: WebhookSubscription, raw: unknown): MappedDelivery {
  switch (type) {
    case "order.paid": {
      const parsed = OrderDeliverySchema.safeParse(raw);
      if (!parsed.success) return null;
      const organizationId = parsed.data.data.customer.organization_id;
      return { organizationId, event: orderEvent(parsed.data.data, organizationId) };
    }
    case "subscription.created":
    case "subscription.active":
    case "subscription.canceled":
    case "subscription.revoked": {
      const parsed = SubscriptionDeliverySchema.safeParse(raw);
      if (!parsed.success) return null;
      const organizationId = parsed.data.data.customer.organization_id;
      // A revoked subscription is canceled when the customer or merchant canceled it (`canceled_at`
      // set); one revoked for unpaid renewals has no `canceled_at`, and the sync shows it nowhere.
      const started = type === "subscription.created" || type === "subscription.active";
      const event = started ? subscriptionStartedEvent(parsed.data.data, organizationId) : subscriptionCanceledEvent(parsed.data.data, organizationId);
      return { organizationId, event };
    }
    case "refund.created":
    case "refund.updated": {
      const parsed = RefundDeliverySchema.safeParse(raw);
      if (!parsed.success) return null;
      const organizationId = parsed.data.data.organization_id;
      return { organizationId, event: refundEvent(parsed.data.data, organizationId) };
    }
  }
}

/**
 * Maps a verified delivery onto the timeline's event types, for the organization it names. Reads
 * only what the sync reads, plus that organization's id: never the embedded customer's name, email,
 * or address. An event dated before the sync's own floor (`eventsFloorMs`) is ignored, as the sync ignores it:
 * a recovered payment or a revocation at the end of a paid period names a start or cancellation
 * from months ago, which would otherwise reach the timeline and its achievements dated then.
 */
function parseWebhook({ rawBody }: WebhookRequest, ctx: AdapterContext): WebhookOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(rawBody));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { kind: "ignored", reason: "body is not JSON" };
  }
  const typed = WebhookTypeSchema.safeParse(raw);
  if (!typed.success) return { kind: "ignored", reason: "not a Polar webhook delivery" };
  const { type } = typed.data;
  if (!isSubscribed(type)) return { kind: "ignored", reason: "event type is not on the timeline" };
  const mapped = mapDelivery(type, raw);
  if (mapped === null) {
    // A subscribed event in a shape StackDash cannot read: Polar changed the payload, and every such
    // delivery is acknowledged and dropped, so say so. Names the type only.
    ctx.logger.warn("polar.webhook.unreadable", { type });
    return { kind: "ignored", reason: "not a delivery Polar maps" };
  }
  if (mapped.event === undefined) return { kind: "ignored", reason: "not on the timeline yet" };
  if (mapped.event.occurredAt.getTime() < eventsFloorMs(ctx.now())) {
    return { kind: "ignored", reason: "older than the sync's window" };
  }
  return { kind: "events", externalAccountId: mapped.organizationId, events: [mapped.event] };
}

/**
 * `POST /v1/webhooks/endpoints` in the connection's organization. A Polar endpoint belongs to one
 * organization and has its own secret, and a connection has one URL and one secret, so automatic
 * setup needs a connection that includes exactly one organization: `setupRefusal` refuses any other
 * connection before the consent (`accounts: "one"`), and this throw is the backstop. Payloads are
 * pinned to POLAR_API_VERSION, the shape the schemas read. A response without a usable secret leaves
 * an endpoint nothing could verify, so it is deleted again before failing.
 */
async function createWebhook(
  { credential, url, externalAccountIds }: CreateWebhookInput,
  ctx: OAuthContext,
): Promise<Readonly<{ webhookId: string; secret: Secret }>> {
  const [organizationId, ...others] = externalAccountIds;
  if (organizationId === undefined || others.length > 0) {
    throw new RangeError(`Polar automatic webhook setup needs one organization; the connection includes ${externalAccountIds.length}`);
  }
  const created = await fetchJson(
    ctx,
    WEBHOOK_ENDPOINTS_URL,
    {
      method: "POST",
      headers: { ...bearerHeaders(credential), "Content-Type": "application/json" },
      body: JSON.stringify({
        url,
        name: "StackDash",
        format: "raw",
        api_version: POLAR_API_VERSION,
        events: WEBHOOK_SUBSCRIPTIONS,
        organization_id: organizationId,
      }),
    },
    WebhookEndpointSchema,
  );
  const secret = typeof created.secret === "string" ? created.secret.trim() : "";
  if (secret !== "" && standardWebhookKey(new Secret(secret)) !== null) return { webhookId: created.id, secret: new Secret(secret) };
  try {
    await removeWebhook({ credential, webhookId: created.id }, ctx);
  } catch (error) {
    ctx.logger.warn("polar.webhook.cleanup_failed", { provider: "polar", error: error instanceof Error ? error.name : typeof error });
  }
  throw new InvalidResponseError("Polar created a webhook endpoint without a usable secret", { endpoint: WEBHOOK_ENDPOINTS_URL });
}

/** `DELETE /v1/webhooks/endpoints/{id}`, which answers 204. An endpoint already gone (the user deleted it in Polar) is removed. */
async function removeWebhook({ credential, webhookId }: RemoveWebhookInput, ctx: OAuthContext): Promise<void> {
  try {
    await fetchNoContent(ctx, `${WEBHOOK_ENDPOINTS_URL}/${encodeURIComponent(webhookId)}`, {
      method: "DELETE",
      headers: bearerHeaders(credential),
    });
  } catch (error) {
    if (error instanceof InvalidResponseError && error.status === 404) {
      ctx.logger.info("polar.webhook.already_removed", { provider: "polar" });
      return;
    }
    throw error;
  }
}

export const polarAdapter: ProviderAdapter = {
  id: "polar",
  displayName: PROVIDER_NAMES.polar,
  spendCurrency: METRICS_CURRENCY,
  capabilities: {
    oauth: true,
    polling: true,
    usage: true,
    spending: true,
    allowance: false,
    credits: false,
    revenue: true,
    events: true,
  },
  permissions,
  dataCollected: [
    "Revenue before fees and Polar fees in USD, this month",
    "Monthly and annual recurring revenue in USD",
    "Orders, new and canceled subscriptions, active subscriptions, and new customers, as counts",
    "Paid order, subscription, and refund events with Polar ids, dates, each order's and refund's amount and currency, and Polar's reason codes",
    "Never customer names, emails, addresses, tax ids, or payment details",
  ],
  eventTypes,
  achievements,
  oauth: {
    authorizeUrl: AUTHORIZE_URL,
    tokenUrl: TOKEN_URL,
    revokeUrl: REVOKE_URL,
    scopes: requestedScopes,
    pkce: true,
    clientIdEnv: "POLAR_CLIENT_ID",
    clientSecretEnv: "POLAR_CLIENT_SECRET",
  },
  // Hourly, like Stripe: about six requests per organization per sync against 500 per minute.
  pollIntervalSeconds: 3600,
  // Per connection (#424, #429): a Polar endpoint belongs to one organization and Polar generates
  // its secret. Automatic setup asks for `webhooks:write` in a second consent.
  webhooks: {
    registration: {
      kind: "connection",
      setup: {
        secretSource: "provider",
        manualSteps: [
          "In Polar, pick one organization this connection tracks. A connection takes one webhook, so add it to that organization only: an endpoint in a second organization has its own secret, and StackDash refuses its deliveries.",
          "Open that organization's Settings, then Webhooks, and choose Add Endpoint.",
          "Paste the address below as the URL and leave the format on Raw.",
          "For the secret, choose Generate rather than typing your own.",
          `Select the ${WEBHOOK_SUBSCRIPTIONS.join(", ")} events, and create the endpoint.`,
          "Copy the endpoint's secret and paste it into the field below.",
        ],
        removalSteps: [
          "In Polar, open the organization's Settings, then Webhooks, open the endpoint whose URL is StackDash's address, and delete it.",
        ],
        automatic: { extraPermissions: [WEBHOOK_WRITE_PERMISSION], accounts: "one", create: createWebhook, remove: removeWebhook },
      },
    },
    subscriptions: WEBHOOK_SUBSCRIPTIONS,
    verify: (request, secret, now) => verifyStandardWebhook(request, signingKeys(secret), STANDARD_WEBHOOK_HEADERS, now),
    parse: parseWebhook,
  },

  buildAuthorizeUrl({ client, state, redirectUri, codeChallenge, extraScopes = [] }) {
    if (codeChallenge === undefined) throw new TypeError("Polar requires a PKCE S256 code challenge");
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    // Always explicit: never let the scope default by omission. `extraScopes` is automatic webhook
    // setup's `webhooks:write`, only when the user chose it.
    url.searchParams.set("scope", [...requestedScopes, ...extraScopes].join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url;
  },

  async exchangeCode({ code, redirectUri, codeVerifier, callbackParams }, ctx) {
    // RFC 9207: a callback naming a different issuer is a mix-up attack.
    const iss = callbackParams.iss;
    if (iss !== undefined && iss !== POLAR_ISSUER) {
      throw new InvalidResponseError("Polar callback carried an unexpected issuer");
    }
    if (codeVerifier === undefined || !CODE_VERIFIER.test(codeVerifier)) {
      throw new TypeError("Polar requires a PKCE code verifier of 43 to 128 unreserved characters");
    }
    const issuedAt = ctx.now();
    const token = await tokenRequest(ctx, {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    return toCredential(token, issuedAt, undefined);
  },

  /**
   * Polar may rotate the refresh token (Unverified #2). Callers serialize refreshes per
   * connection and store the returned credential before using it, as for Stripe and Resend.
   */
  async refreshTokens(credential, ctx) {
    if (credential.refreshToken === undefined) {
      throw new AuthRevokedError("Polar credential has no refresh token; reconnect Polar", { endpoint: TOKEN_URL });
    }
    const issuedAt = ctx.now();
    // A used, expired, or revoked refresh token is `invalid_grant`, which `tokenRequest` reports as
    // auth revoked (Unverified #2).
    const token = await tokenRequest(ctx, { grant_type: "refresh_token", refresh_token: credential.refreshToken.reveal() });
    return toCredential(token, issuedAt, credential.refreshToken);
  },

  /**
   * RFC 7009 revocation of both tokens: whether revoking one also ends the other is not
   * documented (Unverified #8), and revoking an unknown token still answers 200.
   */
  async revoke(credential, ctx) {
    const tokens = [
      ...(credential.refreshToken === undefined ? [] : [{ token: credential.refreshToken, hint: "refresh_token" }]),
      { token: credential.accessToken, hint: "access_token" },
    ];
    for (const { token, hint } of tokens) {
      await fetchJson(
        ctx,
        REVOKE_URL,
        {
          method: "POST",
          headers: OAUTH_FORM_HEADERS,
          body: new URLSearchParams({
            token: token.reveal(),
            token_type_hint: hint,
            client_id: ctx.client.clientId,
            client_secret: ctx.client.clientSecret.reveal(),
          }).toString(),
        },
        RevokeResponseSchema,
      );
    }
  },

  async listAccounts(credential, ctx): Promise<ExternalAccount[]> {
    const { items, truncated } = await listPages(
      ctx,
      credential,
      ORGANIZATIONS_URL,
      new URLSearchParams({ sorting: "name" }),
      polarListSchema(OrganizationSchema),
      "organizations:read",
    );
    if (truncated) ctx.logger.warn("polar.organizations.truncated", { maxPages: MAX_PAGES, pageLimit: PAGE_LIMIT });
    return items.map((organization) => ({ externalId: organization.id, displayName: organization.name, kind: "organization" }));
  },

  detectMissingPermissions(grant) {
    return requestedScopes.filter((scope) => !grant.scopes.includes(scope));
  },

  async sync(input: SyncInput, ctx: OAuthContext): Promise<SyncResult> {
    const { credential, externalAccountId } = input;
    const now = ctx.now();
    const [analytics, customers, timeline] = await Promise.all([
      settle(syncAnalytics(credential, externalAccountId, now, input.backfillFrom, ctx)),
      settle(syncNewCustomers(credential, externalAccountId, now, ctx)),
      syncTimeline(input, now, ctx),
    ]);

    const metrics: AdapterMetric[] = [];
    const partialErrors: PermissionMissingError[] = [];
    for (const part of [analytics, customers]) {
      if (part.ok) metrics.push(...part.value);
      else partialErrors.push(part.error);
    }
    partialErrors.push(...timeline.partialErrors);

    return {
      metrics,
      events: timeline.events,
      ...(timeline.cursor === undefined ? {} : { cursor: timeline.cursor }),
      ...(timeline.coveredFrom === undefined ? {} : { eventsCoveredFrom: timeline.coveredFrom }),
      ...(partialErrors.length === 0 ? {} : { partialErrors }),
    };
  },
};
