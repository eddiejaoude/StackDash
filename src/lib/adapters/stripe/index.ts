import { z } from "zod";
import type { Achievement } from "@/lib/adapters/achievements";
import {
  AccountNotCoveredError,
  AdapterError,
  AuthRevokedError,
  InvalidResponseError,
  PermissionMissingError,
  fetchJson,
} from "@/lib/adapters/errors";
import { eventsBackfillFrom, utcDayStartMs } from "@/lib/adapters/backfill";
import { titleWithAmount, type ActivityEvent, type EventSeverity, type EventType } from "@/lib/adapters/events";
import { CurrencySchema, type AdapterMetric } from "@/lib/adapters/metrics";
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
// The events read's pages per sync.
const MAX_PAGES = 10;
// The balance transaction reads (#774) share these: no page starts once BALANCE_READ_BUDGET_MS of
// them has passed or BALANCE_MAX_PAGES pages are read. A job may start up to 50 seconds into a tick
// and keeps its claim for 120 (`TICK_BUDGET_MS`, `TICK_LEASE_SECONDS`, src/lib/jobs/runner.ts), so a
// sync has about 70 seconds: 30 for these pages leaves the page in flight its 15 second timeout, and
// the token refresh before and the storage after the rest. The events read runs beside them. The page
// cap bounds the reads, and the transactions one sync holds in memory (10,000), however fast Stripe answers.
const BALANCE_READ_BUDGET_MS = 30_000;
const BALANCE_MAX_PAGES = 100;
// A finished day's totals are kept in the cursor once the day ended this long before the sync, so
// until then every sync reads the day again and a transaction Stripe lists a little after its
// `created` time is still counted (docs/providers/stripe.md, Unverified item 16).
const DAY_KEEP_DELAY_MS = 60 * 60 * 1000;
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

type Paged<T> = { items: T[]; truncated: boolean; stopped: boolean; pages: number };

/**
 * Cursor pagination, newest first: up to `maxPages` pages, none started once `deadlineMs` has
 * passed, and none after a page whose last item was created before `stopBeforeMs`, each when set.
 * With pages left to read, `truncated` when it stopped at `maxPages` or `deadlineMs`, and `stopped`
 * when it stopped at `stopBeforeMs`.
 */
async function listPages<T extends { id: string; created: number }>(
  ctx: AdapterContext,
  credential: OAuthCredential,
  url: string,
  baseParams: URLSearchParams,
  schema: z.ZodType<StripeList<T>>,
  permission: string,
  { maxPages, deadlineMs, stopBeforeMs }: Readonly<{ maxPages: number; deadlineMs?: number; stopBeforeMs?: number | undefined }>,
): Promise<Paged<T>> {
  const items: T[] = [];
  let startingAfter: string | undefined;
  for (let page = 1; page <= maxPages; page += 1) {
    if (deadlineMs !== undefined && ctx.now().getTime() >= deadlineMs) return { items, truncated: true, stopped: false, pages: page - 1 };
    const params = new URLSearchParams(baseParams);
    params.set("limit", String(PAGE_LIMIT));
    if (startingAfter !== undefined) params.set("starting_after", startingAfter);
    const list = await stripeGet(ctx, credential, url, params, schema, permission);
    items.push(...list.data);
    const last = list.data.at(-1);
    if (!list.has_more || last === undefined) return { items, truncated: false, stopped: false, pages: page };
    if (stopBeforeMs !== undefined && last.created * 1000 < stopBeforeMs) return { items, truncated: false, stopped: true, pages: page };
    startingAfter = last.id;
  }
  return { items, truncated: true, stopped: false, pages: maxPages };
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
/** Fees and revenue per currency. */
type CurrencyTotals = Map<string, Totals>;

function addTo(totals: CurrencyTotals, currency: string, field: keyof Totals, amountMinor: bigint): void {
  const current = totals.get(currency) ?? { feesMinor: 0n, revenueMinor: 0n };
  current[field] += amountMinor;
  totals.set(currency, current);
}

function addTotals(totals: CurrencyTotals, more: ReadonlyMap<string, Totals>): void {
  for (const [currency, { feesMinor, revenueMinor }] of more) {
    addTo(totals, currency, "feesMinor", feesMinor);
    addTo(totals, currency, "revenueMinor", revenueMinor);
  }
}

/**
 * Per currency, never across currencies. Stripe amounts are already integers in the smallest
 * currency unit, so they are summed exactly as bigints and nothing is rounded.
 */
function addTransaction(totals: CurrencyTotals, transaction: BalanceTransaction): void {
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

function toSafeMinor(amountMinor: bigint): number {
  if (amountMinor > BigInt(Number.MAX_SAFE_INTEGER) || amountMinor < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new InvalidResponseError("Stripe amounts add up to more than can be stored", {
      endpoint: BALANCE_TRANSACTIONS_URL,
    });
  }
  return Number(amountMinor);
}

function utcDateOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  return utcDateOf(utcDayStartMs(date) + days * DAY_MS);
}

/** Each UTC date from `first` to `last`, both included; none when `last` is before `first`. */
function utcDates(first: string, last: string): string[] {
  const dates: string[] = [];
  for (let date = first; date <= last; date = addDays(date, 1)) dates.push(date);
  return dates;
}

function firstOfMonth(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/**
 * The UTC day the last 30 days start in, from their start (`fromMs`) to its end. In whole seconds,
 * as `created` is: `fromMs` is the first second inside the window.
 */
type RollingHead = Readonly<{ date: string; fromMs: number; endMs: number }>;

function rollingHead(now: Date): RollingHead {
  const startMs = now.getTime() - 30 * DAY_MS;
  const date = utcDateOf(startMs);
  return { date, fromMs: Math.ceil(startMs / 1000) * 1000, endMs: utcDayStartMs(date) + DAY_MS };
}

type Folded = Readonly<{ days: Map<string, CurrencyTotals>; head: CurrencyTotals }>;

/** The totals of `transactions` per UTC day, and of those in the last 30 days' first day from their start. */
function foldTransactions(transactions: readonly BalanceTransaction[], nowMs: number, head: RollingHead): Folded {
  const days = new Map<string, CurrencyTotals>();
  const headTotals: CurrencyTotals = new Map();
  for (const transaction of transactions) {
    const createdMs = transaction.created * 1000;
    // Created after the clock was read, so in no window yet: its day is read again next sync.
    if (createdMs > nowMs) continue;
    const date = utcDateOf(createdMs);
    const totals = days.get(date) ?? new Map<string, Totals>();
    days.set(date, totals);
    addTransaction(totals, transaction);
    if (createdMs >= head.fromMs && createdMs < head.endMs) addTransaction(headTotals, transaction);
  }
  return { days, head: headTotals };
}

/**
 * What a sync knows of an account's balance transactions:
 * - `days`: each UTC day all of whose transactions are known, with their totals; today's up to now.
 * - `head`: the totals of the last 30 days' first day from their start, once all its transactions are known.
 * - `windowCurrencies` and `pastCurrencies`: the currencies of the transactions known in either
 *   window, and on the past days a first sync states, whether or not all of a day's are.
 */
type MoneyView = Readonly<{
  days: ReadonlyMap<string, CurrencyTotals>;
  head: CurrencyTotals | undefined;
  windowCurrencies: ReadonlySet<string>;
  pastCurrencies: ReadonlySet<string>;
}>;

/**
 * The currencies of `days` (totals per UTC day, whole or not) and of `heads` (`Folded.head`): those
 * in either window, and those on the past days of a first sync (from `backfillFrom` to yesterday).
 */
function currenciesOf(
  days: Iterable<readonly [string, CurrencyTotals]>,
  heads: Iterable<CurrencyTotals>,
  now: Date,
  backfillFrom: string | undefined,
): Pick<MoneyView, "windowCurrencies" | "pastCurrencies"> {
  const today = utcDateOf(now.getTime());
  const monthStart = firstOfMonth(today);
  const head = rollingHead(now);
  const windowCurrencies = new Set<string>();
  const pastCurrencies = new Set<string>();
  for (const [date, totals] of days) {
    for (const currency of totals.keys()) {
      // The last 30 days' first day is inside a window from their start only, which `heads` covers.
      if (date >= monthStart || date > head.date) windowCurrencies.add(currency);
      if (backfillFrom !== undefined && date >= backfillFrom && date < today) pastCurrencies.add(currency);
    }
  }
  for (const totals of heads) for (const currency of totals.keys()) windowCurrencies.add(currency);
  return { windowCurrencies, pastCurrencies };
}

/**
 * The windows whose every transaction `view` knows, and on an account's first sync (`backfillFrom`,
 * docs/adapters.md, "Past days on the first sync") each known whole UTC day from it to yesterday as
 * a daily amount of this month's keys. A window or day not all of whose transactions are known is
 * left out rather than understated.
 */
function moneyFigures(view: MoneyView, now: Date, externalAccountId: string, ctx: AdapterContext, backfillFrom: string | undefined): AdapterMetric[] {
  const today = utcDateOf(now.getTime());
  const head = rollingHead(now);
  const totalsOf = (dates: readonly string[], start: ReadonlyMap<string, Totals> = new Map()): CurrencyTotals | undefined => {
    const totals: CurrencyTotals = new Map();
    addTotals(totals, start);
    for (const date of dates) {
      const day = view.days.get(date);
      if (day === undefined) return undefined;
      addTotals(totals, day);
    }
    return totals;
  };
  const perWindow = metricWindows(now).flatMap((window) => {
    const totals =
      window.key === "month"
        ? totalsOf(utcDates(utcDateOf(window.start.getTime()), today))
        : view.head === undefined
          ? undefined
          : totalsOf(utcDates(addDays(head.date, 1), today), view.head);
    return totals === undefined ? [] : [{ window, totals }];
  });
  // A past day is a daily amount of this month's keys, so it needs this month's reading.
  const pastFrom = backfillFrom !== undefined && perWindow.some(({ window }) => window.key === "month") ? backfillFrom : undefined;
  const days =
    pastFrom === undefined
      ? []
      : utcDates(pastFrom, addDays(today, -1)).flatMap((forDate) => {
          const totals = view.days.get(forDate);
          const startMs = utcDayStartMs(forDate);
          return totals === undefined ? [] : [{ forDate, start: new Date(startMs), end: new Date(startMs + DAY_MS), totals }];
        });
  // A currency active in either window or on a past day gets every window, zero where nothing
  // happened, so each past day has its key's live reading in the batch. A window or day left out
  // still proves its currencies active, so they are taken from every transaction known: otherwise a
  // currency's keys would come and go with how far the reads reached.
  const currencies = [...new Set([...view.windowCurrencies, ...(pastFrom === undefined ? [] : view.pastCurrencies)])].sort();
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

/**
 * Fees and revenue at `now` from `transactions`, which hold every balance transaction of both
 * windows. For the local simulator (#131), which makes them up rather than reading them.
 */
export function moneyMetrics(
  transactions: readonly BalanceTransaction[],
  now: Date,
  externalAccountId: string,
  ctx: AdapterContext,
): AdapterMetric[] {
  const nowMs = now.getTime();
  const today = utcDateOf(nowMs);
  const head = rollingHead(now);
  const folded = foldTransactions(transactions, nowMs, head);
  // Each day of either window is whole in them but the last 30 days' first, which `head` holds.
  const monthStart = firstOfMonth(today);
  const afterHead = addDays(head.date, 1);
  const days = utcDates(monthStart < afterHead ? monthStart : afterHead, today).map((date) => [date, folded.days.get(date) ?? new Map<string, Totals>()] as const);
  const view = { days: new Map(days), head: folded.head, ...currenciesOf(folded.days, [folded.head], now, undefined) };
  return moneyFigures(view, now, externalAccountId, ctx, undefined);
}

/**
 * Balance transactions created from `sinceMs` and, when set, before `untilMs`: whole seconds. With
 * `stopBeforeMs`, the read ends at the page that reaches one created before it, as the sync knows
 * those already.
 */
type BalanceRange = Readonly<{ sinceMs: number; untilMs?: number | undefined; stopBeforeMs?: number | undefined }>;

/** Every balance transaction of the UTC day `date` created from `fromMs` on, in whole seconds, with their totals. */
type PartialDay = Readonly<{ date: string; fromMs: number; totals: CurrencyTotals }>;

type BalanceRead = Folded &
  Readonly<{
    range: BalanceRange;
    /**
     * Every transaction in the range created from this instant on was read: the range's start, or,
     * when the read stopped with pages left, the second after the oldest one read, since others
     * created in that second may not have been. Infinity when nothing was read.
     */
    completeFromMs: number;
    /** What the read holds of the UTC day it stopped inside, when it stopped with pages left. */
    cut: PartialDay | undefined;
  }>;

/** What is left of a sync's BALANCE_MAX_PAGES and BALANCE_READ_BUDGET_MS, which its reads take in turn. */
type BalanceBudget = { pagesLeft: number; readonly deadlineMs: number };

/**
 * What `transactions` hold of the UTC day `fromMs` falls in, when it falls after the day's start:
 * those created from `fromMs` on. Those of the second before it are left out even when read, as a
 * read that stopped there need not have read every one created in it.
 */
function partOfDay(transactions: readonly BalanceTransaction[], fromMs: number): PartialDay | undefined {
  if (!Number.isFinite(fromMs) || fromMs % DAY_MS === 0) return undefined;
  const date = utcDateOf(fromMs);
  const endMs = utcDayStartMs(date) + DAY_MS;
  const totals: CurrencyTotals = new Map();
  for (const transaction of transactions) {
    const createdMs = transaction.created * 1000;
    if (createdMs >= fromMs && createdMs < endMs) addTransaction(totals, transaction);
  }
  return { date, fromMs, totals };
}

async function readBalanceTransactions(
  ctx: AdapterContext,
  credential: OAuthCredential,
  range: BalanceRange,
  budget: BalanceBudget,
  clock: Readonly<{ nowMs: number; head: RollingHead }>,
): Promise<BalanceRead> {
  const params = new URLSearchParams({ "created[gte]": String(range.sinceMs / 1000) });
  if (range.untilMs !== undefined) params.set("created[lt]", String(range.untilMs / 1000));
  const { items, truncated, stopped, pages } = await listPages(
    ctx,
    credential,
    BALANCE_TRANSACTIONS_URL,
    params,
    stripeListSchema(BalanceTransactionSchema),
    "balance_read",
    { maxPages: budget.pagesLeft, deadlineMs: budget.deadlineMs, stopBeforeMs: range.stopBeforeMs },
  );
  budget.pagesLeft -= pages;
  // "The transactions return in sorted order, with the most recent transactions appearing first"
  // (API reference, List all balance transactions), so the last one read is the oldest.
  const oldest = items.at(-1);
  if (truncated) {
    ctx.logger.warn("stripe.balance_transactions.truncated", {
      sinceSeconds: range.sinceMs / 1000,
      ...(range.untilMs === undefined ? {} : { untilSeconds: range.untilMs / 1000 }),
      pages,
      maxPages: BALANCE_MAX_PAGES,
      budgetMs: BALANCE_READ_BUDGET_MS,
      ...(oldest === undefined ? {} : { oldestCreatedSeconds: oldest.created }),
    });
  }
  const cutShort = truncated || stopped;
  const completeFromMs = !cutShort ? range.sinceMs : oldest === undefined ? Number.POSITIVE_INFINITY : (oldest.created + 1) * 1000;
  return { range, completeFromMs, cut: cutShort ? partOfDay(items, completeFromMs) : undefined, ...foldTransactions(items, clock.nowMs, clock.head) };
}

/** The UTC days all of whose transactions `read` holds, with their totals: today's up to now. */
function wholeDays(read: BalanceRead, today: string): [string, CurrencyTotals][] {
  const firstMs = Math.ceil(read.completeFromMs / DAY_MS) * DAY_MS;
  if (!Number.isFinite(firstMs)) return [];
  const last = read.range.untilMs === undefined ? today : utcDateOf(read.range.untilMs - DAY_MS);
  return utcDates(utcDateOf(firstMs), last).map((date) => [date, read.days.get(date) ?? new Map<string, Totals>()]);
}

function holdsHead(read: BalanceRead, head: RollingHead): boolean {
  return read.completeFromMs <= head.fromMs && (read.range.untilMs === undefined || read.range.untilMs >= head.endMs);
}

/** `a` and `b` added up per currency, in a new map. */
function sumTotals(a: ReadonlyMap<string, Totals> | undefined, b: ReadonlyMap<string, Totals>): CurrencyTotals {
  const totals: CurrencyTotals = new Map();
  if (a !== undefined) addTotals(totals, a);
  addTotals(totals, b);
  return totals;
}

/**
 * `read`, which went on with `partial`'s day from the second it was cut at, with what `partial`
 * holds of that day added in: as though it had read to the end of the day.
 */
function withPartialDay(partial: PartialDay, read: BalanceRead): BalanceRead {
  const days = new Map(read.days).set(partial.date, sumTotals(read.days.get(partial.date), partial.totals));
  const cut = read.cut?.date === partial.date ? { ...read.cut, totals: sumTotals(read.cut.totals, partial.totals) } : read.cut;
  return { ...read, range: { ...read.range, untilMs: utcDayStartMs(partial.date) + DAY_MS }, days, cut };
}

/**
 * What a sync keeps in the cursor for the next one (`syncMoney`): the totals of each whole UTC day,
 * and what is known of the one day a read stopped inside, when there is one.
 */
type MoneyState = Readonly<{ days: ReadonlyMap<string, CurrencyTotals>; partial?: PartialDay | undefined }>;

type MoneySync = Readonly<{ metrics: AdapterMetric[]; state: MoneyState }>;

/**
 * Fees and revenue (#774). The cursor keeps the totals of each day of this month and of the last 30
 * days once the day ended DAY_KEEP_DELAY_MS before a sync, and, for one such day a read stopped
 * inside, the totals of its transactions from the second the read stopped at. So a sync reads,
 * within its budget (BALANCE_READ_BUDGET_MS, BALANCE_MAX_PAGES), only what it does not know yet:
 * 1. every transaction since the windows' start (since `backfillFrom` on an account's first sync,
 *    for its past days), up to the page that reaches the newest day known: an account whose
 *    transactions fit in a page has every day read again, kept ones included, in one request;
 * 2. the days still unknown, where an earlier read stopped short, as one range, from the second
 *    the newest of them was cut at when that is the day known in part;
 * 3. the last 30 days' first day from their start, which a day's totals cannot give, unless a read
 *    above held all of it or the day is kept with no transaction.
 * Each read is newest first. One that stops with pages left, at the budget or at what is known,
 * keeps the days it read whole and, when that day may be kept, what it holds of the day it stopped
 * inside; the next sync goes on from there. A window is reported only when every one of its days
 * is known, and a past day only when it is.
 */
async function syncMoney(
  credential: OAuthCredential,
  externalAccountId: string,
  backfillFrom: string | undefined,
  previous: MoneyState | undefined,
  ctx: AdapterContext,
): Promise<MoneySync> {
  const now = ctx.now();
  const nowMs = now.getTime();
  const today = utcDateOf(nowMs);
  const head = rollingHead(now);
  const monthStart = firstOfMonth(today);
  // The last 30 days' first day is kept whole too, so a day with no transaction needs no read (3).
  const keepFrom = monthStart < head.date ? monthStart : head.date;
  const keepBefore = utcDateOf(nowMs - DAY_KEEP_DELAY_MS);
  const keeps = (date: string) => date >= keepFrom && date < keepBefore;
  const known = new Map<string, CurrencyTotals>();
  for (const [date, totals] of previous?.days ?? []) {
    if (keeps(date)) known.set(date, totals);
  }
  const previousPartial = previous?.partial;
  let partial: PartialDay | undefined = previousPartial !== undefined && keeps(previousPartial.date) ? previousPartial : undefined;

  const budget: BalanceBudget = { pagesLeft: BALANCE_MAX_PAGES, deadlineMs: nowMs + BALANCE_READ_BUDGET_MS };
  const hasBudget = () => budget.pagesLeft > 0 && ctx.now().getTime() < budget.deadlineMs;
  const reads: BalanceRead[] = [];
  // A read keeps the days it holds whole, and what it holds of the day it stopped inside when that
  // day may be kept. One day is known in part: the newest, which the next sync's reads reach first,
  // and of that day the part from the earliest second. A read that goes on with that day from where
  // it was cut (`goesOnWith`) adds the part known.
  const read = async (range: BalanceRange, goesOnWith?: PartialDay): Promise<BalanceRead> => {
    const result = await readBalanceTransactions(ctx, credential, range, budget, { nowMs, head });
    reads.push(result);
    const taken = goesOnWith === undefined ? result : withPartialDay(goesOnWith, result);
    for (const [date, totals] of wholeDays(taken, today)) known.set(date, totals);
    if (partial !== undefined && known.has(partial.date)) partial = undefined;
    const { cut } = taken;
    if (cut !== undefined && keeps(cut.date) && !known.has(cut.date)) {
      if (partial === undefined || cut.date > partial.date || (cut.date === partial.date && cut.fromMs < partial.fromMs)) partial = cut;
    }
    return result;
  };

  const newestKnown = [...known.keys(), ...(partial === undefined ? [] : [partial.date])].sort().at(-1);
  const readFrom = backfillFrom !== undefined && backfillFrom < keepFrom ? backfillFrom : keepFrom;
  await read({ sinceMs: utcDayStartMs(readFrom), stopBeforeMs: newestKnown === undefined ? undefined : utcDayStartMs(addDays(newestKnown, 1)) });
  const unknown = utcDates(keepFrom, addDays(keepBefore, -1)).filter((date) => !known.has(date));
  const [firstUnknown] = unknown;
  const lastUnknown = unknown.at(-1);
  if (firstUnknown !== undefined && lastUnknown !== undefined && hasBudget()) {
    const goesOnWith = partial?.date === lastUnknown ? partial : undefined;
    await read({ sinceMs: utcDayStartMs(firstUnknown), untilMs: goesOnWith?.fromMs ?? utcDayStartMs(lastUnknown) + DAY_MS }, goesOnWith);
  }
  // `reads` holds each read as made: one that went on with the day known in part did not read that
  // day's later part, so it holds the last 30 days' first day from their start only by its own range.
  let headTotals = reads.find((result) => holdsHead(result, head))?.head ?? (known.get(head.date)?.size === 0 ? new Map<string, Totals>() : undefined);
  // Only worth reading when every later day of the window is known.
  if (headTotals === undefined && utcDates(addDays(head.date, 1), today).every((date) => known.has(date)) && hasBudget()) {
    const rolling = await read({ sinceMs: head.fromMs, untilMs: head.endMs });
    if (holdsHead(rolling, head)) headTotals = rolling.head;
  }

  const missing = utcDates(keepFrom, today).filter((date) => !known.has(date));
  if (missing.length > 0 || headTotals === undefined) {
    // Left for the next sync: the windows that need these are not reported this time.
    ctx.logger.warn("stripe.balance_transactions.incomplete", {
      unknownDays: missing.length,
      ...(missing.length === 0 ? {} : { firstUnknown: missing[0], lastUnknown: missing.at(-1) }),
      lastThirtyDaysStartKnown: headTotals !== undefined,
    });
  }
  const seen = [...known, ...reads.flatMap((result) => [...result.days]), ...(partial === undefined ? [] : [[partial.date, partial.totals] as const])];
  const view = { days: known, head: headTotals, ...currenciesOf(seen, reads.map((result) => result.head), now, backfillFrom) };
  const kept = [...known].filter(([date]) => keeps(date)).sort(([a], [b]) => (a < b ? -1 : 1));
  return { metrics: moneyFigures(view, now, externalAccountId, ctx, backfillFrom), state: { days: new Map(kept), partial } };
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

const EventsBackfillSchema = z.strictObject({ since: z.int().nonnegative(), until: z.int().nonnegative() });
// A day's fees and revenue per currency, `[fees, revenue]` in minor units.
const CursorTotalsSchema = z.record(CurrencySchema, z.tuple([z.int(), z.int()]));
/**
 * The cursor is JSON (#774): `events`, where the event read goes on from, and `money`, the day totals
 * the balance transaction reads keep (`syncMoney`), each left out until its read first succeeds.
 * `events.newest` is the `created` (Unix seconds) of the newest event seen. While a read that stopped
 * at the page cap catches up (#724), `events.backfill` holds the events still to read: created from
 * `since` to `until`, both inclusive, the second the read stopped in. `money.days` holds each kept
 * UTC day's totals, a day with none `{}`. `money.partial` holds what is known of the day a read
 * stopped inside: the totals of its transactions created from `from` (Unix seconds, after the day's
 * first second) on. A cursor from before #774 is the events part alone: `newest` as digits, or
 * `{ v: 2, newest, backfill }`.
 */
const CursorSchema = z.strictObject({
  v: z.literal(3),
  events: z.strictObject({ newest: z.int().nonnegative(), backfill: EventsBackfillSchema.optional() }).optional(),
  money: z
    .strictObject({
      days: z.record(z.iso.date(), CursorTotalsSchema),
      partial: z.strictObject({ date: z.iso.date(), from: z.int().nonnegative(), totals: CursorTotalsSchema }).optional(),
    })
    .optional(),
});
const LegacyBackfillCursorSchema = z.strictObject({ v: z.literal(2), newest: z.int().nonnegative(), backfill: EventsBackfillSchema });
type EventsCursor = Readonly<{ newest: number; backfill?: Readonly<{ since: number; until: number }> | undefined }>;
type StripeCursor = Readonly<{ events?: EventsCursor | undefined; money?: MoneyState | undefined }>;

/** A cursor's `[fees, revenue]` per currency, as totals. Reverses `cursorTotalsJson`. */
function cursorTotals(json: Readonly<Record<string, readonly [number, number]>>): CurrencyTotals {
  return new Map(Object.entries(json).map(([currency, [fees, revenue]]) => [currency, { feesMinor: BigInt(fees), revenueMinor: BigInt(revenue) }] as const));
}

/** Totals as a cursor's `[fees, revenue]` per currency, in currency order. */
function cursorTotalsJson(totals: ReadonlyMap<string, Totals>): Record<string, [number, number]> {
  return Object.fromEntries([...totals].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, { feesMinor, revenueMinor }]) => [currency, [toSafeMinor(feesMinor), toSafeMinor(revenueMinor)]]));
}

function parseCursor(cursor: string | undefined, ctx: AdapterContext): StripeCursor {
  if (cursor === undefined) return {};
  if (/^\d{1,12}$/.test(cursor)) return { events: { newest: Number(cursor) } };
  let json: unknown;
  try {
    json = JSON.parse(cursor);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const parsed = CursorSchema.safeParse(json);
  if (parsed.success) {
    const { events, money } = parsed.data;
    if (money === undefined) return { events };
    const days = new Map(Object.entries(money.days).map(([date, totals]) => [date, cursorTotals(totals)] as const));
    const { partial } = money;
    return {
      events,
      money: { days, partial: partial === undefined ? undefined : { date: partial.date, fromMs: partial.from * 1000, totals: cursorTotals(partial.totals) } },
    };
  }
  const legacy = LegacyBackfillCursorSchema.safeParse(json);
  if (legacy.success) return { events: { newest: legacy.data.newest, backfill: legacy.data.backfill } };
  ctx.logger.warn("stripe.cursor_invalid", {});
  return {};
}

function cursorString({ events, money }: StripeCursor): string | undefined {
  if (events === undefined && money === undefined) return undefined;
  const partial = money?.partial;
  return JSON.stringify({
    v: 3,
    ...(events === undefined ? {} : { events: { newest: events.newest, backfill: events.backfill } }),
    ...(money === undefined
      ? {}
      : {
          money: {
            days: Object.fromEntries([...money.days].map(([date, totals]) => [date, cursorTotalsJson(totals)])),
            ...(partial === undefined ? {} : { partial: { date: partial.date, from: partial.fromMs / 1000, totals: cursorTotalsJson(partial.totals) } }),
          },
        }),
  });
}

/** The first UTC date whose whole day falls at or after `seconds`: that day when it is 00:00 UTC. */
function firstWholeUtcDay(seconds: number): string {
  return new Date(Math.ceil((seconds * 1000) / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

type EventsSync = { events: ActivityEvent[]; cursor: EventsCursor; coveredFrom: string | undefined };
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

  const { items, truncated, pages } = await listPages(ctx, credential, EVENTS_URL, params, stripeListSchema(EventSchema), "event_read", { maxPages });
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
  input: Pick<SyncInput, "externalAccountId" | "backfillFrom">,
  previous: EventsCursor | undefined,
  ctx: AdapterContext,
): Promise<EventsSync> {
  const now = ctx.now();
  const retentionStart = Math.floor(now.getTime() / 1000) - EVENTS_RETENTION_SECONDS;
  const events = new Map<string, ActivityEvent>();
  const done = (newest: number, backfill: EventsCursor["backfill"], coveredFrom?: string): EventsSync => ({
    events: [...events.values()],
    cursor: { newest, backfill },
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
    // The credential is one install's, on one account; after a reconnect that installed the app on
    // another, the account the old install listed is refused before any request, and the sync job
    // marks it not covered (#820).
    if (input.externalAccountId !== account.stripeUserId) {
      throw new AccountNotCoveredError("Stripe sync was asked for an account this credential does not belong to");
    }
    const previous = parseCursor(input.cursor, ctx);
    const [money, timeline] = await Promise.all([
      settle(syncMoney(input.credential, input.externalAccountId, input.backfillFrom, previous.money, ctx)),
      settle(syncEvents(input.credential, input, previous.events, ctx)),
    ]);

    const partialErrors: PermissionMissingError[] = [];
    if (!money.ok) partialErrors.push(money.error);
    if (!timeline.ok) partialErrors.push(timeline.error);
    // A part the grant could not read keeps its previous state, so the next sync resumes from it.
    const cursor = cursorString({
      events: timeline.ok ? timeline.value.cursor : previous.events,
      money: money.ok ? money.value.state : previous.money,
    });

    return {
      metrics: money.ok ? money.value.metrics : [],
      events: timeline.ok ? timeline.value.events : [],
      ...(cursor === undefined ? {} : { cursor }),
      ...(timeline.ok && timeline.value.coveredFrom !== undefined ? { eventsCoveredFrom: timeline.value.coveredFrom } : {}),
      ...(partialErrors.length === 0 ? {} : { partialErrors }),
    };
  },
};
