import { describe, expect, it, vi } from "vitest";
import {
  AccountNotCoveredError,
  AuthRevokedError,
  InvalidResponseError,
  PermissionMissingError,
  RateLimitedError,
} from "@/lib/adapters/errors";
import { backfillFrom } from "@/lib/adapters/backfill";
import { validateAdapterEvents } from "@/lib/adapters/events";
import { checkAdapterDeclaration, checkSyncResult, checkWebhookOutcome, dashboardSpendAfterSync } from "@/lib/adapters/harness";
import { validateAdapterMetrics, type AdapterMetric } from "@/lib/adapters/metrics";
import { Secret, type FetchLike, type OAuthContext, type OAuthCredential, type WebhookDescriptor, type WebhookRequest } from "@/lib/adapters/types";
import {
  moneyMetrics,
  parseExternalTestLink,
  signStripeWebhook,
  STRIPE_SIGNATURE_HEADER,
  STRIPE_WEBHOOK_TOLERANCE_SECONDS,
  stripeAdapter,
  toActivityEvent,
} from "./index";
import { BalanceTransactionSchema } from "./schemas";
// Fixtures are from documentation, not recorded: shaped after the sample responses and object
// fields on docs/providers/stripe.md, trimmed, with synthetic ids, amounts, and personal data.
import balanceTransactionsFixture from "./fixtures/balance-transactions.json";
// From documentation, not recorded: event list with charge, customer, and subscription snapshots
// full of synthetic personal data, to prove none of it survives the parse boundary.
import eventsFixture from "./fixtures/events.json";
// From documentation, not recorded: the documented token response for a refresh (test mode install).
import refreshFixture from "./fixtures/token-refresh.json";
// From documentation, not recorded: the documented token response for a code exchange (live mode).
import tokenFixture from "./fixtures/token.json";
// From documentation, not recorded: webhook deliveries shaped after Stripe's Event object and the
// install event samples on docs.stripe.com/stripe-apps/events, with `account` set as a Connect
// endpoint receives it. The charge is the polled `evt_fixture_charge_succeeded` above, delivered.
import webhookApplicationDeauthorizedFixture from "./fixtures/webhook-application-deauthorized.json";
import webhookChargeSucceededFixture from "./fixtures/webhook-charge-succeeded.json";
import webhookInstallDeletedFixture from "./fixtures/webhook-install-deleted.json";

const now = new Date("2026-11-10T12:00:00Z");
const nowSeconds = 1794312000;
const retentionStartSeconds = nowSeconds - 30 * 24 * 60 * 60;
const monthStart = new Date("2026-11-01T00:00:00Z");
const thirtyDaysAgo = new Date("2026-10-11T12:00:00Z");
const accountId = "acct_fixture123";
const liveKey = "sk_live_fixture_owner";
const testKey = "sk_test_fixture_owner";

type Call = { url: URL; init: RequestInit | undefined };
type Route = (url: URL, init: RequestInit | undefined) => Response;

function fakeFetch(routes: Record<string, Route>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const route = routes[url.pathname];
    if (route === undefined) throw new Error(`unexpected request to ${url.pathname}`);
    return route(url, init);
  };
  return { fetch, calls };
}

const ok = (body: unknown): Route => () => Response.json(body);
const emptyList = ok({ object: "list", data: [], has_more: false });

function context(fetch: FetchLike, extra: Record<string, Secret> = {}) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx: OAuthContext = {
    fetch,
    now: () => now,
    timeoutMs: 1000,
    logger,
    client: { clientId: "ca_fixture_client", clientSecret: new Secret(liveKey), extra },
  };
  return { ctx, logger };
}

function credential(livemode = true, metadata?: Record<string, string>): OAuthCredential {
  return {
    accessToken: new Secret("stripe_access_token_fixture_1"),
    refreshToken: new Secret("stripe_refresh_token_fixture_1"),
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    scopes: ["stripe_apps"],
    tokenType: "bearer",
    metadata: metadata ?? { stripeUserId: accountId, livemode: String(livemode) },
  };
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init?.headers).get(name);
}

function formBody(call: Call | undefined): URLSearchParams {
  return new URLSearchParams(String(call?.init?.body));
}

const basic = (key: string) => `Basic ${btoa(`${key}:`)}`;

const syncRoutes = {
  "/v1/balance_transactions": ok(balanceTransactionsFixture),
  "/v1/events": ok(eventsFixture),
};

function amounts(metrics: readonly { metricKey: string; amountMinor?: number }[]) {
  return Object.fromEntries(metrics.map((metric) => [metric.metricKey, metric.amountMinor]));
}

const seconds = (iso: string) => Date.parse(iso) / 1000;
// Each UTC date from `first` to `last`, both included.
const utcDates = (first: string, last: string) => {
  const dates: string[] = [];
  for (let at = Date.parse(`${first}T00:00:00Z`); at <= Date.parse(`${last}T00:00:00Z`); at += 86_400_000) {
    dates.push(new Date(at).toISOString().slice(0, 10));
  }
  return dates;
};

type Transaction = {
  id: string;
  amount: number;
  created: number;
  currency: string;
  fee_details: { amount: number; currency: string; type: string }[];
  type: string;
};

// A USD charge with a Stripe fee; `index` varies the amounts so that totals are not round.
const usdCharge = (id: string, created: number, index: number): Transaction => ({
  id,
  amount: 1_000 + (index % 7),
  created,
  currency: "usd",
  fee_details: [{ amount: 30 + (index % 3), currency: "usd", type: "stripe_fee" }],
  type: "charge",
});

/** `count` USD charges at even steps from `from` to before `to`, both Unix seconds. */
function usdCharges(count: number, from: number, to: number, prefix = "txn"): Transaction[] {
  const step = (to - from) / count;
  return Array.from({ length: count }, (_, index) => usdCharge(`${prefix}_${index}`, from + Math.floor(index * step), index));
}

/** This month's and the last 30 days' USD figures at `at`, holding every one of `transactions` in them. */
function usdFigures(transactions: readonly Transaction[], at: Date) {
  const atMs = at.getTime();
  const window = (key: string, fromMs: number) => {
    const inside = transactions.filter((transaction) => transaction.created * 1000 >= fromMs && transaction.created * 1000 <= atMs);
    return {
      [`stripe.fees.${key}.usd`]: inside.reduce((sum, transaction) => sum + (transaction.fee_details[0]?.amount ?? 0), 0),
      [`stripe.revenue.${key}.usd`]: inside.reduce((sum, transaction) => sum + transaction.amount, 0),
    };
  };
  return { ...window("month", Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)), ...window("last_30_days", atMs - 30 * 86_400_000) };
}

/**
 * GET /v1/balance_transactions over `transactions`, newest first, with `created[gte]`, `created[lt]`,
 * `starting_after`, and `limit` applied the way Stripe documents them. `onPage` runs with each page
 * it answers.
 */
function balanceHistory(transactions: readonly Transaction[], onPage: (url: URL, page: readonly Transaction[]) => void = () => undefined): Route {
  const newestFirst = transactions.toSorted((a, b) => b.created - a.created);
  return (url) => {
    const gte = Number(url.searchParams.get("created[gte]") ?? 0);
    const lt = Number(url.searchParams.get("created[lt]") ?? Number.POSITIVE_INFINITY);
    const matching = newestFirst.filter((transaction) => transaction.created >= gte && transaction.created < lt);
    const after = url.searchParams.get("starting_after");
    const start = after === null ? 0 : matching.findIndex((transaction) => transaction.id === after) + 1;
    const limit = Number(url.searchParams.get("limit"));
    const page = matching.slice(start, start + limit);
    onPage(url, page);
    return Response.json({ object: "list", has_more: start + limit < matching.length, data: page });
  };
}

/**
 * A later sync at `at` (no backfillFrom) over `transactions`, with no events. Each balance
 * transaction page moves the sync's clock on by `msPerPage`, as a slow answer would. `pages` is each
 * page's `[created[gte], created[lt]]`, and `readBackTo` the UTC date of the oldest transaction the
 * read without `created[lt]`, newest first from now, returned: how far back it went.
 */
async function syncMoneyAt(at: Date, transactions: readonly Transaction[], { cursor, msPerPage = 0 }: { cursor?: string | undefined; msPerPage?: number } = {}) {
  let clockMs = at.getTime();
  let oldestFromNow: number | undefined;
  const { fetch, calls } = fakeFetch({
    "/v1/balance_transactions": balanceHistory(transactions, (url, page) => {
      clockMs += msPerPage;
      const oldest = page.at(-1)?.created;
      if (oldest !== undefined && !url.searchParams.has("created[lt]")) oldestFromNow = Math.min(oldest, oldestFromNow ?? oldest);
    }),
    "/v1/events": emptyList,
  });
  const { ctx, logger } = context(fetch);
  const result = await stripeAdapter.sync(
    { credential: credential(), externalAccountId: accountId, ...(cursor === undefined ? {} : { cursor }) },
    { ...ctx, now: () => new Date(clockMs) },
  );
  const pages = calls
    .filter((call) => call.url.pathname === "/v1/balance_transactions")
    .map((call) => [call.url.searchParams.get("created[gte]"), call.url.searchParams.get("created[lt]")]);
  const readBackTo = oldestFromNow === undefined ? undefined : new Date(oldestFromNow * 1000).toISOString().slice(0, 10);
  return { result, logger, pages, readBackTo };
}

/** The distinct `[created[gte], created[lt]]` ranges of `pages`, in the order they were first read. */
const ranges = (pages: readonly (string | null)[][]) => [...new Map(pages.map((range) => [range.join(), range])).values()];

/** The UTC days a cursor keeps, with `[fees, revenue]` per currency. */
const keptDays = (cursor: string | undefined): Record<string, Record<string, [number, number]>> => JSON.parse(cursor ?? "").money.days;

/** The day a cursor knows in part: its transactions created from `from` on, and their totals. */
const keptInPart = (cursor: string | undefined): { date: string; from: number; totals: Record<string, [number, number]> } | undefined =>
  JSON.parse(cursor ?? "").money.partial;

describe("stripeAdapter.buildAuthorizeUrl", () => {
  it("builds the install link with client id, redirect, and state, and no PKCE or scopes", () => {
    const url = stripeAdapter.buildAuthorizeUrl({
      client: { clientId: "ca_fixture_client", clientSecret: new Secret(liveKey), extra: {} },
      state: "state-123",
      redirectUri: "https://stackdash.example.com/api/connections/stripe/callback",
      codeChallenge: "ignored",
    });
    expect(`${url.origin}${url.pathname}`).toBe("https://marketplace.stripe.com/oauth/v2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "ca_fixture_client",
      redirect_uri: "https://stackdash.example.com/api/connections/stripe/callback",
      state: "state-123",
    });
    expect(stripeAdapter.oauth.pkce).toBe(false);
  });

  const redirectUri = "https://stackdash.example.com/api/connections/stripe/callback";
  const linkClient = (link: string) => ({
    clientId: "ca_fixture_client",
    clientSecret: new Secret(liveKey),
    extra: { externalTestLink: new Secret(link) },
  });

  it("sends the start to the external test link when one is set, with this start's state and redirect", () => {
    const url = stripeAdapter.buildAuthorizeUrl({
      client: linkClient("https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize?client_id=ca_fixture_test_link"),
      state: "state-123",
      redirectUri,
    });
    expect(`${url.origin}${url.pathname}`).toBe("https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize");
    // The link's own client id is the one Stripe showed for that link's environment.
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "ca_fixture_test_link", redirect_uri: redirectUri, state: "state-123" });
  });

  it("adds the client id to an external test link without one, and replaces a copied redirect and state", () => {
    const url = stripeAdapter.buildAuthorizeUrl({
      client: linkClient("https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize?redirect_uri=https%3A%2F%2Fold.example%2Fcb&state=copied"),
      state: "state-123",
      redirectUri,
    });
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "ca_fixture_client", redirect_uri: redirectUri, state: "state-123" });
  });

  it("replaces an empty or repeated client id on the link with the instance's", () => {
    const url = stripeAdapter.buildAuthorizeUrl({
      client: linkClient("https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize?client_id=&client_id="),
      state: "state-123",
      redirectUri,
    });
    expect([...url.searchParams]).toEqual([
      ["client_id", "ca_fixture_client"],
      ["redirect_uri", redirectUri],
      ["state", "state-123"],
    ]);
  });

  it("refuses to start from an external test link outside Stripe's Marketplace", () => {
    expect(() =>
      stripeAdapter.buildAuthorizeUrl({ client: linkClient("https://evil.example/oauth/v2/authorize"), state: "state-123", redirectUri }),
    ).toThrow("STRIPE_APP_EXTERNAL_TEST_LINK must be the app's external test install link");
  });
});

describe("parseExternalTestLink", () => {
  it.each([
    ["an external test link", "https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize", "https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize"],
    ["surrounding whitespace", "  https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize\n", "https://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize"],
    ["an upper case host and the default port", "https://MARKETPLACE.stripe.com:443/oauth/v2/authorize", "https://marketplace.stripe.com/oauth/v2/authorize"],
  ])("accepts %s", (_title, value, expected) => {
    expect(parseExternalTestLink(value).href).toBe(expected);
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "   "],
    ["not a URL", "chnlink_fixture"],
    ["plain http", "http://marketplace.stripe.com/oauth/v2/chnlink_fixture/authorize"],
    ["another host", "https://evil.example/oauth/v2/authorize"],
    ["a host that only starts with Stripe's", "https://marketplace.stripe.com.evil.example/oauth/v2/authorize"],
    ["another Stripe host", "https://connect.stripe.com/oauth/v2/authorize"],
    ["user info before the host", "https://user@marketplace.stripe.com/oauth/v2/authorize"],
    ["another port", "https://marketplace.stripe.com:8443/oauth/v2/authorize"],
    ["the OAuth path without the trailing slash", "https://marketplace.stripe.com/oauth/v2"],
    ["another path", "https://marketplace.stripe.com/oauth/v1/authorize"],
    ["dot segments leaving the OAuth path", "https://marketplace.stripe.com/oauth/v2/../../apps/authorize"],
    ["encoded dot segments leaving the OAuth path", "https://marketplace.stripe.com/oauth/v2/%2e%2e/%2e%2e/apps"],
    ["an encoded slash leaving the OAuth path", "https://marketplace.stripe.com/oauth/v2/..%2f..%2fapps"],
    ["encoded dot segments and slashes leaving the OAuth path", "https://marketplace.stripe.com/oauth/v2/%2e%2e%2f%2e%2e%2fapps"],
    ["an encoded backslash leaving the OAuth path", "https://marketplace.stripe.com/oauth/v2/..%5c..%5capps"],
  ])("refuses %s with a message naming the variable", (_title, value) => {
    expect(() => parseExternalTestLink(value)).toThrow(
      "STRIPE_APP_EXTERNAL_TEST_LINK must be the app's external test install link, starting with https://marketplace.stripe.com/oauth/v2/.",
    );
  });
});

describe("stripeAdapter.exchangeCode", () => {
  it("posts the code with the owner's secret key as Basic auth and returns a 1 hour credential with metadata", async () => {
    const { fetch, calls } = fakeFetch({ "/v1/oauth/token": ok(tokenFixture) });
    const { ctx } = context(fetch);

    const result = await stripeAdapter.exchangeCode(
      { code: "ac_fixture", redirectUri: "https://stackdash.example.com/cb", callbackParams: { code: "ac_fixture", state: "s" } },
      ctx,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(header(calls[0], "authorization")).toBe(basic(liveKey));
    expect(Object.fromEntries(formBody(calls[0]))).toEqual({ grant_type: "authorization_code", code: "ac_fixture" });
    expect(result.accessToken.reveal()).toBe("stripe_access_token_fixture_1");
    expect(result.refreshToken?.reveal()).toBe("stripe_refresh_token_fixture_1");
    expect(result.expiresAt).toEqual(new Date(now.getTime() + 60 * 60 * 1000));
    expect(result.scopes).toEqual(["stripe_apps"]);
    expect(result.tokenType).toBe("bearer");
    expect(result.metadata).toEqual({ stripeUserId: accountId, livemode: "true" });
    expect(JSON.stringify(result)).not.toContain("pk_live_fixture");
  });

  it("retries with the test mode key when the live key is rejected (400) and a test key is configured", async () => {
    const { fetch, calls } = fakeFetch({
      "/v1/oauth/token": (_url, init) =>
        new Headers(init?.headers).get("authorization") === basic(liveKey)
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json(refreshFixture),
    });
    const { ctx } = context(fetch, { testSecretKey: new Secret(testKey) });

    const result = await stripeAdapter.exchangeCode(
      { code: "ac_fixture", redirectUri: "https://stackdash.example.com/cb", callbackParams: {} },
      ctx,
    );

    expect(calls.map((call) => header(call, "authorization"))).toEqual([basic(liveKey), basic(testKey)]);
    expect(result.metadata).toEqual({ stripeUserId: accountId, livemode: "false" });
  });

  it("does not retry a rejected code (400) when no test key is configured", async () => {
    const { fetch, calls } = fakeFetch({
      "/v1/oauth/token": () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    const { ctx } = context(fetch);

    await expect(
      stripeAdapter.exchangeCode({ code: "ac_used", redirectUri: "https://x.example/cb", callbackParams: {} }, ctx),
    ).rejects.toBeInstanceOf(InvalidResponseError);
    expect(calls).toHaveLength(1);
  });
});

describe("stripeAdapter.refreshTokens", () => {
  it("rotates the refresh token using the test mode key for a test mode install", async () => {
    const { fetch, calls } = fakeFetch({ "/v1/oauth/token": ok(refreshFixture) });
    const { ctx } = context(fetch, { testSecretKey: new Secret(testKey) });

    const result = await stripeAdapter.refreshTokens?.(credential(false), ctx);

    expect(header(calls[0], "authorization")).toBe(basic(testKey));
    expect(Object.fromEntries(formBody(calls[0]))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "stripe_refresh_token_fixture_1",
    });
    expect(result?.refreshToken?.reveal()).toBe("stripe_refresh_token_fixture_2");
    expect(result?.expiresAt).toEqual(new Date(now.getTime() + 60 * 60 * 1000));
    expect(result?.metadata).toEqual({ stripeUserId: accountId, livemode: "false" });
  });

  it("maps a rejected refresh token (400 invalid_grant) to auth revoked", async () => {
    const { fetch } = fakeFetch({
      "/v1/oauth/token": () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    const { ctx } = context(fetch);

    await expect(stripeAdapter.refreshTokens?.(credential(true), ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("rejects a refresh answered for a different account as invalid_response", async () => {
    const { fetch } = fakeFetch({ "/v1/oauth/token": ok({ ...refreshFixture, stripe_user_id: "acct_other" }) });
    const { ctx } = context(fetch);

    await expect(stripeAdapter.refreshTokens?.(credential(false), ctx)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});

describe("stripeAdapter.listAccounts", () => {
  it("returns the connected account from the grant metadata without an API call", async () => {
    const { fetch, calls } = fakeFetch({});
    const { ctx } = context(fetch);

    await expect(stripeAdapter.listAccounts(credential(false), ctx)).resolves.toEqual([
      { externalId: accountId, displayName: `Stripe account ${accountId} (test mode)`, kind: "account" },
    ]);
    expect(calls).toHaveLength(0);
  });

  it("asks for a reconnect when the credential has no account metadata", async () => {
    const { fetch } = fakeFetch({});
    const { ctx } = context(fetch);

    await expect(stripeAdapter.listAccounts(credential(true, {}), ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });
});

describe("stripeAdapter.detectMissingPermissions", () => {
  it.each([
    { name: "app grant covers every manifest permission", scopes: ["stripe_apps"], missing: [] },
    {
      name: "empty grant misses everything",
      scopes: [],
      missing: ["event_read", "charge_read", "customer_read", "subscription_read", "balance_read"],
    },
    {
      name: "partial permission list",
      scopes: ["event_read", "charge_read", "customer_read"],
      missing: ["subscription_read", "balance_read"],
    },
    {
      name: "a listed grant that also holds permissions no longer requested misses nothing",
      scopes: ["event_read", "charge_read", "customer_read", "subscription_read", "invoice_read", "balance_read", "payout_read"],
      missing: [],
    },
  ])("$name", ({ scopes, missing }) => {
    expect(stripeAdapter.detectMissingPermissions({ scopes })).toEqual(missing);
  });
});

describe("stripeAdapter.sync", () => {
  it("returns valid fee and revenue metrics per currency and timeline events on the happy path", async () => {
    const { fetch, calls } = fakeFetch(syncRoutes);
    const { ctx } = context(fetch);

    const result = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);

    const metrics = validateAdapterMetrics("stripe", result.metrics);
    const events = validateAdapterEvents(stripeAdapter.eventTypes, result.events);
    expect(metrics.ok).toBe(true);
    expect(events.ok).toBe(true);

    // application_fee and the transfer are excluded; the separate stripe_fee transaction and fee tax count.
    expect(amounts(result.metrics)).toEqual({
      "stripe.fees.month.eur": 122,
      "stripe.fees.month.jpy": 54,
      "stripe.fees.month.usd": 298,
      "stripe.revenue.month.eur": 3000,
      "stripe.revenue.month.jpy": 1500,
      "stripe.revenue.month.usd": 1000,
      "stripe.fees.last_30_days.eur": 122,
      "stripe.fees.last_30_days.jpy": 54,
      "stripe.fees.last_30_days.usd": 473,
      "stripe.revenue.last_30_days.eur": 3000,
      "stripe.revenue.last_30_days.jpy": 1500,
      "stripe.revenue.last_30_days.usd": 6000,
    });
    const usdMonthFees = result.metrics.find((metric) => metric.metricKey === "stripe.fees.month.usd");
    expect(usdMonthFees).toMatchObject({
      kind: "verified_spend",
      currency: "USD",
      externalAccountId: accountId,
      retrievedAt: now,
      timeframe: { type: "period", start: monthStart, end: now },
      provenance: { source: "provider_api", endpoint: "https://api.stripe.com/v1/balance_transactions" },
    });
    expect(result.metrics.find((metric) => metric.metricKey === "stripe.revenue.last_30_days.usd")).toMatchObject({
      kind: "revenue",
      timeframe: { type: "period", start: thirtyDaysAgo, end: now },
    });

    expect(result.events.map((event) => [event.typeId, event.title, event.dedupeKey])).toEqual([
      ["stripe.charge.refunded", "Payment partially refunded: $5.00 of $20.00 so far", "evt_fixture_charge_refunded"],
      ["stripe.charge.failed", "Payment failed: $15.00", "evt_fixture_charge_failed"],
      ["stripe.charge.succeeded", "Payment succeeded: $20.00", "evt_fixture_charge_succeeded"],
      ["stripe.customer.created", "New customer", "evt_fixture_customer_created"],
      ["stripe.customer.subscription.created", "Subscription created", "evt_fixture_subscription_created"],
      ["stripe.customer.subscription.deleted", "Subscription ended", "evt_fixture_subscription_deleted"],
    ]);
    expect(result.events[1]?.body).toBe("The card issuer declined the payment.");
    expect(result.events[0]?.occurredAt).toEqual(new Date(1794308400 * 1000));
    // The events go on from the newest one, and each finished day of both windows is kept: from the
    // day the last 30 days start in to yesterday, a day without transactions as {}.
    expect(JSON.parse(result.cursor ?? "").events).toEqual({ newest: 1794308400 });
    const kept = keptDays(result.cursor);
    expect(Object.keys(kept)).toEqual(utcDates("2026-10-11", "2026-11-09"));
    expect(kept).toMatchObject({ "2026-10-20": { USD: [175, 5000] }, "2026-10-21": {}, "2026-11-05": { USD: [0, -1000] }, "2026-11-09": { JPY: [54, 1500] } });
    expect(result.partialErrors).toBeUndefined();
    // The first sync read back to the start of the 30 days Stripe keeps, 2026-10-11T12:00Z (#724).
    expect(result.eventsCoveredFrom).toBe("2026-10-12");

    // One read holds both windows: from 00:00 UTC on the day the last 30 days start in.
    const balanceCalls = calls.filter((call) => call.url.pathname === "/v1/balance_transactions");
    expect(balanceCalls).toHaveLength(1);
    const balanceCall = balanceCalls[0];
    expect(balanceCall?.url.searchParams.get("created[gte]")).toBe(String(seconds("2026-10-11T00:00:00Z")));
    expect(balanceCall?.url.searchParams.get("limit")).toBe("100");
    expect(header(balanceCall, "authorization")).toBe("Bearer stripe_access_token_fixture_1");
    expect(header(balanceCall, "stripe-version")).toBe("2026-10-28.endive");
    expect(header(balanceCall, "stripe-account")).toBeNull();
    const eventsCall = calls.find((call) => call.url.pathname === "/v1/events");
    expect(eventsCall?.url.searchParams.get("created[gte]")).toBe(String(retentionStartSeconds));
    expect(eventsCall?.url.searchParams.getAll("types[]")).toEqual([
      "charge.succeeded",
      "charge.failed",
      "charge.refunded",
      "customer.created",
      "customer.subscription.created",
      "customer.subscription.deleted",
    ]);
  });

  it("counts Stripe spend once on the dashboard: this month's fees per currency, not the rolling 30 days", async () => {
    const { fetch } = fakeFetch(syncRoutes);
    const result = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, context(fetch).ctx);
    // Each currency's fees twice: this month, and the last 30 days that hold this month's fees too.
    expect(amounts(result.metrics.filter((metric) => metric.kind === "verified_spend"))).toEqual({
      "stripe.fees.month.eur": 122,
      "stripe.fees.month.jpy": 54,
      "stripe.fees.month.usd": 298,
      "stripe.fees.last_30_days.eur": 122,
      "stripe.fees.last_30_days.jpy": 54,
      "stripe.fees.last_30_days.usd": 473,
    });
    // November's fees in balance-transactions.json, per currency: EUR 117 + 5 on the euro charge;
    // JPY 54; USD 88 + 10 on today's charge (its 50 application fee goes to a platform, not Stripe)
    // plus the 200 stripe_fee transaction. The 30 days again would add 122, 54, and 473.
    const once = [
      { currency: "EUR", verifiedMinor: 117 + 5, estimatedMinor: null },
      { currency: "JPY", verifiedMinor: 54, estimatedMinor: null },
      { currency: "USD", verifiedMinor: 88 + 10 + 200, estimatedMinor: null },
    ];
    expect(dashboardSpendAfterSync(stripeAdapter, result.metrics, now)).toEqual({ provider: once, totals: once });
  });

  it("keeps currencies separate: one metric per currency, key suffix matching the currency", async () => {
    const { fetch } = fakeFetch(syncRoutes);
    const { ctx } = context(fetch);

    const { metrics } = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);

    for (const metric of metrics) {
      expect(metric.metricKey.endsWith(`.${"currency" in metric ? metric.currency.toLowerCase() : "?"}`)).toBe(true);
    }
    expect(new Set(metrics.map((metric) => metric.metricKey)).size).toBe(metrics.length);
    expect(metrics.filter((metric) => "currency" in metric && metric.currency === "JPY")).toHaveLength(4);
  });

  it("sums integer minor amounts exactly with no rounding, including zero-decimal JPY", async () => {
    const big = Number.MAX_SAFE_INTEGER - 1;
    const { fetch } = fakeFetch({
      "/v1/balance_transactions": ok({
        object: "list",
        has_more: false,
        data: [
          { id: "txn_a", amount: big - 1, created: nowSeconds - 60, currency: "jpy", fee_details: [], type: "charge" },
          { id: "txn_b", amount: 1, created: nowSeconds - 120, currency: "jpy", fee_details: [], type: "charge" },
        ],
      }),
      "/v1/events": emptyList,
    });
    const { ctx } = context(fetch);

    const { metrics } = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);

    expect(amounts(metrics)["stripe.revenue.month.jpy"]).toBe(big);
    expect(amounts(metrics)["stripe.fees.month.jpy"]).toBe(0);
  });

  it("emits no customer names, emails, addresses, phone numbers, card details, or free text (privacy)", async () => {
    const { fetch } = fakeFetch(syncRoutes);
    const { ctx } = context(fetch);

    const result = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);
    const emitted = JSON.stringify([result.metrics, result.events]);

    for (const personal of [
      "jane.doe@example.com",
      "Jane Doe",
      "1 Main Street",
      "Springfield",
      "+15555550123",
      "4242",
      "visa",
      "VIP",
      "was declined",
      "cus_fixture",
    ]) {
      expect(emitted).not.toContain(personal);
    }
    for (const field of ["email", "name", "phone", "address", "billing_details", "payment_method_details", "metadata", "description"]) {
      expect(emitted).not.toContain(`"${field}"`);
    }
  });

  it("produces identical metric keys and event dedupe keys across two syncs with overlap, using the cursor", async () => {
    const { fetch, calls } = fakeFetch(syncRoutes);
    const { ctx } = context(fetch);

    const first = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);
    const second = await stripeAdapter.sync(
      { credential: credential(), externalAccountId: accountId, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) },
      ctx,
    );

    expect(second.metrics.map((metric) => metric.metricKey)).toEqual(first.metrics.map((metric) => metric.metricKey));
    expect(second.events.map((event) => event.dedupeKey)).toEqual(first.events.map((event) => event.dedupeKey));
    expect(second.cursor).toBe(first.cursor);
    expect(second.eventsCoveredFrom).toBeUndefined();
    const eventCalls = calls.filter((call) => call.url.pathname === "/v1/events");
    expect(eventCalls[1]?.url.searchParams.get("created[gte]")).toBe("1794308400");
  });

  it("clamps a cursor older than the 30 day event retention and logs the gap", async () => {
    const { fetch, calls } = fakeFetch({ "/v1/balance_transactions": emptyList, "/v1/events": emptyList });
    const { ctx, logger } = context(fetch);

    await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId, cursor: "1000" }, ctx);

    const eventsCall = calls.find((call) => call.url.pathname === "/v1/events");
    expect(eventsCall?.url.searchParams.get("created[gte]")).toBe(String(retentionStartSeconds));
    expect(logger.warn).toHaveBeenCalledWith("stripe.events.gap", expect.any(Object));
  });

  it("returns no metrics and no events for empty lists, with the events at the retention start and every day kept empty", async () => {
    const { fetch } = fakeFetch({ "/v1/balance_transactions": emptyList, "/v1/events": emptyList });
    const { ctx } = context(fetch);

    const { cursor, ...result } = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);

    expect(result).toEqual({ metrics: [], events: [], eventsCoveredFrom: "2026-10-12" });
    expect(JSON.parse(cursor ?? "")).toEqual({
      v: 3,
      events: { newest: retentionStartSeconds },
      money: { days: Object.fromEntries(utcDates("2026-10-11", "2026-11-09").map((date) => [date, {}])) },
    });
  });

  it("stops the events at 10 pages and the balance transactions at 100, and reports no partial money totals", async () => {
    let counter = 0;
    const page: Route = (url) => {
      counter += 1;
      const isEvents = url.pathname === "/v1/events";
      const item = isEvents
        ? { id: `evt_page_${counter}`, type: "customer.created", created: nowSeconds - counter, data: { object: { id: `cus_${counter}` } } }
        : { id: `txn_page_${counter}`, amount: 100, created: nowSeconds - counter, currency: "usd", fee_details: [], type: "charge" };
      return Response.json({ object: "list", data: [item], has_more: true });
    };
    const { fetch, calls } = fakeFetch({ "/v1/balance_transactions": page, "/v1/events": page });
    const { ctx, logger } = context(fetch);

    const result = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);

    const balanceCalls = calls.filter((call) => call.url.pathname === "/v1/balance_transactions");
    const eventCalls = calls.filter((call) => call.url.pathname === "/v1/events");
    // The clock stands still here, so the page cap stops the balance transactions, not the 30 seconds.
    expect(balanceCalls).toHaveLength(100);
    expect(eventCalls).toHaveLength(10);
    expect(balanceCalls[0]?.url.searchParams.has("starting_after")).toBe(false);
    expect(balanceCalls[1]?.url.searchParams.get("starting_after")).toMatch(/^txn_page_/);
    expect(result.metrics).toEqual([]);
    expect(result.events).toHaveLength(10);
    // Where the events stopped is kept for the next sync, and nothing is covered yet (#724). Both
    // lists share one page counter, so the times come from the events read. Every transaction read
    // is from today, so no day is whole and none is kept.
    const created = result.events.map((event) => event.occurredAt.getTime() / 1000);
    expect(JSON.parse(result.cursor ?? "")).toEqual({
      v: 3,
      events: { newest: Math.max(...created), backfill: { since: retentionStartSeconds, until: Math.min(...created) } },
      money: { days: {} },
    });
    expect(result.eventsCoveredFrom).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith("stripe.balance_transactions.truncated", expect.objectContaining({ pages: 100 }));
    expect(logger.warn).toHaveBeenCalledWith("stripe.balance_transactions.incomplete", {
      unknownDays: 31,
      firstUnknown: "2026-10-11",
      lastUnknown: "2026-11-10",
      lastThirtyDaysStartKnown: false,
    });
    expect(logger.warn).toHaveBeenCalledWith("stripe.events.truncated", expect.any(Object));
  });

  describe("events from the first whole day of the 30 days GET /v1/events keeps (#724)", () => {
    const HOUR_SECONDS = 3_600;

    /**
     * GET /v1/events over customer.created events at `times` (Unix seconds), newest first, with
     * `created[gte]`, `created[lte]`, `starting_after`, and `limit` applied the way Stripe documents
     * them, and nothing older than 30 days before `at()`.
     */
    function eventHistory(times: readonly number[], at: () => Date): Route {
      return (url) => {
        const keptFrom = Math.floor(at().getTime() / 1000) - 30 * 24 * HOUR_SECONDS;
        const gte = Number(url.searchParams.get("created[gte]") ?? 0);
        const lte = Number(url.searchParams.get("created[lte]") ?? Number.POSITIVE_INFINITY);
        const matching = [...times].filter((created) => created >= Math.max(gte, keptFrom) && created <= lte).sort((a, b) => b - a);
        const after = url.searchParams.get("starting_after");
        const start = after === null ? 0 : matching.findIndex((created) => `evt_${created}` === after) + 1;
        const limit = Number(url.searchParams.get("limit"));
        const page = matching.slice(start, start + limit);
        return Response.json({
          object: "list",
          has_more: start + limit < matching.length,
          data: page.map((created) => ({ id: `evt_${created}`, type: "customer.created", created, data: { object: { id: `cus_${created}` } } })),
        });
      };
    }

    async function syncAt(at: Date, times: readonly number[], cursor: string | undefined) {
      const { fetch, calls } = fakeFetch({ "/v1/balance_transactions": emptyList, "/v1/events": eventHistory(times, () => at) });
      const { ctx } = context(fetch);
      const result = await stripeAdapter.sync(
        { credential: credential(), externalAccountId: accountId, ...(cursor === undefined ? { backfillFrom: backfillFrom(at) } : { cursor }) },
        { ...ctx, now: () => at },
      );
      return { result, eventCalls: calls.filter((call) => call.url.pathname === "/v1/events") };
    }

    it("reads the 30 days Stripe keeps on a first sync and is covered from the first whole UTC day of them", async () => {
      const { result, eventCalls } = await syncAt(now, [nowSeconds - HOUR_SECONDS, retentionStartSeconds], undefined);
      expect(eventCalls.map((call) => call.url.searchParams.get("created[gte]"))).toEqual([String(retentionStartSeconds)]);
      expect(result.events).toHaveLength(2);
      // The 30 days start at 12:00 UTC on 2026-10-11, so 2026-10-12 is the first whole day.
      expect(result.eventsCoveredFrom).toBe("2026-10-12");
      expect(checkSyncResult(stripeAdapter, accountId, result, { backfillFrom: backfillFrom(now), now })).toEqual([]);
    });

    it("is covered from the day the 30 days start on when they start at 00:00 UTC (boundary)", async () => {
      const midnight = new Date("2026-11-10T00:00:00Z");
      const { result } = await syncAt(midnight, [], undefined);
      expect(result.eventsCoveredFrom).toBe("2026-10-11");
    });

    it("keeps a capped first sync uncovered, then is covered once a later sync reads back to the start", async () => {
      // 1,200 events, one every 30 minutes: 1,000 fit the first sync's ten pages of 100.
      const times = Array.from({ length: 1_200 }, (_, index) => nowSeconds - (index + 1) * 1_800);
      const first = await syncAt(now, times, undefined);
      expect(first.result.events).toHaveLength(1_000);
      expect(first.result.eventsCoveredFrom).toBeUndefined();
      const oldestRead = nowSeconds - 1_000 * 1_800;
      expect(JSON.parse(first.result.cursor ?? "").events).toEqual({
        newest: nowSeconds - 1_800,
        backfill: { since: retentionStartSeconds, until: oldestRead },
      });

      const later = new Date(now.getTime() + HOUR_SECONDS * 1000);
      const laterRetentionStart = retentionStartSeconds + HOUR_SECONDS;
      const second = await syncAt(later, times, first.result.cursor);
      // The new events first, then the 201 still to read (the oldest one read again) in pages of 100.
      expect(second.eventCalls.map((call) => [call.url.searchParams.get("created[gte]"), call.url.searchParams.get("created[lte]")])).toEqual([
        [String(nowSeconds - 1_800), null],
        ...Array.from({ length: 3 }, () => [String(laterRetentionStart), String(oldestRead)]),
      ]);
      // Everything from 13:00 UTC on 2026-10-11, the start of the 30 days kept then, was read.
      expect(second.result.eventsCoveredFrom).toBe("2026-10-12");
      expect(JSON.parse(second.result.cursor ?? "").events).toEqual({ newest: nowSeconds - 1_800 });
      expect(checkSyncResult(stripeAdapter, accountId, second.result, { now: later })).toEqual([]);
      const read = new Set([...first.result.events, ...second.result.events].map((event) => event.dedupeKey));
      expect(read.size).toBe(times.filter((created) => created >= laterRetentionStart).length);
    });

    it("is covered from the next whole day when the first one ages out while the read catches up (boundary)", async () => {
      // First synced at 23:30 UTC, so the 30 days start at 23:30 on 2026-10-11.
      const firstAt = new Date("2026-11-10T23:30:00Z");
      const firstSeconds = firstAt.getTime() / 1000;
      const times = Array.from({ length: 1_100 }, (_, index) => firstSeconds - (index + 1) * 2_000);
      const first = await syncAt(firstAt, times, undefined);
      expect(first.result.eventsCoveredFrom).toBeUndefined();
      // An hour later 00:00 to 00:30 UTC on 2026-10-12 is no longer kept, so that day is not whole.
      const second = await syncAt(new Date(firstAt.getTime() + HOUR_SECONDS * 1000), times, first.result.cursor);
      expect(second.result.eventsCoveredFrom).toBe("2026-10-13");
    });
  });

  describe("on an account's first sync (backfillFrom)", () => {
    const backfill = backfillFrom(now);
    const charge = (id: string, iso: string, amount: number, currency = "usd", feeMinor = 0) => ({
      id,
      amount,
      created: seconds(iso),
      currency,
      fee_details: feeMinor === 0 ? [] : [{ amount: feeMinor, currency, type: "stripe_fee" }],
      type: "charge",
    });
    const list = (data: readonly unknown[]): Route => ok({ object: "list", data, has_more: false });
    const live = (metrics: readonly AdapterMetric[]) => metrics.filter((metric) => metric.forDate === undefined);
    const onDay = (metrics: readonly AdapterMetric[], forDate: string) => amounts(metrics.filter((metric) => metric.forDate === forDate));
    // `later`: a sync after the first, which has no backfillFrom.
    const firstSync = async (balanceTransactions: Route, later = false, clock: () => Date = () => now) => {
      const { fetch, calls } = fakeFetch({ "/v1/balance_transactions": balanceTransactions, "/v1/events": emptyList });
      const { ctx, logger } = context(fetch);
      const result = await stripeAdapter.sync(
        { credential: credential(), externalAccountId: accountId, ...(later ? {} : { backfillFrom: backfill }) },
        { ...ctx, now: clock },
      );
      return { calls, logger, result };
    };

    it("reads from 62 days back and states each day's revenue and fees per currency, leaving the live readings unchanged", async () => {
      const { calls, result } = await firstSync(ok(balanceTransactionsFixture));

      expect(backfill).toBe("2026-09-09");
      expect(checkSyncResult(stripeAdapter, accountId, result, { backfillFrom: backfill })).toEqual([]);
      const balanceCall = calls.find((call) => call.url.pathname === "/v1/balance_transactions");
      expect(balanceCall?.url.searchParams.get("created[gte]")).toBe(String(seconds("2026-09-09T00:00:00Z")));
      expect(amounts(live(result.metrics))).toEqual({
        "stripe.fees.month.eur": 122,
        "stripe.fees.month.jpy": 54,
        "stripe.fees.month.usd": 298,
        "stripe.revenue.month.eur": 3000,
        "stripe.revenue.month.jpy": 1500,
        "stripe.revenue.month.usd": 1000,
        "stripe.fees.last_30_days.eur": 122,
        "stripe.fees.last_30_days.jpy": 54,
        "stripe.fees.last_30_days.usd": 473,
        "stripe.revenue.last_30_days.eur": 3000,
        "stripe.revenue.last_30_days.jpy": 1500,
        "stripe.revenue.last_30_days.usd": 6000,
      });

      // Every day from backfillFrom to yesterday, each currency's revenue and fees, zero on a quiet day.
      const past = result.metrics.filter((metric) => metric.forDate !== undefined);
      expect([...new Set(past.map((metric) => metric.forDate))]).toEqual(utcDates("2026-09-09", "2026-11-09"));
      expect(past).toHaveLength(62 * 3 * 2);
      const quiet = { usd: 0, eur: 0, jpy: 0 };
      const day = (fees: Partial<typeof quiet>, revenue: Partial<typeof quiet>) =>
        Object.fromEntries(
          (["eur", "jpy", "usd"] as const).flatMap((currency) => [
            [`stripe.fees.month.${currency}`, { ...quiet, ...fees }[currency]],
            [`stripe.revenue.month.${currency}`, { ...quiet, ...revenue }[currency]],
          ]),
        );
      expect(onDay(past, "2026-09-09")).toEqual(day({}, {}));
      expect(onDay(past, "2026-10-20")).toEqual(day({ usd: 175 }, { usd: 5000 }));
      expect(onDay(past, "2026-11-02")).toEqual(day({ eur: 122 }, { eur: 3000 }));
      // A day of refunds is revenue below zero.
      expect(onDay(past, "2026-11-05")).toEqual(day({}, { usd: -1000 }));
      expect(onDay(past, "2026-11-08")).toEqual(day({ usd: 200 }, {}));
      // The transfer the same day is neither revenue nor a fee.
      expect(onDay(past, "2026-11-09")).toEqual(day({ jpy: 54 }, { jpy: 1500 }));
      expect(past.find((metric) => metric.forDate === "2026-10-20" && metric.metricKey === "stripe.revenue.month.usd")).toMatchObject({
        kind: "revenue",
        currency: "USD",
        label: "Revenue net of refunds, 2026-10-20 (USD)",
        retrievedAt: now,
        timeframe: { type: "period", start: new Date("2026-10-20T00:00:00Z"), end: new Date("2026-10-21T00:00:00Z") },
        provenance: { source: "provider_api", endpoint: "https://api.stripe.com/v1/balance_transactions" },
      });
      // Past days are never spend of the current billing period.
      expect(dashboardSpendAfterSync(stripeAdapter, result.metrics, now)).toEqual(dashboardSpendAfterSync(stripeAdapter, live(result.metrics), now));
    });

    it("gives a currency seen only on past days this month's and the last 30 days' readings at zero", async () => {
      const { result } = await firstSync(list([charge("txn_gbp", "2026-10-01T09:00:00Z", 2500, "gbp", 90)]));

      expect(checkSyncResult(stripeAdapter, accountId, result, { backfillFrom: backfill })).toEqual([]);
      expect(amounts(live(result.metrics))).toEqual({
        "stripe.fees.month.gbp": 0,
        "stripe.revenue.month.gbp": 0,
        "stripe.fees.last_30_days.gbp": 0,
        "stripe.revenue.last_30_days.gbp": 0,
      });
      expect(onDay(result.metrics, "2026-10-01")).toEqual({ "stripe.fees.month.gbp": 90, "stripe.revenue.month.gbp": 2500 });
    });

    const monthOnly = { "stripe.fees.month.usd": 0, "stripe.revenue.month.usd": 900 };
    it.each([
      { boundary: "the oldest read inside the previous month", oldest: "2026-10-21T12:00:00Z", firstDay: "2026-10-22", liveAmounts: monthOnly },
      { boundary: "the oldest read one second before the month began", oldest: "2026-10-31T23:59:59Z", firstDay: "2026-11-01", liveAmounts: monthOnly },
      // This month is not whole, and a past day needs this month's reading: nothing is stated.
      { boundary: "the oldest read at the month's first second", oldest: "2026-11-01T00:00:00Z", firstDay: null, liveAmounts: {} },
      {
        boundary: "the oldest read before the last 30 days began",
        oldest: "2026-09-20T12:00:00Z",
        firstDay: "2026-09-21",
        liveAmounts: { ...monthOnly, "stripe.fees.last_30_days.usd": 0, "stripe.revenue.last_30_days.usd": 900 },
      },
      {
        // The last 30 days and that day are dropped, but the oldest's currency still gets this month's keys at zero.
        boundary: "a currency read only in a window left out",
        oldest: "2026-10-21T12:00:00Z",
        currency: "eur",
        firstDay: "2026-10-22",
        liveAmounts: { ...monthOnly, "stripe.fees.month.eur": 0, "stripe.revenue.month.eur": 0 },
      },
      // A later sync, without backfillFrom: the same rule, with no past days.
      { boundary: "a later sync", oldest: "2026-10-21T12:00:00Z", later: true, firstDay: null, liveAmounts: monthOnly },
    ])(
      "at the budget states only the days after the oldest transaction read, and the windows it covers ($boundary)",
      async ({ oldest, currency = "usd", later = false, firstDay, liveAmounts }) => {
        const from = later ? undefined : backfill;
        let page = 0;
        let clockMs = now.getTime();
        // Nine pages of today's charges, then the oldest; every page says there is more, and the
        // tenth is answered once the 30 seconds are spent, so no page follows it.
        const pages: Route = () => {
          page += 1;
          if (page === 10) clockMs += 30_000;
          const item =
            page < 10 ? charge(`txn_today_${page}`, new Date(now.getTime() - page * 60_000).toISOString(), 100) : charge("txn_oldest", oldest, 100, currency);
          return Response.json({ object: "list", data: [item], has_more: true });
        };
        const { calls, logger, result } = await firstSync(pages, later, () => new Date(clockMs));

        expect(calls.filter((call) => call.url.pathname === "/v1/balance_transactions")).toHaveLength(10);
        expect(logger.warn).toHaveBeenCalledWith("stripe.balance_transactions.truncated", expect.objectContaining({ oldestCreatedSeconds: seconds(oldest) }));
        expect(checkSyncResult(stripeAdapter, accountId, result, from === undefined ? {} : { backfillFrom: from })).toEqual([]);
        expect(amounts(live(result.metrics))).toEqual(liveAmounts);
        const past = result.metrics.filter((metric) => metric.forDate !== undefined);
        const dates = firstDay === null ? [] : utcDates(firstDay, "2026-11-09");
        expect([...new Set(past.map((metric) => metric.forDate))]).toEqual(dates);
        // Each stated day has every currency of this month's reading, at zero: only the oldest was before today.
        const quietDay = Object.fromEntries(Object.keys(liveAmounts).filter((key) => key.includes(".month.")).map((key) => [key, 0]));
        for (const date of dates) expect(onDay(past, date)).toEqual(quietDay);
      },
    );

    it("leaves out, and logs, the fees of a day whose fees net to a credit, keeping its revenue", async () => {
      const credit = { id: "txn_fee_credit", amount: 300, created: seconds("2026-10-15T10:00:00Z"), currency: "usd", fee_details: [], type: "stripe_fee" };
      const { logger, result } = await firstSync(list([charge("txn_nov", "2026-11-03T10:00:00Z", 1000, "usd", 50), credit]));

      expect(checkSyncResult(stripeAdapter, accountId, result, { backfillFrom: backfill })).toEqual([]);
      expect(onDay(result.metrics, "2026-10-15")).toEqual({ "stripe.revenue.month.usd": 0 });
      expect(onDay(result.metrics, "2026-10-14")).toEqual({ "stripe.fees.month.usd": 0, "stripe.revenue.month.usd": 0 });
      expect(logger.warn).toHaveBeenCalledWith("stripe.fees.net_credit", { forDate: "2026-10-15", currency: "USD" });
    });

    it("states no past fees when this month's fees net to a credit, since they have no live reading", async () => {
      const credit = { id: "txn_fee_credit", amount: 300, created: seconds("2026-11-03T10:00:00Z"), currency: "usd", fee_details: [], type: "stripe_fee" };
      const { logger, result } = await firstSync(list([credit, charge("txn_oct", "2026-10-15T10:00:00Z", 1000, "usd", 50)]));

      expect(checkSyncResult(stripeAdapter, accountId, result, { backfillFrom: backfill })).toEqual([]);
      expect(result.metrics.filter((metric) => metric.kind === "verified_spend")).toEqual([]);
      expect(onDay(result.metrics, "2026-10-15")).toEqual({ "stripe.revenue.month.usd": 1000 });
      expect(logger.warn).toHaveBeenCalledWith("stripe.fees.net_credit", { window: "month", currency: "USD" });
    });
  });

  it.each([
    { name: "another account than the install's", externalAccountId: "acct_otheraccount1" },
    { name: "the install's account in another letter case", externalAccountId: accountId.toUpperCase() },
    { name: "an empty account id", externalAccountId: "" },
  ])("refuses $name as not covered, before any request (#820, boundary: another account)", async ({ externalAccountId }) => {
    const { fetch, calls } = fakeFetch(syncRoutes);
    const { ctx } = context(fetch);

    const error = await stripeAdapter.sync({ credential: credential(), externalAccountId }, ctx).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AccountNotCoveredError);
    expect(error).toMatchObject({ code: "account_not_covered" });
    expect(calls).toHaveLength(0);
  });

  it("throws auth revoked on 401", async () => {
    const unauthorized: Route = () => Response.json({ error: { type: "invalid_request_error" } }, { status: 401 });
    const { fetch } = fakeFetch({ "/v1/balance_transactions": unauthorized, "/v1/events": unauthorized });
    const { ctx } = context(fetch);

    await expect(
      stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx),
    ).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("throws rate limited with the Retry-After delay on 429", async () => {
    const limited: Route = () =>
      Response.json({}, { status: 429, headers: { "Retry-After": "30", "Stripe-Rate-Limited-Reason": "global-rate" } });
    const { fetch } = fakeFetch({ "/v1/balance_transactions": limited, "/v1/events": limited });
    const { ctx } = context(fetch);

    const error = await stripeAdapter
      .sync({ credential: credential(), externalAccountId: accountId }, ctx)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error).toMatchObject({ retryAfterMs: 30_000 });
  });

  it("returns events and a partial error naming balance_read when balance transactions are refused (403)", async () => {
    const { fetch } = fakeFetch({
      "/v1/balance_transactions": () => Response.json({}, { status: 403 }),
      "/v1/events": ok(eventsFixture),
    });
    const { ctx } = context(fetch);

    const result = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);

    expect(result.metrics).toEqual([]);
    expect(result.events).toHaveLength(6);
    expect(result.partialErrors).toHaveLength(1);
    expect(result.partialErrors?.[0]).toBeInstanceOf(PermissionMissingError);
    expect(result.partialErrors?.[0]?.missingScopes).toEqual(["balance_read"]);
  });

  it("keeps the events' place in the cursor when events are refused (403)", async () => {
    const { fetch } = fakeFetch({
      "/v1/balance_transactions": emptyList,
      "/v1/events": () => Response.json({}, { status: 403 }),
    });
    const { ctx } = context(fetch);

    const result = await stripeAdapter.sync(
      { credential: credential(), externalAccountId: accountId, cursor: "1794300000" },
      ctx,
    );

    expect(JSON.parse(result.cursor ?? "").events).toEqual({ newest: 1794300000 });
    expect(result.partialErrors?.[0]?.missingScopes).toEqual(["event_read"]);
  });

  it.each([
    {
      name: "balance transaction amount as a string",
      routes: {
        "/v1/balance_transactions": ok({
          has_more: false,
          data: [{ id: "txn_x", amount: "2000", created: nowSeconds, currency: "usd", fee_details: [], type: "charge" }],
        }),
        "/v1/events": emptyList,
      },
    },
    {
      name: "subscription event object without status",
      routes: {
        "/v1/balance_transactions": emptyList,
        "/v1/events": ok({
          has_more: false,
          data: [{ id: "evt_x", type: "customer.subscription.created", created: nowSeconds, data: { object: { id: "sub_x" } } }],
        }),
      },
    },
    {
      name: "charge currency that is not a three-letter code",
      routes: {
        "/v1/balance_transactions": emptyList,
        "/v1/events": ok({
          has_more: false,
          data: [
            { id: "evt_x", type: "charge.succeeded", created: nowSeconds, data: { object: { id: "ch_x", amount: 100, currency: "dollars" } } },
          ],
        }),
      },
    },
  ])("throws invalid_response on a schema mismatch: $name", async ({ routes }) => {
    const { fetch } = fakeFetch(routes);
    const { ctx } = context(fetch);

    await expect(
      stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx),
    ).rejects.toBeInstanceOf(InvalidResponseError);
  });
});

describe("stripe fees and revenue past 1,000 balance transactions (#774)", () => {
  const later = new Date(now.getTime() + 3_600_000);
  const novemberCharges = (count: number, prefix = "txn") => usdCharges(count, seconds("2026-11-01T00:00:00Z"), nowSeconds, prefix);
  // Where a read without `created[lt]` starts at `now` and in the hours after: 00:00 UTC on the day
  // the last 30 days start in.
  const windowsStart = String(seconds("2026-10-11T00:00:00Z"));
  /** A USD charge every 10 minutes from `first` to `last`, both included, so a page of 100 is under a day. */
  const tenMinuteCharges = (first: string, last: string) =>
    Array.from({ length: (seconds(last) - seconds(first)) / 600 + 1 }, (_, index) => usdCharge(`txn_${index}`, seconds(first) + index * 600, index));

  it.each([
    { count: 1_001, pages: 11 },
    { count: 5_000, pages: 50 },
  ])("reports both windows in full in one sync past 1,000 balance transactions: $count", async ({ count, pages }) => {
    const transactions = novemberCharges(count);

    const { result, logger, pages: read } = await syncMoneyAt(now, transactions);

    expect(read).toHaveLength(pages);
    expect(amounts(result.metrics)).toEqual(usdFigures(transactions, now));
    expect(logger.warn).not.toHaveBeenCalledWith("stripe.balance_transactions.incomplete", expect.anything());
    expect(checkSyncResult(stripeAdapter, accountId, result, { now })).toEqual([]);
  });

  it("reports no partial figure while a read the budget stopped goes on from the second it stopped at, then both windows in full (5,000 transactions)", async () => {
    const transactions = novemberCharges(5_000);
    // A second a page: the 30 pages the budget allows hold the newest 3,000, back to 19:12:00 UTC on
    // 2026-11-04, so 2026-11-05 is the first whole day read and 2026-11-04 is known from 19:12:01.
    const first = await syncMoneyAt(now, transactions, { msPerPage: 1_000 });
    expect(first.pages).toHaveLength(30);
    expect(first.result.metrics).toEqual([]);
    expect(Object.keys(keptDays(first.result.cursor))).toEqual(utcDates("2026-11-05", "2026-11-09"));
    const stoppedAt = seconds("2026-11-04T19:12:01Z");
    expect(keptInPart(first.result.cursor)).toMatchObject({ date: "2026-11-04", from: stoppedAt });
    expect(first.logger.warn).toHaveBeenCalledWith("stripe.balance_transactions.incomplete", {
      unknownDays: 25,
      firstUnknown: "2026-10-11",
      lastUnknown: "2026-11-04",
      lastThirtyDaysStartKnown: false,
    });

    const second = await syncMoneyAt(later, transactions, { cursor: first.result.cursor, msPerPage: 1_000 });

    // Back to the page that reaches the last day kept, then the days before it from the second the
    // first sync stopped at: what the first sync read is not read again to fill them.
    expect(ranges(second.pages)).toEqual([
      [windowsStart, null],
      [windowsStart, String(stoppedAt)],
    ]);
    expect(second.readBackTo).toBe("2026-11-09");
    expect(amounts(second.result.metrics)).toEqual(usdFigures(transactions, later));
    expect(checkSyncResult(stripeAdapter, accountId, second.result, { now: later })).toEqual([]);
    expect(keptInPart(second.result.cursor)).toBeUndefined();
  });

  it("keeps every day it holds and states no partial month when a read is cut short, then restates the month in full", async () => {
    const earlier = novemberCharges(500);
    const first = await syncMoneyAt(now, earlier);
    expect(amounts(first.result.metrics)).toEqual(usdFigures(earlier, now));

    // 4,000 more in the next hour, read at a second a page: the 30 pages the budget allows hold the
    // newest 3,000 only, so today is not whole and neither window is.
    const all = [...earlier, ...usdCharges(4_000, nowSeconds, nowSeconds + 3_600, "txn_busy")];
    const second = await syncMoneyAt(later, all, { cursor: first.result.cursor, msPerPage: 1_000 });
    expect(second.pages).toHaveLength(30);
    expect(second.result.metrics).toEqual([]);
    expect(keptDays(second.result.cursor)).toEqual(keptDays(first.result.cursor));
    // So the month's fees the first sync stored stay the provider's spend on the dashboard.
    const shown = dashboardSpendAfterSync(stripeAdapter, [...first.result.metrics, ...second.result.metrics], later);
    const feesBefore = usdFigures(earlier, now)["stripe.fees.month.usd"] ?? null;
    expect(shown.provider).toEqual([{ currency: "USD", verifiedMinor: feesBefore, estimatedMinor: null }]);

    // Answered at the usual pace, the next sync reads today's 4,026 again in 41 pages, the last one
    // reaching back past midnight to the days kept, and needs no other read.
    const last = new Date(later.getTime() + 3_600_000);
    const third = await syncMoneyAt(last, all, { cursor: second.result.cursor });
    expect(third.pages).toHaveLength(41);
    expect(ranges(third.pages)).toEqual([[windowsStart, null]]);
    expect(amounts(third.result.metrics)).toEqual(usdFigures(all, last));
  });

  it("reads every day again in one request while they fit in a page, so a transaction listed late on a kept day still counts", async () => {
    const transactions = novemberCharges(50);
    const first = await syncMoneyAt(now, transactions);
    // Listed only after the first sync kept its day.
    const listedLate = [...transactions, usdCharge("txn_late", seconds("2026-11-03T10:00:00Z"), 1)];

    const second = await syncMoneyAt(later, listedLate, { cursor: first.result.cursor });

    expect(second.pages).toEqual([[windowsStart, null]]);
    expect(amounts(second.result.metrics)).toEqual(usdFigures(listedLate, later));
  });

  it("goes on inside a past day too large for one sync from the second each read stopped at, until both windows are whole", async () => {
    // 100 charges this month, and 8,000 more on 2026-11-05 from 10:00 UTC, three a second. At a
    // second a page a sync reads 30 pages, so that day takes three syncs, and the first two each stop
    // after two of a second's three charges: the part kept leaves that second to the next read.
    const spikeFrom = seconds("2026-11-05T10:00:00Z");
    const spike = Array.from({ length: 8_000 }, (_, index) => usdCharge(`txn_spike_${index}`, spikeFrom + Math.floor(index / 3), index));
    const transactions = [...novemberCharges(100), ...spike];

    const first = await syncMoneyAt(now, transactions, { msPerPage: 1_000 });
    expect(first.result.metrics).toEqual([]);
    const firstPart = keptInPart(first.result.cursor);
    expect(firstPart?.date).toBe("2026-11-05");

    // On from the second the first sync stopped at, until its pages run out inside the same day.
    const second = await syncMoneyAt(later, transactions, { cursor: first.result.cursor, msPerPage: 1_000 });
    expect(ranges(second.pages)).toEqual([
      [windowsStart, null],
      [windowsStart, String(firstPart?.from)],
    ]);
    expect(second.result.metrics).toEqual([]);
    const secondPart = keptInPart(second.result.cursor);
    expect(secondPart?.date).toBe("2026-11-05");
    expect(secondPart?.from).toBeLessThan(firstPart?.from ?? 0);

    const last = new Date(later.getTime() + 3_600_000);
    const third = await syncMoneyAt(last, transactions, { cursor: second.result.cursor, msPerPage: 1_000 });
    expect(ranges(third.pages)).toEqual([
      [windowsStart, null],
      [windowsStart, String(secondPart?.from)],
    ]);
    expect(amounts(third.result.metrics)).toEqual(usdFigures(transactions, last));
    expect(keptInPart(third.result.cursor)).toBeUndefined();
  });

  it("carries refunds, fees billed on their own, and a second currency through the days kept into a later sync", async () => {
    const transactions: Transaction[] = [
      ...tenMinuteCharges("2026-10-01T00:00:00Z", "2026-11-10T12:00:00Z"),
      // A day whose revenue nets below zero.
      { id: "txn_refund", amount: -250_000, created: seconds("2026-11-05T09:35:00Z"), currency: "usd", fee_details: [], type: "refund" },
      // A fee billed as its own transaction, and a fee credit that leaves its day's fees below zero.
      { id: "txn_fee", amount: -1_500, created: seconds("2026-11-03T08:05:00Z"), currency: "usd", fee_details: [], type: "stripe_fee" },
      { id: "txn_fee_credit", amount: 9_000, created: seconds("2026-10-25T08:05:00Z"), currency: "usd", fee_details: [], type: "stripe_fee" },
      // A second currency, on one day.
      {
        id: "txn_eur",
        amount: 4_200,
        created: seconds("2026-10-20T15:05:00Z"),
        currency: "eur",
        fee_details: [{ amount: 150, currency: "eur", type: "stripe_fee" }],
        type: "charge",
      },
    ];
    const first = await syncMoneyAt(now, transactions);
    const kept = keptDays(first.result.cursor);
    expect(kept["2026-10-20"]?.EUR).toEqual([150, 4_200]);
    expect(kept["2026-10-25"]?.USD?.[0]).toBeLessThan(0);
    expect(kept["2026-11-05"]?.USD?.[1]).toBeLessThan(0);

    const second = await syncMoneyAt(later, transactions, { cursor: first.result.cursor });

    // Back to the page that reaches yesterday, then the last 30 days' first day from 13:00 UTC, when
    // they start: every other day comes from the cursor.
    expect(ranges(second.pages)).toEqual([
      [windowsStart, null],
      [String(seconds("2026-10-11T13:00:00Z")), String(seconds("2026-10-12T00:00:00Z"))],
    ]);
    expect(second.readBackTo).toBe("2026-11-09");
    // `moneyMetrics` totals the same transactions directly: an independent reading of both windows.
    const read = BalanceTransactionSchema.array().parse(transactions);
    expect(amounts(second.result.metrics)).toEqual(amounts(moneyMetrics(read, later, accountId, context(fakeFetch({}).fetch).ctx)));
    expect(checkSyncResult(stripeAdapter, accountId, second.result, { now: later })).toEqual([]);
  });

  it("reads nothing of the last 30 days' first day when it is kept without a transaction (boundary)", async () => {
    // More than a page, none before this month: the later sync's read stops at its first page.
    const transactions = novemberCharges(500);
    const first = await syncMoneyAt(now, transactions);

    const second = await syncMoneyAt(later, transactions, { cursor: first.result.cursor });

    expect(second.pages).toEqual([[windowsStart, null]]);
    expect(amounts(second.result.metrics)).toEqual(usdFigures(transactions, later));
  });

  it("counts a transaction Stripe lists late, reading its day again until the day ended an hour before the sync (boundary)", async () => {
    const charges = tenMinuteCharges("2026-10-12T00:00:00Z", "2026-11-10T02:00:00Z");
    // Created at 23:59 UTC on 2026-11-09, and listed only after 00:30 UTC.
    const late = usdCharge("txn_late", seconds("2026-11-09T23:59:00Z"), 1);
    const syncAt = async (iso: string, listed: boolean, cursor?: string) => {
      const at = new Date(iso);
      const history = [...charges, ...(listed ? [late] : [])].filter((transaction) => transaction.created * 1000 <= at.getTime());
      return { ...(await syncMoneyAt(at, history, { cursor })), figures: usdFigures(history, at) };
    };

    // Yesterday ended less than an hour ago, so it is not kept yet.
    const first = await syncAt("2026-11-10T00:30:00Z", false);
    expect(Object.keys(keptDays(first.result.cursor)).at(-1)).toBe("2026-11-08");

    // Now listed, and still within the hour: the sync reads all of yesterday again, back into the day
    // before, and counts it.
    const second = await syncAt("2026-11-10T00:59:59Z", true, first.result.cursor);
    expect(second.readBackTo).toBe("2026-11-08");
    expect(amounts(second.result.metrics)).toEqual(second.figures);
    expect(Object.keys(keptDays(second.result.cursor)).at(-1)).toBe("2026-11-08");

    // From 01:00 yesterday is kept, with the charge, and the sync after reads back only to the page
    // that reaches it.
    const third = await syncAt("2026-11-10T01:00:00Z", true, second.result.cursor);
    expect(Object.keys(keptDays(third.result.cursor)).at(-1)).toBe("2026-11-09");
    const fourth = await syncAt("2026-11-10T02:00:00Z", true, third.result.cursor);
    expect(fourth.readBackTo).toBe("2026-11-09");
    expect(amounts(fourth.result.metrics)).toEqual(fourth.figures);
  });

  it.each([
    { name: "the newest event's time", cursor: "1794300000" },
    { name: "an event read catching up (#724)", cursor: JSON.stringify({ v: 2, newest: 1794300000, backfill: { since: retentionStartSeconds, until: 1794000000 } }) },
  ])("reads both windows afresh after a cursor from before #774, going on with the events from it: $name", async ({ cursor }) => {
    const transactions = novemberCharges(10);

    const { result, pages } = await syncMoneyAt(now, transactions, { cursor });

    expect(pages).toEqual([[String(seconds("2026-10-11T00:00:00Z")), null]]);
    expect(amounts(result.metrics)).toEqual(usdFigures(transactions, now));
    expect(JSON.parse(result.cursor ?? "").events).toEqual({ newest: 1794300000 });
  });

  it("reads both windows afresh after a cursor it cannot read, and logs it", async () => {
    const transactions = novemberCharges(10);
    // A currency code Stripe sends but the cursor never holds: lowercase.
    const cursor = JSON.stringify({ v: 3, money: { days: { "2026-11-01": { usd: [30, 1000] } } } });

    const { result, pages, logger } = await syncMoneyAt(now, transactions, { cursor });

    expect(logger.warn).toHaveBeenCalledWith("stripe.cursor_invalid", {});
    expect(pages).toEqual([[String(seconds("2026-10-11T00:00:00Z")), null]]);
    expect(amounts(result.metrics)).toEqual(usdFigures(transactions, now));
  });

  it("keeps the days it holds in the cursor when balance transactions are refused (403)", async () => {
    const first = await syncMoneyAt(now, novemberCharges(10));
    const { fetch } = fakeFetch({ "/v1/balance_transactions": () => Response.json({}, { status: 403 }), "/v1/events": emptyList });

    const result = await stripeAdapter.sync(
      { credential: credential(), externalAccountId: accountId, ...(first.result.cursor === undefined ? {} : { cursor: first.result.cursor }) },
      context(fetch).ctx,
    );

    expect(result.metrics).toEqual([]);
    expect(result.partialErrors?.[0]?.missingScopes).toEqual(["balance_read"]);
    expect(keptDays(result.cursor)).toEqual(keptDays(first.result.cursor));
  });
});

describe("stripe payment events on the timeline (#261)", () => {
  const charge = (type: string, object: Record<string, unknown>) =>
    toActivityEvent({ id: "evt_x", type, created: nowSeconds, data: { object: { id: "ch_x", ...object } } }, accountId);

  it.each([
    { name: "a two-decimal currency", object: { amount: 4900, currency: "usd" }, title: "Payment succeeded: $49.00" },
    { name: "a zero-decimal currency (JPY)", object: { amount: 1900, currency: "jpy" }, title: "Payment succeeded: ¥1,900" },
    { name: "a three-decimal currency (KWD)", object: { amount: 1500, currency: "kwd" }, title: "Payment succeeded: KWD\u00a01.500" },
    { name: "a zero amount", object: { amount: 0, currency: "eur" }, title: "Payment succeeded: €0.00" },
    { name: "a missing amount", object: { currency: "usd" }, title: "Payment succeeded" },
    { name: "a missing currency", object: { amount: 4900 }, title: "Payment succeeded" },
  ])("titles a payment with $name", ({ object, title }) => {
    expect(charge("charge.succeeded", object)?.title).toBe(title);
  });

  it("keeps each payment in its own currency, never summed", () => {
    const titles = [
      charge("charge.succeeded", { amount: 4900, currency: "usd" }),
      charge("charge.succeeded", { amount: 1900, currency: "eur" }),
    ].map((event) => event?.title);
    expect(titles).toEqual(["Payment succeeded: $49.00", "Payment succeeded: €19.00"]);
  });

  it.each([
    { name: "a known code", code: "insufficient_funds", body: "The customer's account did not have enough funds." },
    {
      name: "an unknown code",
      code: "some_future_code",
      body: "Stripe gave a reason StackDash does not recognize. Open the payment in your Stripe Dashboard to see it.",
    },
    {
      name: "a code named like an Object.prototype member",
      code: "constructor",
      body: "Stripe gave a reason StackDash does not recognize. Open the payment in your Stripe Dashboard to see it.",
    },
    {
      name: "free text where the code belongs",
      code: "Card of Jane Doe was declined",
      body: "Stripe gave a reason StackDash does not recognize. Open the payment in your Stripe Dashboard to see it.",
    },
  ])("explains a failed payment with $name in a plain sentence, never the code", ({ code, body }) => {
    const event = charge("charge.failed", { amount: 1500, currency: "gbp", failure_code: code });
    expect(event).toMatchObject({ title: "Payment failed: £15.00", severity: "warning", body });
    expect(event?.body).not.toContain(code);
  });

  it("adds no body to a failed payment Stripe gave no code for", () => {
    expect(charge("charge.failed", { amount: 1500, currency: "usd", failure_code: null })?.body).toBeUndefined();
  });

  it.each([
    {
      name: "a full refund",
      object: { amount: 4900, amount_refunded: 4900, currency: "eur", refunded: true },
      title: "Payment refunded: €49.00",
    },
    { name: "a full refund without amount_refunded", object: { amount: 4900, currency: "eur", refunded: true }, title: "Payment refunded: €49.00" },
    {
      name: "a partial refund",
      object: { amount: 4900, amount_refunded: 900, currency: "usd", refunded: false },
      title: "Payment partially refunded: $9.00 of $49.00 so far",
    },
    {
      name: "a partial refund in a zero-decimal currency",
      object: { amount: 5000, amount_refunded: 1200, currency: "jpy", refunded: false },
      title: "Payment partially refunded: ¥1,200 of ¥5,000 so far",
    },
    {
      name: "a partial refund without amount_refunded, never the charge amount as the refund",
      object: { amount: 4900, currency: "usd", refunded: false },
      title: "Payment partially refunded",
    },
    {
      name: "a partial refund without the charge amount",
      object: { amount_refunded: 900, currency: "usd", refunded: false },
      title: "Payment partially refunded: $9.00",
    },
  ])("titles $name", ({ object, title }) => {
    expect(charge("charge.refunded", object)?.title).toBe(title);
  });
});

describe("stripeAdapter declarations", () => {
  it("polls hourly and declares the six timeline event types", () => {
    expect(stripeAdapter.pollIntervalSeconds).toBe(3600);
    expect(stripeAdapter.eventTypes.map((eventType) => eventType.id)).toEqual([
      "stripe.charge.succeeded",
      "stripe.charge.failed",
      "stripe.charge.refunded",
      "stripe.customer.created",
      "stripe.customer.subscription.created",
      "stripe.customer.subscription.deleted",
    ]);
  });
});

describe("stripeAdapter webhooks (#423, #481)", () => {
  // Made up, and built from parts so CI's secret scan (gitleaks) does not read it as a credential.
  const WEBHOOK_SECRET = ["whsec", "fixture", "endpoint"].join("_");
  const CHARGE_BODY = JSON.stringify(webhookChargeSucceededFixture);

  function descriptor(): WebhookDescriptor {
    const { webhooks } = stripeAdapter;
    if (webhooks === undefined) throw new Error("the Stripe adapter declares no webhook");
    return webhooks;
  }

  function request(rawBody: string, signature: string | null): WebhookRequest {
    const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
    if (signature !== null) headers.set(STRIPE_SIGNATURE_HEADER, signature);
    return { headers, rawBody: new TextEncoder().encode(rawBody) };
  }

  // A delivery as Stripe sends it: signed now with the endpoint's secret.
  function delivery(rawBody: string, timestampSeconds = nowSeconds): WebhookRequest {
    return request(rawBody, signStripeWebhook({ secret: WEBHOOK_SECRET, rawBody, timestampSeconds }));
  }

  function verify(webhookRequest: WebhookRequest) {
    return descriptor().verify(webhookRequest, new Secret(WEBHOOK_SECRET), now);
  }

  function parsed(rawBody: string) {
    const webhookRequest = delivery(rawBody);
    expect(verify(webhookRequest).ok).toBe(true);
    return descriptor().parse(webhookRequest, context(fakeFetch({}).fetch).ctx);
  }

  // The `v1` value of a signed header, to rebuild the header in other shapes.
  function v1(rawBody: string, timestampSeconds = nowSeconds, secret = WEBHOOK_SECRET): string {
    const value = signStripeWebhook({ secret, rawBody, timestampSeconds }).split(",v1=")[1];
    if (value === undefined) throw new Error("signStripeWebhook returned no v1 entry");
    return value;
  }

  it("declares an app-level endpoint with a live and a test mode secret, the polled events, and both uninstall events", () => {
    expect(checkAdapterDeclaration(stripeAdapter)).toEqual([]);
    expect(descriptor().registration).toEqual({ kind: "app", secretEnv: "STRIPE_WEBHOOK_SECRET", testModeSecretEnv: "STRIPE_WEBHOOK_TEST_SECRET" });
    expect(descriptor().subscriptions).toEqual([
      "charge.succeeded",
      "charge.failed",
      "charge.refunded",
      "customer.created",
      "customer.subscription.created",
      "customer.subscription.deleted",
      "apps.install.deleted",
      "account.application.deauthorized",
    ]);
  });

  it("verifies a signed delivery with the event id as delivery id, and maps it to the event polling stores", async () => {
    const webhookRequest = delivery(CHARGE_BODY);
    expect(verify(webhookRequest)).toEqual({ ok: true, deliveryId: "evt_fixture_charge_succeeded" });
    const outcome = descriptor().parse(webhookRequest, context(fakeFetch({}).fetch).ctx);
    expect(checkWebhookOutcome(stripeAdapter, outcome)).toEqual([]);

    // The same Stripe event read by polling: one dedupe key, so the timeline stores it once.
    const { ctx } = context(fakeFetch(syncRoutes).fetch);
    const result = await stripeAdapter.sync({ credential: credential(), externalAccountId: accountId }, ctx);
    const polled = result.events.find((event) => event.dedupeKey === "evt_fixture_charge_succeeded");
    expect(polled).toBeDefined();
    expect(outcome).toEqual({ kind: "events", externalAccountId: accountId, mode: "live", events: [polled] });
  });

  it("names test mode on a test mode event, with the same event polling with the test key stores (#481)", () => {
    const outcome = parsed(JSON.stringify({ ...webhookChargeSucceededFixture, livemode: false }));
    expect(outcome).toMatchObject({ kind: "events", externalAccountId: accountId, mode: "test", events: [{ dedupeKey: "evt_fixture_charge_succeeded" }] });
    expect(checkWebhookOutcome(stripeAdapter, outcome)).toEqual([]);
  });

  it("keeps no personal data from the delivered object (privacy)", () => {
    const emitted = JSON.stringify(parsed(CHARGE_BODY));
    for (const personal of ["jane.doe@example.com", "Jane Doe", "1 Main Street", "Springfield", "+15555550123", "4242", "visa", "VIP"]) {
      expect(emitted).not.toContain(personal);
    }
    for (const field of ["email", "name", "phone", "address", "billing_details", "payment_method_details", "metadata", "description"]) {
      expect(emitted).not.toContain(`"${field}"`);
    }
  });

  it.each([
    ["apps.install.deleted", webhookInstallDeletedFixture],
    ["account.application.deauthorized", webhookApplicationDeauthorizedFixture],
    // The name Stripe uses on endpoints pinned to an API version before 2026-09-30.
    ["app.install.deleted (older API versions)", { ...webhookInstallDeletedFixture, type: "app.install.deleted" }],
  ])("reports %s as an uninstall of the account, at the event's time, in live mode", (_case, fixture) => {
    const outcome = parsed(JSON.stringify(fixture));
    expect(outcome).toEqual({ kind: "uninstalled", externalAccountId: accountId, mode: "live", occurredAt: new Date(1794308400 * 1000) });
    expect(checkWebhookOutcome(stripeAdapter, outcome)).toEqual([]);
  });

  it.each([
    ["apps.install.deleted", webhookInstallDeletedFixture],
    ["account.application.deauthorized", webhookApplicationDeauthorizedFixture],
  ])("reports a test mode %s as an uninstall in test mode, so it never revokes a live connection (#481)", (_case, fixture) => {
    const outcome = parsed(JSON.stringify({ ...fixture, livemode: false }));
    expect(outcome).toEqual({ kind: "uninstalled", externalAccountId: accountId, mode: "test", occurredAt: new Date(1794308400 * 1000) });
    expect(checkWebhookOutcome(stripeAdapter, outcome)).toEqual([]);
  });

  it("accepts any of several v1 signatures, as while a secret is rolled, and ignores v0", () => {
    const other = v1(CHARGE_BODY, nowSeconds, "whsec_fixture_previous");
    const header = `t=${nowSeconds},v1=${other},v1=${v1(CHARGE_BODY)},v0=${other}`;
    expect(verify(request(CHARGE_BODY, header))).toEqual({ ok: true, deliveryId: "evt_fixture_charge_succeeded" });
  });

  it("accepts a timestamp exactly at the tolerance, either side (boundary)", () => {
    expect(verify(delivery(CHARGE_BODY, nowSeconds - STRIPE_WEBHOOK_TOLERANCE_SECONDS)).ok).toBe(true);
    expect(verify(delivery(CHARGE_BODY, nowSeconds + STRIPE_WEBHOOK_TOLERANCE_SECONDS)).ok).toBe(true);
  });

  const signedNow = () => v1(CHARGE_BODY);
  it.each<[string, () => string | null, string]>([
    ["no Stripe-Signature header", () => null, "missing_signature"],
    ["an empty header", () => " ", "missing_signature"],
    ["no v1 entry", () => `t=${nowSeconds}`, "missing_signature"],
    // A downgrade: only the scheme Stripe says to ignore, carrying a valid MAC.
    ["only a v0 entry", () => `t=${nowSeconds},v0=${signedNow()}`, "missing_signature"],
    ["no timestamp", () => `v1=${signedNow()}`, "malformed"],
    ["a timestamp that is not a number", () => `t=soon,v1=${signedNow()}`, "malformed"],
    ["two timestamps", () => `t=${nowSeconds},t=${nowSeconds},v1=${signedNow()}`, "malformed"],
    ["a signature made with another secret", () => `t=${nowSeconds},v1=${v1(CHARGE_BODY, nowSeconds, "whsec_fixture_other")}`, "bad_signature"],
    ["a tampered body", () => `t=${nowSeconds},v1=${v1(CHARGE_BODY.replace("acct_fixture123", "acct_fixture999"))}`, "bad_signature"],
    // A captured signature under a fresh timestamp: the timestamp is signed.
    ["a signature replayed under a new timestamp", () => `t=${nowSeconds},v1=${v1(CHARGE_BODY, nowSeconds - 3600)}`, "bad_signature"],
    ["a timestamp one second past the tolerance", () => `t=${nowSeconds - 301},v1=${v1(CHARGE_BODY, nowSeconds - 301)}`, "stale"],
    ["a timestamp one second past the tolerance in the future", () => `t=${nowSeconds + 301},v1=${v1(CHARGE_BODY, nowSeconds + 301)}`, "stale"],
  ])("rejects a delivery with %s (boundary)", (_case, header, reason) => {
    expect(verify(request(CHARGE_BODY, header()))).toEqual({ ok: false, reason });
  });

  it.each([
    ["a body that is not JSON", "type=charge.succeeded"],
    ["an event without an id", JSON.stringify({ ...webhookChargeSucceededFixture, id: undefined })],
    ["an event id longer than a delivery id may be", JSON.stringify({ ...webhookChargeSucceededFixture, id: `evt_${"a".repeat(200)}` })],
  ])("rejects a correctly signed delivery with %s as malformed (boundary)", (_case, body) => {
    expect(verify(delivery(body))).toEqual({ ok: false, reason: "malformed" });
  });

  it.each([
    ["an event on the app owner's own account (no account)", { ...webhookChargeSucceededFixture, account: undefined }],
    ["an event type the timeline does not show", { ...webhookChargeSucceededFixture, type: "payout.paid" }],
    ["an event with no livemode", { ...webhookChargeSucceededFixture, livemode: undefined }],
  ])("ignores %s (boundary)", (_case, fixture) => {
    expect(parsed(JSON.stringify(fixture))).toMatchObject({ kind: "ignored" });
  });

  it("acknowledges and drops an object the allowlist rejects, logging the event type only", () => {
    const body = JSON.stringify({
      ...webhookChargeSucceededFixture,
      data: { object: { ...webhookChargeSucceededFixture.data.object, amount: -1 } },
    });
    const webhookRequest = delivery(body);
    const { ctx, logger } = context(fakeFetch({}).fetch);
    expect(descriptor().parse(webhookRequest, ctx)).toMatchObject({ kind: "ignored" });
    expect(logger.warn).toHaveBeenCalledWith("stripe.webhook.object_rejected", { eventType: "charge.succeeded" });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("Jane Doe");
  });
});

describe("stripeAdapter.modeOf (#481)", () => {
  it.each([
    { name: "a live mode grant", metadata: { stripeUserId: accountId, livemode: "true" }, mode: "live" },
    { name: "a test mode grant", metadata: { stripeUserId: accountId, livemode: "false" }, mode: "test" },
    { name: "a grant without livemode (boundary: missing)", metadata: { stripeUserId: accountId }, mode: null },
    { name: "a livemode that is not a boolean (boundary: drifted)", metadata: { stripeUserId: accountId, livemode: "TRUE" }, mode: null },
  ])("reads $name as $mode", ({ metadata, mode }) => {
    expect(stripeAdapter.modeOf?.(credential(true, metadata))).toBe(mode);
  });
});
