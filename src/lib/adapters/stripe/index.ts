import { z } from "zod";
import type { Achievement } from "@/lib/adapters/achievements";
import {
  AdapterError,
  AuthRevokedError,
  InvalidResponseError,
  PermissionMissingError,
  fetchJson,
} from "@/lib/adapters/errors";
import { eventsBackfillFrom, utcDayStartMs } from "@/lib/adapters/backfill";
import { titleWithAmount, type ActivityEvent, type EventSeverity, type EventType } from "@/lib/adapters/events";
import type { AdapterMetric } from "@/lib/adapters/metrics";
import {
  Secret,
  type AdapterContext,
  type ExternalAccount,
  type OAuthClient,
  type OAuthContext,
  type OAuthCredential,
  type Permission,
  type ProviderAdapter,
  type SyncInput,
  type SyncResult,
  type WebhookOutcome,
  type WebhookRequest,
  type WebhookVerification,
} from "@/lib/adapters/types";
import { formatMoney } from "@/lib/format";
import { PROVIDER_NAMES } from "@/lib/providers";
import { hmacHex, isFresh, safeEqual } from "@/lib/webhooks/signature";
import {
  BalanceTransactionSchema,
  ChargeObjectSchema,
  CustomerObjectSchema,
  EventSchema,
  SubscriptionObjectSchema,
  TokenResponseSchema,
  WebhookEventIdSchema,
  WebhookEventSchema,
  stripeListSchema,
  type BalanceTransaction,
  type StripeEvent,
  type StripeList,
  type TokenResponse,
} from "./schemas";

/**
 * Stripe adapter (adapter pattern over the Stripe REST API). Facts, endpoints, and privacy rules
 * come from docs/providers/stripe.md; "Unverified #n" refers to that page's Unverified list.
 *
 * Webhooks (#423, #481): one endpoint on the app owner's account in live mode and one in test mode,
 * both at the same URL with "Listen to events on Connected accounts", receive every install's
 * events with `account` set to the installing account. Each endpoint has its own signing secret
 * (STRIPE_WEBHOOK_SECRET, STRIPE_WEBHOOK_TEST_SECRET), and the route tries each one that is set.
 * Stripe signs the timestamp and the raw body, and the event id (the delivery id) is inside the
 * body, so a captured delivery can be neither replayed later nor sent again under a new id.
 */

// The public install link. Stripe: "The public OAuth install links don't work until the app is
// published" (https://docs.stripe.com/stripe-apps/api-authentication/oauth, "Publish your app").
const AUTHORIZE_URL = "https://marketplace.stripe.com/oauth/v2/authorize";
// The documented prefix of the public install link, and the assumed prefix of the external test
// link: Stripe documents no path for that one (docs/providers/stripe.md, Unverified #15).
const INSTALL_LINK_PREFIX = "https://marketplace.stripe.com/oauth/v2/";
const TOKEN_URL = "https://api.stripe.com/v1/oauth/token";
const API_BASE = "https://api.stripe.com/v1";
const BALANCE_TRANSACTIONS_URL = `${API_BASE}/balance_transactions`;
const EVENTS_URL = `${API_BASE}/events`;
// Pinned API version. Event payloads keep the version they were created with, hence allowlist schemas.
const STRIPE_VERSION = "2026-10-28.endive";

// The token response has no `expires_in`; Stripe documents a 1 hour access token lifetime.
const ACCESS_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
// The grant's `scope` value. Installing the app grants every permission in the manifest at once.
const GRANT_SCOPE = "stripe_apps";
const TEST_SECRET_KEY = "testSecretKey";
const EXTERNAL_TEST_LINK_KEY = "externalTestLink";
/** Optional: the external test install link the connect start uses until Stripe publishes the app (#754). */
export const STRIPE_EXTERNAL_TEST_LINK_ENV = "STRIPE_APP_EXTERNAL_TEST_LINK";

const PAGE_LIMIT = 100;
const MAX_PAGES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
// `GET /v1/events` only goes back 30 days.
const EVENTS_RETENTION_SECONDS = 30 * 24 * 60 * 60;

// Webhook (#423), per https://docs.stripe.com/webhooks#verify-manually: `Stripe-Signature` is
// `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, with one `v1` per active secret
// while a secret is being rolled, and a fake `v0` on sandbox events that must be ignored. Stripe's
// libraries default to a 5 minute tolerance.
export const STRIPE_SIGNATURE_HEADER = "stripe-signature";
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;
const SIGNATURE_SCHEME = "v1";
// The events Stripe sends when an account uninstalls the app (docs.stripe.com/stripe-apps/events).
// `app.install.deleted` is the older name, on endpoints pinned to an API version before 2026-09-30.
const UNINSTALL_EVENTS: Readonly<Record<string, true>> = {
  "apps.install.deleted": true,
  "app.install.deleted": true,
  "account.application.deauthorized": true,
};

const permissions: readonly Permission[] = [
  {
    scope: "event_read",
    access: "read",
    description: "Read payment, customer, subscription, and refund events to show them on your StackDash timeline",
  },
  {
    scope: "charge_read",
    access: "read",
    description: "Show succeeded, failed, and refunded payments on your StackDash timeline",
  },
  {
    scope: "customer_read",
    access: "read",
    description: "Show new customers on your StackDash timeline. StackDash does not store customer names or emails",
  },
  {
    scope: "subscription_read",
    access: "read",
    description: "Show new and canceled subscriptions on your StackDash timeline",
  },
  {
    scope: "balance_read",
    access: "read",
    description: "Read balance transactions to total Stripe fees and revenue. StackDash does not read your current balance",
  },
  // No `invoice_read` or `payout_read`: revenue comes from balance transactions, and no payout is
  // shown (#608).
];

const requestedScopes = permissions.map((permission) => permission.scope);

// Payment events use `charge.*` (covered by `charge_read`) instead of `payment_intent.*`, which
// may need `payment_intent_read` (Unverified #1).
// Exported, like `moneyMetrics` and `toActivityEvent` below, for the local simulator (#131).
export const timelineEvents = [
  {
    stripeType: "charge.succeeded",
    label: "Payment succeeded",
    description: "A payment on your Stripe account succeeded.",
    emoji: "💳",
  },
  {
    stripeType: "charge.failed",
    label: "Payment failed",
    description: "A payment on your Stripe account failed.",
    emoji: "🚫",
  },
  {
    stripeType: "charge.refunded",
    label: "Payment refunded",
    description: "A payment on your Stripe account was refunded in full or in part.",
    emoji: "↩️",
  },
  {
    stripeType: "customer.created",
    label: "New customer",
    description: "A customer was added to your Stripe account.",
    emoji: "🤝",
  },
  {
    stripeType: "customer.subscription.created",
    label: "Subscription created",
    description: "A subscription was created on your Stripe account.",
    emoji: "🔁",
  },
  {
    stripeType: "customer.subscription.deleted",
    label: "Subscription ended",
    description: "A subscription on your Stripe account ended.",
    emoji: "🚪",
  },
] as const;

// What the webhook endpoint listens to: the events the sync polls, so a pushed event and a polled
// one are the same Stripe event, and the two uninstall events.
const WEBHOOK_SUBSCRIPTIONS = [
  ...timelineEvents.map((event) => event.stripeType),
  "apps.install.deleted",
  "account.application.deauthorized",
];

// No `category` (#173): `customer.created` and `customer.subscription.created` are billing records,
// made at checkout or by an invoice whether or not someone signed up to the product, and a free
// signup makes neither. Counting them would mix payers into signups and count people twice
// beside the product's own auth provider, so the headline's signups leave them out.
const eventTypes: readonly EventType[] = timelineEvents.map((event) => ({
  id: `stripe.${event.stripeType}`,
  label: event.label,
  description: event.description,
  shownByDefault: true,
  emoji: event.emoji,
}));

// Achievements (#413): counts only, never amounts. The payment and subscription ids are shared
// with Polar: keep the ids, thresholds, and wording in step with Polar's (docs/adapters.md,
// "Achievements"). Polar has no customer event, so the customer ones are Stripe's own.
const achievements: readonly Achievement[] = [
  {
    id: "stripe.payments.first",
    title: "First Stripe payment recorded",
    publicTitle: "First Stripe payment recorded",
    description: "Earned when StackDash records the first successful Stripe payment.",
    rule: { kind: "event_count", typeIds: ["stripe.charge.succeeded"], count: 1 },
  },
  {
    id: "stripe.payments.10",
    title: "10 Stripe payments recorded",
    publicTitle: "10 Stripe payments recorded",
    description: "Earned when StackDash records the 10th successful Stripe payment.",
    rule: { kind: "event_count", typeIds: ["stripe.charge.succeeded"], count: 10 },
  },
  {
    id: "stripe.payments.100",
    title: "100 Stripe payments recorded",
    publicTitle: "100 Stripe payments recorded",
    description: "Earned when StackDash records the 100th successful Stripe payment.",
    rule: { kind: "event_count", typeIds: ["stripe.charge.succeeded"], count: 100 },
  },
  {
    id: "stripe.payments.1000",
    title: "1,000 Stripe payments recorded",
    publicTitle: "1,000 Stripe payments recorded",
    description: "Earned when StackDash records the 1,000th successful Stripe payment.",
    rule: { kind: "event_count", typeIds: ["stripe.charge.succeeded"], count: 1000 },
  },
  {
    id: "stripe.payments.payday",
    title: "Payday: 10 payments in one day",
    publicTitle: "Payday: 10 payments in one day",
    description: "Earned when StackDash records 10 successful Stripe payments on one London calendar day.",
    rule: { kind: "events_in_window", typeIds: ["stripe.charge.succeeded"], count: 10, window: "day" },
  },
  {
    id: "stripe.payments.while_you_slept",
    title: "While you slept: a payment between midnight and 5 am",
    publicTitle: "While you slept: a payment between midnight and 5 am",
    description: "Earned when StackDash records a successful Stripe payment between midnight and 5 am London time.",
    rule: { kind: "event_at_local_time", typeIds: ["stripe.charge.succeeded"], fromHour: 0, toHour: 5 },
  },
  {
    id: "stripe.subscriptions.first",
    title: "First Stripe subscription recorded",
    publicTitle: "First Stripe subscription recorded",
    description: "Earned when StackDash records the first new Stripe subscription.",
    rule: { kind: "event_count", typeIds: ["stripe.customer.subscription.created"], count: 1 },
  },
  {
    id: "stripe.subscriptions.10",
    title: "10 Stripe subscriptions recorded",
    publicTitle: "10 Stripe subscriptions recorded",
    description: "Earned when StackDash records the 10th new Stripe subscription.",
    rule: { kind: "event_count", typeIds: ["stripe.customer.subscription.created"], count: 10 },
  },
  {
    id: "stripe.customers.first",
    title: "First Stripe customer recorded",
    publicTitle: "First Stripe customer recorded",
    description: "Earned when StackDash records the first new Stripe customer.",
    rule: { kind: "event_count", typeIds: ["stripe.customer.created"], count: 1 },
  },
  {
    id: "stripe.customers.100",
    title: "100 Stripe customers recorded",
    publicTitle: "100 Stripe customers recorded",
    description: "Earned when StackDash records the 100th new Stripe customer.",
    rule: { kind: "event_count", typeIds: ["stripe.customer.created"], count: 100 },
  },
];

// "Stripe fees" per docs/providers/stripe.md (Fees). `application_fee` goes to a Connect platform, not Stripe.
// Whether these cover every processing fee is Unverified #11.
const FEE_DETAIL_TYPES: Readonly<Record<string, true>> = {
  stripe_fee: true,
  payment_method_passthrough_fee: true,
  tax: true,
};
// Fees billed as their own balance transactions, with a negative `amount`.
const FEE_TRANSACTION_TYPES: Readonly<Record<string, true>> = { stripe_fee: true, stripe_fx_fee: true, tax_fee: true };
// Gross payments and refunds (negative `amount`), so revenue is net of refunds.
const REVENUE_TRANSACTION_TYPES: Readonly<Record<string, true>> = {
  charge: true,
  payment: true,
  refund: true,
  payment_refund: true,
};

type ConnectedAccount = { stripeUserId: string; livemode: boolean };

/** The account and environment recorded at exchange time. Without them the credential is unusable. */
function connectedAccount(credential: OAuthCredential): ConnectedAccount {
  const stripeUserId = credential.metadata?.stripeUserId;
  const livemode = credential.metadata?.livemode;
  if (stripeUserId === undefined || (livemode !== "true" && livemode !== "false")) {
    throw new AuthRevokedError("Stripe credential is missing its account id or mode; reconnect Stripe");
  }
  return { stripeUserId, livemode: livemode === "true" };
}

/**
 * The exchange and refreshes use the app owner's secret key for the install's environment.
 * Test mode installs fall back to the main key so a development setup can put a test key there.
 */
function secretKeyFor(livemode: boolean, client: OAuthClient): Secret {
  if (livemode) return client.clientSecret;
  return client.extra[TEST_SECRET_KEY] ?? client.clientSecret;
}

/**
 * The install link set in STRIPE_APP_EXTERNAL_TEST_LINK (#754), copied from the app's External test
 * tab. Stripe shows where to copy it but documents no path for it
 * (https://docs.stripe.com/stripe-apps/test-app, "Set up an external test"), so any https link under
 * the Marketplace's OAuth path is taken and nothing else (Unverified #15): the connect start never
 * sends a user to another host. Throws for any other value; the message names the variable, never
 * the value.
 */
export function parseExternalTestLink(value: string): URL {
  const trimmed = value.trim();
  // `new URL` lowercases the host, drops the default port, and resolves dot segments, so
  // `/oauth/v2/../x` is checked as `/x`, and a user name or another port moves the prefix: all refused.
  // It keeps an encoded `/` or `\` as written, so `/oauth/v2/..%2fx` would pass the prefix and leave
  // the path wherever the server decodes it first: refused too.
  const url = URL.canParse(trimmed) ? new URL(trimmed) : null;
  if (url === null || !url.href.startsWith(INSTALL_LINK_PREFIX) || /%2f|%5c/i.test(url.pathname)) {
    throw new Error(
      `${STRIPE_EXTERNAL_TEST_LINK_ENV} must be the app's external test install link, starting with ${INSTALL_LINK_PREFIX}. Copy it again from the External test tab of the app in the Stripe Dashboard, or remove it to use the public link.`,
    );
  }
  return url;
}

function requestToken(ctx: AdapterContext, secretKey: Secret, body: URLSearchParams): Promise<TokenResponse> {
  return fetchJson(
    ctx,
    TOKEN_URL,
    {
      method: "POST",
      headers: {
        // Basic auth: secret key as username, empty password. `client_id` is not sent.
        Authorization: `Basic ${btoa(`${secretKey.reveal()}:`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
    TokenResponseSchema,
  );
}

function credentialFromToken(token: TokenResponse, issuedAt: Date): OAuthCredential {
  return {
    accessToken: new Secret(token.access_token),
    refreshToken: new Secret(token.refresh_token),
    expiresAt: new Date(issuedAt.getTime() + ACCESS_TOKEN_LIFETIME_MS),
    scopes: token.scope.split(" ").filter((scope) => scope.length > 0),
    tokenType: token.token_type,
    metadata: { stripeUserId: token.stripe_user_id, livemode: String(token.livemode) },
  };
}

/**
 * True when the token endpoint refused the key or code (any 4xx except a rate limit), the case
 * where a code from a test mode link meets the live key. The exact error is Unverified #5.
 */
function isTokenRejection(error: unknown): boolean {
  if (!(error instanceof AdapterError)) return false;
  if (error.code === "auth_revoked" || error.code === "permission_missing") return true;
  return error.code === "invalid_response" && error.status !== undefined && error.status >= 400 && error.status < 500;
}

async function stripeGet<T>(
  ctx: AdapterContext,
  credential: OAuthCredential,
  url: string,
  params: URLSearchParams,
  schema: z.ZodType<T>,
  permission: string,
): Promise<T> {
  const target = new URL(url);
  target.search = params.toString();
  try {
    return await fetchJson(
      ctx,
      target,
      {
        method: "GET",
        // The token is scoped to the installing account, so no `Stripe-Account` header.
        headers: { Authorization: `Bearer ${credential.accessToken.reveal()}`, "Stripe-Version": STRIPE_VERSION },
      },
      schema,
    );
  } catch (error) {
    if (error instanceof PermissionMissingError && error.missingScopes.length === 0) {
      throw new PermissionMissingError(`Stripe refused ${url}; the app needs ${permission}`, [permission], {
        cause: error,
        status: 403,
        endpoint: url,
      });
    }
    throw error;
  }
}

type Paged<T> = { items: T[]; truncated: boolean; pages: number };

/** Cursor pagination, newest first, capped at `maxPages`. */
async function listPages<T extends { id: string }>(
  ctx: AdapterContext,
  credential: OAuthCredential,
  url: string,
  baseParams: URLSearchParams,
  schema: z.ZodType<StripeList<T>>,
  permission: string,
  maxPages = MAX_PAGES,
): Promise<Paged<T>> {
  const items: T[] = [];
  let startingAfter: string | undefined;
  for (let page = 1; page <= maxPages; page += 1) {
    const params = new URLSearchParams(baseParams);
    params.set("limit", String(PAGE_LIMIT));
    if (startingAfter !== undefined) params.set("starting_after", startingAfter);
    const list = await stripeGet(ctx, credential, url, params, schema, permission);
    items.push(...list.data);
    const last = list.data.at(-1);
    if (!list.has_more || last === undefined) return { items, truncated: false, pages: page };
    startingAfter = last.id;
  }
  return { items, truncated: true, pages: maxPages };
}

type MetricWindow = { key: "month" | "last_30_days"; label: string; start: Date; end: Date };

function metricWindows(now: Date): MetricWindow[] {
  const windows: MetricWindow[] = [];
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  // At the first instant of a month the period would be empty, which a timeframe cannot be.
  if (monthStart.getTime() < now.getTime()) {
    windows.push({ key: "month", label: "this month", start: monthStart, end: now });
  }
  windows.push({ key: "last_30_days", label: "last 30 days", start: new Date(now.getTime() - 30 * DAY_MS), end: now });
  return windows;
}

type Totals = { feesMinor: bigint; revenueMinor: bigint };

function addTo(totals: Map<string, Totals>, currency: string, field: keyof Totals, amountMinor: bigint): void {
  const current = totals.get(currency) ?? { feesMinor: 0n, revenueMinor: 0n };
  current[field] += amountMinor;
  totals.set(currency, current);
}

/**
 * Per currency, never across currencies. Stripe amounts are already integers in the smallest
 * currency unit, so they are summed exactly as bigints and nothing is rounded.
 */
function addTransaction(totals: Map<string, Totals>, transaction: BalanceTransaction): void {
  for (const detail of transaction.fee_details) {
    if (FEE_DETAIL_TYPES[detail.type] === true) {
      addTo(totals, detail.currency, "feesMinor", BigInt(detail.amount));
    }
  }
  if (FEE_TRANSACTION_TYPES[transaction.type] === true) {
    addTo(totals, transaction.currency, "feesMinor", -BigInt(transaction.amount));
  }
  if (REVENUE_TRANSACTION_TYPES[transaction.type] === true) {
    addTo(totals, transaction.currency, "revenueMinor", BigInt(transaction.amount));
  }
}

function totalsByCurrency(transactions: readonly BalanceTransaction[], window: MetricWindow): Map<string, Totals> {
  const totals = new Map<string, Totals>();
  const startMs = window.start.getTime();
  const endMs = window.end.getTime();
  for (const transaction of transactions) {
    const createdMs = transaction.created * 1000;
    if (createdMs < startMs || createdMs > endMs) continue;
    addTransaction(totals, transaction);
  }
  return totals;
}

type PastDay = { forDate: string; start: Date; end: Date; totals: Map<string, Totals> };

/**
 * Each whole UTC day from `firstDayMs` to the day before `now`, with its totals by the rules of
 * `totalsByCurrency`, in one pass over the transactions. A day without transactions is still a
 * day: its currencies are stated as zero, so the headline sees every day of the month covered.
 */
function pastDays(transactions: readonly BalanceTransaction[], firstDayMs: number, now: Date): PastDay[] {
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = new Map<number, PastDay>();
  for (let startMs = firstDayMs; startMs < todayMs; startMs += DAY_MS) {
    const start = new Date(startMs);
    days.set(startMs, { forDate: start.toISOString().slice(0, 10), start, end: new Date(startMs + DAY_MS), totals: new Map() });
  }
  for (const transaction of transactions) {
    const createdMs = transaction.created * 1000;
    const day = days.get(createdMs - (createdMs % DAY_MS));
    if (day !== undefined) addTransaction(day.totals, transaction);
  }
  return [...days.values()];
}

function toSafeMinor(amountMinor: bigint): number {
  if (amountMinor > BigInt(Number.MAX_SAFE_INTEGER) || amountMinor < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new InvalidResponseError("Stripe amounts add up to more than can be stored", {
      endpoint: BALANCE_TRANSACTIONS_URL,
    });
  }
  return Number(amountMinor);
}

/**
 * What a balance transaction read covers, past `now`'s windows:
 * - `backfillFrom`: an account's first sync (`SyncInput.backfillFrom`), which states each whole UTC
 *   day from it to yesterday as a daily amount of this month's keys (docs/adapters.md, "Past days
 *   on the first sync").
 * - `stoppedAtMs`: the `created` time of the oldest transaction read, when the read stopped at the
 *   page cap. Pages are newest first, so every transaction after it was read, and only a window or
 *   day starting after it is complete; the rest are left out rather than understated.
 */
export type MoneyCoverage = Readonly<{ backfillFrom?: string | undefined; stoppedAtMs?: number | undefined }>;

export function moneyMetrics(
  transactions: readonly BalanceTransaction[],
  now: Date,
  externalAccountId: string,
  ctx: AdapterContext,
  { backfillFrom, stoppedAtMs }: MoneyCoverage = {},
): AdapterMetric[] {
  const complete = (start: Date) => stoppedAtMs === undefined || start.getTime() > stoppedAtMs;
  const allWindows = metricWindows(now).map((window) => ({ window, totals: totalsByCurrency(transactions, window) }));
  // A past day is a daily amount of this month's keys, so it needs this month's reading.
  const allDays =
    backfillFrom === undefined || !allWindows.some(({ window }) => window.key === "month" && complete(window.start))
      ? []
      : pastDays(transactions, Date.parse(`${backfillFrom}T00:00:00.000Z`), now);
  // A currency active in any window or past day gets every window, zero where nothing happened,
  // so each past day has its key's live reading in the batch. A window or day the read stopped
  // partway through still proves its currencies active, so they are taken before it is dropped:
  // otherwise a currency's keys would come and go with where the page cap fell.
  const currencies = [...new Set([...allWindows, ...allDays].flatMap(({ totals }) => [...totals.keys()]))].sort();
  const perWindow = allWindows.filter(({ window }) => complete(window.start));
  const days = allDays.filter((day) => complete(day.start));
  const provenance = { source: "provider_api", endpoint: BALANCE_TRANSACTIONS_URL } as const;
  const metrics: AdapterMetric[] = [];

  // Live readings first: a past day's fees are stated only when this month's are.
  const spans = [
    ...perWindow.map(({ window, totals }) => ({ ...window, totals, forDate: undefined })),
    ...days.map((day) => ({ ...day, key: "month" as const, label: day.forDate })),
  ];
  const liveFees = new Set<string>();
  for (const { key, label, start, end, totals, forDate } of spans) {
    const timeframe = { type: "period", start, end } as const;
    const past = forDate === undefined ? {} : { forDate };
    for (const currency of currencies) {
      const { feesMinor, revenueMinor } = totals.get(currency) ?? { feesMinor: 0n, revenueMinor: 0n };
      const suffix = `${key}.${currency.toLowerCase()}`;
      const feesKey = `stripe.fees.${suffix}`;
      // Fee credits are netted into the total; a net credit cannot be shown as spend.
      if (feesMinor < 0n) {
        ctx.logger.warn("stripe.fees.net_credit", forDate === undefined ? { window: key, currency } : { forDate, currency });
      } else if (forDate === undefined || liveFees.has(feesKey)) {
        if (forDate === undefined) liveFees.add(feesKey);
        metrics.push({
          kind: "verified_spend",
          metricKey: feesKey,
          label: `Stripe fees, ${label} (${currency})`,
          timeframe,
          externalAccountId,
          retrievedAt: now,
          provenance,
          amountMinor: toSafeMinor(feesMinor),
          currency,
          ...past,
        });
      }
      metrics.push({
        kind: "revenue",
        metricKey: `stripe.revenue.${suffix}`,
        label: `Revenue net of refunds, ${label} (${currency})`,
        timeframe,
        externalAccountId,
        retrievedAt: now,
        provenance,
        amountMinor: toSafeMinor(revenueMinor),
        currency,
        ...past,
      });
    }
  }
  return metrics;
}

async function syncMoney(
  credential: OAuthCredential,
  externalAccountId: string,
  backfillFrom: string | undefined,
  ctx: AdapterContext,
): Promise<AdapterMetric[]> {
  const now = ctx.now();
  const starts = metricWindows(now).map((window) => window.start.getTime());
  // The first sync reads from 00:00 UTC on `backfillFrom` too, within the same page cap.
  if (backfillFrom !== undefined) starts.push(Date.parse(`${backfillFrom}T00:00:00.000Z`));
  // Totals cover whole windows, so every sync reads the window again; no cursor here.
  const params = new URLSearchParams({ "created[gte]": String(Math.floor(Math.min(...starts) / 1000)) });
  const { items, truncated } = await listPages(
    ctx,
    credential,
    BALANCE_TRANSACTIONS_URL,
    params,
    stripeListSchema(BalanceTransactionSchema),
    "balance_read",
  );
  // "The transactions return in sorted order, with the most recent transactions appearing first"
  // (API reference, List all balance transactions), so the last one read is the oldest.
  const oldest = items.at(-1);
  if (truncated) {
    // Only the windows and days after the oldest transaction read are complete; partial totals
    // would understate fees and revenue, so the others are not reported.
    ctx.logger.warn("stripe.balance_transactions.truncated", {
      maxPages: MAX_PAGES,
      pageLimit: PAGE_LIMIT,
      ...(oldest === undefined ? {} : { oldestCreatedSeconds: oldest.created }),
    });
  }
  const stoppedAtMs = truncated ? (oldest?.created ?? Number.POSITIVE_INFINITY) * 1000 : undefined;
  return moneyMetrics(items, now, externalAccountId, ctx, { backfillFrom, stoppedAtMs });
}

function parseObject<T>(schema: z.ZodType<T>, value: unknown, eventType: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new InvalidResponseError(`Stripe ${eventType} event has an unexpected object shape`, {
      cause: parsed.error,
      endpoint: EVENTS_URL,
    });
  }
  return parsed.data;
}

// Stripe's charge `failure_code` values (https://docs.stripe.com/error-codes) as plain sentences
// (#261). A code missing here reads as UNKNOWN_FAILURE: the code itself is never shown, so a
// provider internal never reaches the timeline, and nor can text that is not one of Stripe's codes.
// A Map rather than a Record because the key comes from Stripe: `constructor` must not find
// Object.prototype.
const FAILURE_SENTENCES: ReadonlyMap<string, string> = new Map([
  ["account_closed", "The customer's bank account is closed."],
  ["authentication_required", "The payment needed the customer to authenticate, and they did not."],
  ["bank_account_declined", "The bank account cannot be charged: it is not verified yet or not supported."],
  ["card_decline_rate_limit_exceeded", "The card had too many declines in a row. Stripe allows another try after 24 hours."],
  ["card_declined", "The card issuer declined the payment."],
  ["debit_not_authorized", "The customer told their bank the payment was not authorized."],
  ["expired_card", "The card has expired."],
  ["incorrect_cvc", "The card's security code was incorrect."],
  ["incorrect_number", "The card number was incorrect."],
  ["incorrect_zip", "The card's postal code was incorrect."],
  ["insufficient_funds", "The customer's account did not have enough funds."],
  ["invalid_cvc", "The card's security code was invalid."],
  ["invalid_expiry_month", "The card's expiration month was invalid."],
  ["invalid_expiry_year", "The card's expiration year was invalid."],
  ["invalid_number", "The card number was invalid."],
  ["no_account", "The bank account could not be found."],
  ["processing_error", "An error occurred while processing the card."],
]);
const UNKNOWN_FAILURE = "Stripe gave a reason StackDash does not recognize. Open the payment in your Stripe Dashboard to see it.";

type TimelineEntry = { severity: EventSeverity; title: string; body?: string };

function timelineEntry(event: StripeEvent): TimelineEntry | undefined {
  const type = event.type;
  const object = event.data.object;
  switch (type) {
    case "charge.succeeded": {
      const charge = parseObject(ChargeObjectSchema, object, type);
      return { severity: "success", title: titleWithAmount("Payment succeeded", charge.amount, charge.currency) };
    }
    case "charge.failed": {
      const charge = parseObject(ChargeObjectSchema, object, type);
      const title = titleWithAmount("Payment failed", charge.amount, charge.currency);
      const code = charge.failure_code;
      return code === undefined || code === null
        ? { severity: "warning", title }
        : { severity: "warning", title, body: FAILURE_SENTENCES.get(code) ?? UNKNOWN_FAILURE };
    }
    case "charge.refunded": {
      const { amount, amount_refunded: refundedMinor, currency, refunded } = parseObject(ChargeObjectSchema, object, type);
      // A full refund returns the whole amount, so either field gives it.
      if (refunded !== false) return { severity: "info", title: titleWithAmount("Payment refunded", refundedMinor ?? amount, currency) };
      // `amount_refunded` totals every refund of the charge so far, not just this one, and the
      // title says so: a second partial refund would otherwise read as one refund of the total.
      const ofAmount =
        refundedMinor === undefined || amount === undefined || currency === undefined ? "" : ` of ${formatMoney(amount, currency)} so far`;
      return { severity: "info", title: `${titleWithAmount("Payment partially refunded", refundedMinor, currency)}${ofAmount}` };
    }
    case "customer.created":
      parseObject(CustomerObjectSchema, object, type);
      return { severity: "info", title: "New customer" };
    case "customer.subscription.created":
      parseObject(SubscriptionObjectSchema, object, type);
      return { severity: "success", title: "Subscription created" };
    case "customer.subscription.deleted":
      parseObject(SubscriptionObjectSchema, object, type);
      return { severity: "warning", title: "Subscription ended" };
    default:
      return undefined;
  }
}

export function toActivityEvent(event: StripeEvent, externalAccountId: string): ActivityEvent | undefined {
  const entry = timelineEntry(event);
  if (entry === undefined) return undefined;
  return {
    typeId: `stripe.${event.type}`,
    occurredAt: new Date(event.created * 1000),
    severity: entry.severity,
    title: entry.title,
    ...(entry.body === undefined ? {} : { body: entry.body }),
    externalAccountId,
    // Stripe event ids are stable across polls; the store upserts on them.
    dedupeKey: event.id,
  };
}

/**
 * The cursor is the `created` (Unix seconds) of the newest event seen. While a read that stopped at
 * the page cap catches up (#724), it is JSON instead, with the same time as `newest` and the events
 * still to read: created from `backfill.since` to `backfill.until`, both inclusive, the second the
 * read stopped in.
 */
const BackfillCursorSchema = z.strictObject({
  v: z.literal(2),
  newest: z.int().nonnegative(),
  backfill: z.strictObject({ since: z.int().nonnegative(), until: z.int().nonnegative() }),
});
type EventsCursor = Readonly<{ newest: number; backfill?: Readonly<{ since: number; until: number }> | undefined }>;

function parseCursor(cursor: string | undefined, ctx: AdapterContext): EventsCursor | undefined {
  if (cursor === undefined) return undefined;
  if (/^\d{1,12}$/.test(cursor)) return { newest: Number(cursor) };
  let json: unknown;
  try {
    json = JSON.parse(cursor);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const parsed = BackfillCursorSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  ctx.logger.warn("stripe.events.cursor_invalid", {});
  return undefined;
}

/** The first UTC date whose whole day falls at or after `seconds`: that day when it is 00:00 UTC. */
function firstWholeUtcDay(seconds: number): string {
  return new Date(Math.ceil((seconds * 1000) / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

type EventsSync = { events: ActivityEvent[]; cursor: string; coveredFrom: string | undefined };
type EventsRead = Readonly<{ newest: number | undefined; oldest: number | undefined; truncated: boolean; pages: number }>;

/** The timeline events created from `since`, and up to `until` when set, newest first, into `events`. */
async function readEvents(
  credential: OAuthCredential,
  externalAccountId: string,
  range: Readonly<{ since: number; until?: number | undefined }>,
  maxPages: number,
  events: Map<string, ActivityEvent>,
  ctx: AdapterContext,
): Promise<EventsRead> {
  // `gte` and `lte` repeat the boundary seconds; the dedupe key absorbs the overlap.
  const params = new URLSearchParams({ "created[gte]": String(range.since) });
  if (range.until !== undefined) params.set("created[lte]", String(range.until));
  for (const event of timelineEvents) params.append("types[]", event.stripeType);

  const { items, truncated, pages } = await listPages(ctx, credential, EVENTS_URL, params, stripeListSchema(EventSchema), "event_read", maxPages);
  if (truncated) {
    // Newest first, so the oldest events of this window were not read.
    ctx.logger.warn("stripe.events.truncated", { maxPages: MAX_PAGES, pageLimit: PAGE_LIMIT, sinceSeconds: range.since });
  }
  for (const item of items) {
    const event = toActivityEvent(item, externalAccountId);
    if (event !== undefined) events.set(event.dedupeKey, event);
  }
  const created = items.map((item) => item.created);
  return {
    newest: created.length === 0 ? undefined : Math.max(...created),
    oldest: created.length === 0 ? undefined : Math.min(...created),
    truncated,
    pages,
  };
}

/**
 * At most MAX_PAGES pages per sync, newest first. `GET /v1/events` keeps 30 days, so an account's
 * first sync, or one whose cursor came back unreadable, reads those, not the 62 days other
 * providers backfill, and its events are covered from the first whole UTC day of them once the
 * read reaches its start (decision on #724). A read that stops at the page cap keeps where it
 * stopped: each later sync reads the events since its cursor first, then goes on with the rest in
 * the pages left. Days age out of the 30 days meanwhile, so the day covered from is the first
 * whole one still kept when the read gets there.
 */
async function syncEvents(
  credential: OAuthCredential,
  input: Pick<SyncInput, "externalAccountId" | "cursor" | "backfillFrom">,
  ctx: AdapterContext,
): Promise<EventsSync> {
  const now = ctx.now();
  const retentionStart = Math.floor(now.getTime() / 1000) - EVENTS_RETENTION_SECONDS;
  const previous = parseCursor(input.cursor, ctx);
  const events = new Map<string, ActivityEvent>();
  const done = (newest: number, backfill: EventsCursor["backfill"], coveredFrom?: string): EventsSync => ({
    events: [...events.values()],
    cursor: backfill === undefined ? String(newest) : JSON.stringify({ v: 2, newest, backfill }),
    coveredFrom,
  });

  if (previous === undefined) {
    const since = Math.max(utcDayStartMs(eventsBackfillFrom(input.backfillFrom, now)) / 1000, retentionStart);
    const read = await readEvents(credential, input.externalAccountId, { since }, MAX_PAGES, events, ctx);
    const newest = Math.max(since, read.newest ?? since);
    return read.truncated && read.oldest !== undefined
      ? done(newest, { since, until: read.oldest })
      : done(newest, undefined, firstWholeUtcDay(since));
  }

  if (previous.newest < retentionStart) {
    // Events older than 30 days are gone from the API; the timeline has a gap.
    ctx.logger.warn("stripe.events.gap", { cursorSeconds: previous.newest, retentionStartSeconds: retentionStart });
  }
  const since = Math.max(previous.newest, retentionStart);
  const forward = await readEvents(credential, input.externalAccountId, { since }, MAX_PAGES, events, ctx);
  const newest = Math.max(since, forward.newest ?? since);
  const { backfill } = previous;
  if (backfill === undefined) return done(newest, undefined);
  // New events filled every page: the backfill goes on from where they stopped instead, so none
  // between there and the cursor is skipped.
  if (forward.truncated && forward.oldest !== undefined) return done(newest, { since: backfill.since, until: forward.oldest });
  const pagesLeft = MAX_PAGES - forward.pages;
  if (pagesLeft === 0) return done(newest, backfill);
  const restSince = Math.max(backfill.since, retentionStart);
  const rest = await readEvents(credential, input.externalAccountId, { since: restSince, until: backfill.until }, pagesLeft, events, ctx);
  return rest.truncated && rest.oldest !== undefined
    ? done(newest, { since: backfill.since, until: rest.oldest })
    : done(newest, undefined, firstWholeUtcDay(restSince));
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

/* Webhook -------------------------------------------------------------------------------------- */

/**
 * The hex `v1` signature Stripe sends for a delivery: HMAC-SHA256 of `<t>.<raw body>`, keyed with the
 * endpoint's signing secret. Signed as bytes, never decoded first: decoding would map invalid UTF-8
 * onto U+FFFD and let two different bodies share one signature.
 */
function webhookSignature(secret: Secret, timestamp: string, rawBody: Uint8Array): string {
  return hmacHex("sha256", secret, Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), rawBody]));
}

/**
 * The `Stripe-Signature` header Stripe would send for `rawBody` at `timestampSeconds`. For tests and
 * the e2e suite, which play Stripe.
 */
export function signStripeWebhook({ secret, rawBody, timestampSeconds }: { secret: string; rawBody: string; timestampSeconds: number }): string {
  const timestamp = String(timestampSeconds);
  return `t=${timestamp},${SIGNATURE_SCHEME}=${webhookSignature(new Secret(secret), timestamp, new TextEncoder().encode(rawBody))}`;
}

type SignatureHeader = Readonly<{ timestamp: string | undefined; signatures: readonly string[] }>;

/**
 * Splits the header on `,` and each element on its first `=`. Keeps `t` and every `v1`, and drops
 * every other scheme (`v0`), so a downgrade to a weaker scheme is never checked. A second `t` makes
 * the timestamp ambiguous, so the header has none.
 */
function parseSignatureHeader(value: string): SignatureHeader {
  let timestamp: string | undefined;
  let timestamps = 0;
  const signatures: string[] = [];
  for (const element of value.split(",")) {
    const separator = element.indexOf("=");
    if (separator === -1) continue;
    const prefix = element.slice(0, separator).trim();
    const entry = element.slice(separator + 1).trim();
    if (prefix === "t") {
      timestamps += 1;
      timestamp = entry;
    } else if (prefix === SIGNATURE_SCHEME && entry.length > 0) {
      signatures.push(entry);
    }
  }
  return { timestamp: timestamps === 1 ? timestamp : undefined, signatures };
}

/** The verified body's event id, or undefined when the body is not an event with a usable id. */
function readEventId(rawBody: Uint8Array): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(rawBody));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  const parsed = WebhookEventIdSchema.safeParse(raw);
  return parsed.success ? parsed.data.id : undefined;
}

/**
 * The header, then every `v1` against the expected signature in constant time, then the tolerance,
 * in the order of Stripe's manual verification steps. The body is read for its event id only once
 * the signature has matched.
 */
function verifyStripeWebhook({ headers, rawBody }: WebhookRequest, secret: Secret, now: Date): WebhookVerification {
  const header = headers.get(STRIPE_SIGNATURE_HEADER);
  if (header === null || header.trim() === "") return { ok: false, reason: "missing_signature" };
  const { timestamp, signatures } = parseSignatureHeader(header);
  if (signatures.length === 0) return { ok: false, reason: "missing_signature" };
  if (timestamp === undefined || !/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "malformed" };
  const expected = webhookSignature(secret, timestamp, rawBody);
  // Every entry is compared, so the time taken does not say which one matched.
  let matched = false;
  for (const signature of signatures) matched = safeEqual(signature, expected) || matched;
  if (!matched) return { ok: false, reason: "bad_signature" };
  if (!isFresh(Number(timestamp), now, STRIPE_WEBHOOK_TOLERANCE_SECONDS)) return { ok: false, reason: "stale" };
  const deliveryId = readEventId(rawBody);
  if (deliveryId === undefined) return { ok: false, reason: "malformed" };
  return { ok: true, deliveryId };
}

/**
 * Maps a verified delivery with `toActivityEvent`, the sync's own mapping and allowlists, so a pushed
 * event and the same event polled later share a dedupe key (the Stripe event id) and the timeline
 * stores it once. Nothing from `data.object` outlives this function but the allowlisted fields.
 */
function parseStripeWebhook({ rawBody }: WebhookRequest, ctx: AdapterContext): WebhookOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(rawBody));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { kind: "ignored", reason: "body is not JSON" };
  }
  const parsed = WebhookEventSchema.safeParse(raw);
  if (!parsed.success) return { kind: "ignored", reason: "not a Stripe event" };
  const event = parsed.data;
  if (event.account === undefined) return { kind: "ignored", reason: "an event on the app owner's own account, not an install's" };
  // A Stripe account id is the same in live and test mode, so every outcome names its mode from the
  // event's `livemode` (#481), and the webhook job keeps it to connections of that mode: a live
  // payment never reaches a test mode connection of the account, and a test mode uninstall never
  // revokes a live one. `livemode: false` does not say which kind of sandbox sent it
  // (https://docs.stripe.com/stripe-apps/build-backend#event-behavior-depends-on-install-mode), but
  // the app is not sandbox compatible (docs/providers/stripe.md, Test mode, live mode, and
  // sandboxes), so a non-live event here is from the test mode sandbox. Stripe sends one to the
  // test mode endpoint, and to the live one too for an account that installed the app in both modes
  // (https://docs.stripe.com/stripe-apps/handling-modes#webhooks). The two copies are expected to
  // share an event id, which makes the second a duplicate, but no Stripe page says so: Unverified
  // item 13 in docs/providers/stripe.md says what happens if they do not.
  const mode = event.livemode ? "live" : "test";
  if (UNINSTALL_EVENTS[event.type] === true) {
    return { kind: "uninstalled", externalAccountId: event.account, mode, occurredAt: new Date(event.created * 1000) };
  }
  let activity: ActivityEvent | undefined;
  try {
    activity = toActivityEvent(event, event.account);
  } catch (error) {
    // An object the allowlist rejects. A 4xx would have Stripe retry the same body for three days
    // and then disable the endpoint, so it is acknowledged and dropped; polling reads the event too
    // and fails its sync with the same error. Logged by type only: the object holds personal data.
    if (!(error instanceof InvalidResponseError)) throw error;
    ctx.logger.warn("stripe.webhook.object_rejected", { eventType: event.type });
    return { kind: "ignored", reason: "event object does not match the allowlist" };
  }
  if (activity === undefined) return { kind: "ignored", reason: "event type is not on the timeline" };
  return { kind: "events", externalAccountId: event.account, mode, events: [activity] };
}

/* Adapter -------------------------------------------------------------------------------------- */

export const stripeAdapter: ProviderAdapter = {
  id: "stripe",
  displayName: PROVIDER_NAMES.stripe,
  capabilities: {
    oauth: true,
    polling: true,
    usage: false,
    spending: true,
    allowance: false,
    credits: false,
    revenue: true,
    events: true,
  },
  permissions,
  dataCollected: [
    "Stripe fees per currency, this month and last 30 days",
    "Revenue net of refunds per currency, this month and last 30 days",
    "Payment, refund, new customer, and subscription events with Stripe ids, dates, and each payment's amount and currency",
    "Never customer names, emails, addresses, or card details",
  ],
  eventTypes,
  achievements,
  oauth: {
    authorizeUrl: AUTHORIZE_URL,
    tokenUrl: TOKEN_URL,
    // Permissions are fixed by the app manifest, not sent on the install link.
    scopes: requestedScopes,
    pkce: false,
    clientIdEnv: "STRIPE_APP_CLIENT_ID",
    // Stripe Apps have no client secret; the app owner's live secret key takes that role.
    clientSecretEnv: "STRIPE_APP_SECRET_KEY",
    // Optional: the test mode key is only needed to support installs from the test mode link, and
    // the external test link only until Stripe publishes the app.
    extraEnv: { [TEST_SECRET_KEY]: "STRIPE_APP_TEST_SECRET_KEY", [EXTERNAL_TEST_LINK_KEY]: STRIPE_EXTERNAL_TEST_LINK_ENV },
    optionalExtraKeys: [TEST_SECRET_KEY, EXTERNAL_TEST_LINK_KEY],
  },
  pollIntervalSeconds: 3600,
  // App-level: a live mode and a test mode endpoint on the app owner's account, at the same URL,
  // receive every install's events. Each has its own signing secret (#481); see `parseStripeWebhook`
  // for how a delivery reaches only connections of its mode.
  webhooks: {
    registration: { kind: "app", secretEnv: "STRIPE_WEBHOOK_SECRET", testModeSecretEnv: "STRIPE_WEBHOOK_TEST_SECRET" },
    subscriptions: WEBHOOK_SUBSCRIPTIONS,
    verify: verifyStripeWebhook,
    parse: parseStripeWebhook,
  },

  // The external test link when the instance sets one, else the public link. A `client_id` the link
  // carries is kept: Stripe's public links carry a different one per environment, and whether an
  // external test link carries its environment's is Unverified #4. A missing or empty one is
  // STRIPE_APP_CLIENT_ID. `redirect_uri` and `state` are always this start's.
  buildAuthorizeUrl({ client, state, redirectUri }) {
    const externalTestLink = client.extra[EXTERNAL_TEST_LINK_KEY];
    const url = externalTestLink === undefined ? new URL(AUTHORIZE_URL) : parseExternalTestLink(externalTestLink.reveal());
    if (!url.searchParams.get("client_id")) url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    return url;
  },

  async exchangeCode(input, ctx) {
    // Stripe sends only `code` and `state` to the callback; the environment is learned from `livemode`.
    const body = new URLSearchParams({ grant_type: "authorization_code", code: input.code });
    const issuedAt = ctx.now();
    const testKey = ctx.client.extra[TEST_SECRET_KEY];
    let token: TokenResponse;
    try {
      token = await requestToken(ctx, ctx.client.clientSecret, body);
    } catch (error) {
      // The contract does not carry which install link was used, so a code the live key cannot
      // redeem is retried with the test mode key. A failed exchange does not consume the code.
      if (testKey === undefined || !isTokenRejection(error)) throw error;
      ctx.logger.info("stripe.oauth.exchange_with_test_key", {});
      token = await requestToken(ctx, testKey, body);
    }
    return credentialFromToken(token, issuedAt);
  },

  /**
   * Refresh tokens rotate: the old one dies on use. Callers must serialize refreshes per
   * connection (lock, re-read, refresh only if still needed, store all three values in one
   * transaction); a failed store after this returns means the connection needs reconnecting.
   */
  async refreshTokens(credential, ctx) {
    const account = connectedAccount(credential);
    if (credential.refreshToken === undefined) {
      throw new AuthRevokedError("Stripe credential has no refresh token; reconnect Stripe", { endpoint: TOKEN_URL });
    }
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: credential.refreshToken.reveal() });
    const issuedAt = ctx.now();
    let token: TokenResponse;
    try {
      token = await requestToken(ctx, secretKeyFor(account.livemode, ctx.client), body);
    } catch (error) {
      // A used, expired, or revoked refresh token is most likely a 400 `invalid_grant` (Unverified #5).
      if (error instanceof InvalidResponseError && error.status === 400) {
        throw new AuthRevokedError("Stripe rejected the refresh token; reconnect Stripe", {
          cause: error,
          status: 400,
          endpoint: TOKEN_URL,
        });
      }
      throw error;
    }
    if (token.stripe_user_id !== account.stripeUserId || token.livemode !== account.livemode) {
      throw new InvalidResponseError("Stripe refreshed a token for a different account or mode", {
        endpoint: TOKEN_URL,
      });
    }
    return credentialFromToken(token, issuedAt);
  },

  // The grant's mode, recorded at exchange time (#481). Null rather than a throw for a credential
  // without it: such a credential's sync asks for a reconnect (`connectedAccount`), which records one.
  modeOf(credential) {
    const livemode = credential.metadata?.livemode;
    return livemode === "true" ? "live" : livemode === "false" ? "test" : null;
  },

  // No revoke: Stripe Apps OAuth documents no revocation endpoint (Unverified #8).

  async listAccounts(credential): Promise<ExternalAccount[]> {
    // The grant is for exactly one account, recorded at exchange time; no API call is needed.
    const account = connectedAccount(credential);
    return [
      {
        externalId: account.stripeUserId,
        displayName: account.livemode
          ? `Stripe account ${account.stripeUserId}`
          : `Stripe account ${account.stripeUserId} (test mode)`,
        kind: "account",
      },
    ];
  },

  detectMissingPermissions(grant) {
    if (grant.scopes.includes(GRANT_SCOPE)) return [];
    return requestedScopes.filter((scope) => !grant.scopes.includes(scope));
  },

  async sync(input: SyncInput, ctx: OAuthContext): Promise<SyncResult> {
    const account = connectedAccount(input.credential);
    if (input.externalAccountId !== account.stripeUserId) {
      throw new Error("Stripe sync was asked for an account this credential does not belong to");
    }
    const [money, timeline] = await Promise.all([
      settle(syncMoney(input.credential, input.externalAccountId, input.backfillFrom, ctx)),
      settle(syncEvents(input.credential, input, ctx)),
    ]);

    const partialErrors: PermissionMissingError[] = [];
    if (!money.ok) partialErrors.push(money.error);
    if (!timeline.ok) partialErrors.push(timeline.error);
    // An unreadable timeline keeps the previous cursor so the next sync resumes from it.
    const cursor = timeline.ok ? timeline.value.cursor : input.cursor;

    return {
      metrics: money.ok ? money.value : [],
      events: timeline.ok ? timeline.value.events : [],
      ...(cursor === undefined ? {} : { cursor }),
      ...(timeline.ok && timeline.value.coveredFrom !== undefined ? { eventsCoveredFrom: timeline.value.coveredFrom } : {}),
      ...(partialErrors.length === 0 ? {} : { partialErrors }),
    };
  },
};
