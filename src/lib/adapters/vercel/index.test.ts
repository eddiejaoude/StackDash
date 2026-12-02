import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { ConnectionInput, SnapshotInput } from "@/lib/dashboard/aggregate";
import {
  buildHeadline,
  headlineEventTypes,
  headlineWindows,
  type DateRange,
  type FigureValue,
  type HeadlineWindowKind,
  type MoneyFigure,
} from "@/lib/dashboard/headline";
import { ingestSyncResult, toEventRow, toSnapshotRow } from "@/lib/jobs/ingest";
import { MemoryJobStore } from "@/lib/jobs/memory-store";
import { runTick } from "@/lib/jobs/runner";
import type { SyncDeps } from "@/lib/jobs/sync-connection";
import type { Logger } from "@/lib/log/logger";
import { memoryNotificationDeps } from "@/lib/notifications/memory-store";
import { hmacHex } from "@/lib/webhooks/signature";
import {
  AccountNotCoveredError,
  AdapterTimeoutError,
  AuthRevokedError,
  InvalidResponseError,
  PermissionMissingError,
  ProviderUnavailableError,
  RateLimitedError,
} from "../errors";
import { validateAdapterEvents } from "../events";
import { backfillFrom, utcDayStartMs } from "../backfill";
import { checkAdapterDeclaration, checkSyncResult, checkWebhookOutcome, dashboardSpendAfterSync } from "../harness";
import { validateAdapterMetrics, type AdapterMetric } from "../metrics";
import { declaredEventTypes, declaredProjectedSpend, declaredSignupDailyTotals, revenueProviderIds, spendProviderIds } from "../registry";
import {
  Secret,
  type FetchLike,
  type OAuthContext,
  type OAuthCredential,
  type WebhookDescriptor,
  type WebhookRequest,
} from "../types";
import {
  MAX_DEPLOYMENT_PAGES,
  VERCEL_SIGNATURE_HEADER,
  VERCEL_WEBHOOK_TOLERANCE_SECONDS,
  vercelAdapter,
} from "./index";

// Every fixture below is from documentation, not recorded: the sample payloads on
// docs/providers/vercel.md (Vercel REST API reference examples), trimmed, with synthetic ids and
// amounts. Replace them with sanitized recordings from a Pro test team once one exists (#47).
// - token-team.json / token-hobby.json: POST /v2/oauth/access_token code exchanges, team and Hobby
//   installs, as the documentation shows them: from an integration that issues long-lived tokens,
//   with no `expires_in`.
// - token-team-short-lived.json: the team's code exchange on an integration that issues short-lived
//   tokens, which adds `expires_in` (Migrating to Short-Lived Access Tokens).
// - token-client-credentials.json: the same endpoint's answer to the client credentials grant, the
//   documentation's example with the team's ids; its `scope` is the example's and is never read.
import tokenClientCredentials from "./fixtures/token-client-credentials.json";
import tokenHobby from "./fixtures/token-hobby.json";
import tokenTeamShortLived from "./fixtures/token-team-short-lived.json";
import tokenTeam from "./fixtures/token-team.json";
// - team.json: GET /v2/teams/{teamId}.
import team from "./fixtures/team.json";
// - deployments-page-1.json / deployments-page-2.json: GET /v7/deployments, two pages. Page 1
//   carries creator and Git meta fields so the tests prove they are dropped, and production
//   deployments; page 2 uses the documentation's string-typed timestamps and is a preview (`target`
//   null).
import deploymentsPage1 from "./fixtures/deployments-page-1.json";
import deploymentsPage2 from "./fixtures/deployments-page-2.json";

// - webhook-*.json: webhook deliveries built from the field tables of Vercel's Webhooks API
//   reference (envelope `{ id, type, createdAt, region, payload }`), with synthetic ids. The
//   deployment ids match the deployments fixtures, so a delivery and a poll of one deployment can
//   be compared. Git `meta`, `url`, and `alias` are kept so the tests prove they are dropped;
//   `payload.alias` is documented for `deployment.created` only and is added to the succeeded
//   delivery for that reason.
import webhookDeploymentError from "./fixtures/webhook-deployment-error.json";
import webhookDeploymentSucceeded from "./fixtures/webhook-deployment-succeeded.json";
import webhookRemoved from "./fixtures/webhook-integration-configuration-removed.json";

// - billing-charges.jsonl: GET /v1/billing/charges FOCUS rows, one per line, with sub-cent usage
//   amounts so the single rounding step is observable. Each covers the Vercel billing day of
//   2026-10-30, midnight to midnight in Los Angeles (07:00 UTC in summer time), as the reference
//   documents for `ChargePeriodStart`.
const billingJsonl = readFileSync(new URL("./fixtures/billing-charges.jsonl", import.meta.url), "utf8");

const NOW = new Date("2026-10-31T12:00:00Z");
const ACCESS_TOKEN = tokenTeam.access_token;
const TEAM_ID = "team_LLHUOMOoDlqOp8wPE4kFo9pE";
const USER_ID = "2tUzTmv4ljvFVHifEf9TGdpH";
const CONFIGURATION_ID = "icfg_6uKSUQ359QCbPfECTAY9murE";
const HOUR_MS = 60 * 60 * 1000;
// Where a sync with no cursor reads deployments from: 00:00 UTC, 62 days before NOW (#724).
const EVENTS_FROM = backfillFrom(NOW);
const EVENTS_SINCE = String(utcDayStartMs(EVENTS_FROM));

type Call = { url: URL; init: RequestInit | undefined };
type Route = (url: URL, init?: RequestInit) => Response;

function emptyDeployments(): Response {
  return Response.json({ deployments: [], pagination: { count: 0, next: null, prev: null } });
}

function jsonl(rows: readonly object[]): Response {
  return new Response(rows.map((row) => JSON.stringify(row)).join("\n"), {
    headers: { "content-type": "application/jsonl" },
  });
}

/**
 * Midnight in Los Angeles on `date`, where Vercel's billing days start: 07:00 UTC from 2026-03-09
 * to 2026-11-01 (Pacific daylight time), 08:00 UTC otherwise. Only for 2026 dates.
 */
function billingMidnight(date: string): string {
  return `${date}T${date >= "2026-03-09" && date <= "2026-11-01" ? "07" : "08"}:00:00.000Z`;
}

function nextDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 24 * HOUR_MS).toISOString().slice(0, 10);
}

/** One FOCUS row as the fake billing endpoint serves it: the fields StackDash reads. */
type ChargeRow = Readonly<{
  BilledCost: number | string;
  BillingCurrency: string;
  ChargeCategory: string;
  ChargePeriodStart: string;
  ChargePeriodEnd: string;
}>;

/** One FOCUS row for the Vercel billing day `date`, or for `period` when it is given. */
function charge(
  date: string,
  category: string,
  cost: number | string,
  options: Readonly<{ currency?: string; period?: readonly [string, string] }> = {},
): ChargeRow {
  const [start, end] = options.period ?? [billingMidnight(date), billingMidnight(nextDate(date))];
  return { BilledCost: cost, BillingCurrency: options.currency ?? "USD", ChargeCategory: category, ChargePeriodStart: start, ChargePeriodEnd: end };
}

/** Fake Vercel API serving the fixtures, with per-path overrides and a call log. */
function fakeVercel(overrides: Readonly<Record<string, Route>> = {}) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    const override = overrides[url.pathname];
    if (override !== undefined) return override(url, init);
    switch (url.pathname) {
      case "/v2/oauth/access_token":
        // A code exchange from an integration that issues long-lived tokens, or a client credentials request.
        return Response.json(formOf(init)["grant_type"] === "client_credentials" ? tokenClientCredentials : tokenTeam);
      case `/v2/teams/${TEAM_ID}`:
        return Response.json(team);
      case "/v7/deployments":
        return Response.json(url.searchParams.has("until") ? deploymentsPage2 : deploymentsPage1);
      case "/v1/billing/charges":
        return new Response(billingJsonl, { headers: { "content-type": "application/jsonl" } });
      default:
        return new Response(null, { status: 404 });
    }
  };
  const callsTo = (pathname: string) => calls.filter((call) => call.url.pathname === pathname);
  return { fetch, calls, callsTo };
}

/** The fields of a request's form-encoded body. */
function formOf(init: RequestInit | undefined): Record<string, string> {
  const body = init?.body;
  if (!(body instanceof URLSearchParams)) throw new Error("expected a form body");
  return Object.fromEntries(body.entries());
}

/** The token endpoint of an integration that issues short-lived tokens: its code exchange carries `expires_in`. */
const shortLivedTokens: Route = (_url, init) =>
  Response.json(formOf(init)["grant_type"] === "client_credentials" ? tokenClientCredentials : tokenTeamShortLived);

/** The token endpoint answering the code exchange with `exchange` and a client credentials request with `installation`. */
function tokenEndpoint(exchange: object, installation: object): Route {
  return (_url, init) => Response.json(formOf(init)["grant_type"] === "client_credentials" ? installation : exchange);
}

/** What a client credentials request for the team's installation sends. */
const renewalForm = {
  grant_type: "client_credentials",
  client_id: "oac_exampleClientId",
  client_secret: "example-client-secret",
  installation_id: CONFIGURATION_ID,
};

function makeCtx(fetch: FetchLike, extra: Record<string, Secret> = { integrationSlug: new Secret("stackdash-local") }) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx: OAuthContext = {
    fetch,
    now: () => NOW,
    timeoutMs: 1000,
    logger,
    client: { clientId: "oac_exampleClientId", clientSecret: new Secret("example-client-secret"), extra },
  };
  return { ctx, logger };
}

// As stored before #799, with the installing user's id beside the team id; `readScope` reads only
// the team id, so these also cover the credentials connected before then.
const teamCredential: OAuthCredential = {
  accessToken: new Secret(ACCESS_TOKEN),
  scopes: [...vercelAdapter.oauth.scopes],
  tokenType: "Bearer",
  metadata: { configurationId: CONFIGURATION_ID, userId: USER_ID, teamId: TEAM_ID },
};

const hobbyCredential: OAuthCredential = {
  ...teamCredential,
  metadata: { configurationId: tokenHobby.installation_id, userId: USER_ID },
};

const teamSync = { credential: teamCredential, externalAccountId: TEAM_ID };

function amounts(metrics: readonly { metricKey: string }[]) {
  return Object.fromEntries(
    metrics.map((metric) => [metric.metricKey, "amountMinor" in metric ? metric.amountMinor : undefined]),
  );
}

/** Every date from `from` up to, not including, `to`. */
function datesUntil(from: string, to: string): string[] {
  const out: string[] = [];
  for (let date = from; date < to; date = nextDate(date)) out.push(date);
  return out;
}

/** Billing that answers the month request (from `monthFrom`) with `month`, and any other range with `other`. */
function billing(monthFrom: string, month: Route, other: Route): Route {
  return (url) => (url.searchParams.get("from") === monthFrom ? month(url) : other(url));
}

function liveReadings(metrics: readonly AdapterMetric[]) {
  return amounts(metrics.filter((metric) => metric.forDate === undefined));
}

function ctxAt(at: Date, fetch: FetchLike) {
  const { ctx, logger } = makeCtx(fetch);
  return { ctx: { ...ctx, now: () => at }, logger };
}

/** How a request fails: with an HTTP status, before any response, or by outlasting `ctx.timeoutMs`. */
type Failure = number | "network" | "timeout";

/** `fetch`, except that each request `fails` picks out fails as `failure` says. */
function failing(fetch: FetchLike, fails: (url: URL) => boolean, failure: Failure): FetchLike {
  return async (input, init) => {
    if (!fails(new URL(input))) return fetch(input, init);
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure === "timeout") {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      return promise;
    }
    return new Response(null, { status: failure });
  };
}

const billingFailures = [
  { name: "a rate limit (429)", failure: 429, error: RateLimitedError, status: 429, code: "rate_limited" },
  { name: "an outage (500)", failure: 500, error: ProviderUnavailableError, status: 500, code: "provider_unavailable" },
  { name: "billing data unavailable (503)", failure: 503, error: ProviderUnavailableError, status: 503, code: "provider_unavailable" },
  { name: "no response", failure: "network", error: ProviderUnavailableError, status: undefined, code: "provider_unavailable" },
  { name: "a timeout", failure: "timeout", error: AdapterTimeoutError, status: undefined, code: "timeout" },
] as const satisfies readonly { name: string; failure: Failure; error: new (...args: never[]) => Error; status: number | undefined; code: string }[];

describe("vercelAdapter declaration", () => {
  it("polls hourly, declares no revoke, and discloses that deployment read includes build logs", () => {
    expect(vercelAdapter.pollIntervalSeconds).toBe(3600);
    expect(vercelAdapter.revoke).toBeUndefined();
    expect(vercelAdapter.oauth.pkce).toBe(false);
    expect(vercelAdapter.oauth.extraEnv).toEqual({ integrationSlug: "VERCEL_INTEGRATION_SLUG" });
    const deployment = vercelAdapter.permissions.find((permission) => permission.scope === "deployment:read");
    expect(deployment?.description).toMatch(/build logs/);
    expect(vercelAdapter.permissions.every((permission) => permission.access === "read")).toBe(true);
  });
});

describe("vercelAdapter.buildAuthorizeUrl", () => {
  it("builds the integration install URL from the slug with state only (no PKCE, no redirect)", () => {
    const { ctx } = makeCtx(fakeVercel().fetch);
    const url = vercelAdapter.buildAuthorizeUrl({
      client: ctx.client,
      state: "xyzABC123",
      redirectUri: "https://stackdash.example/api/connections/vercel/callback",
      codeChallenge: "ignored-challenge",
    });

    expect(url.origin + url.pathname).toBe("https://vercel.com/integrations/stackdash-local/new");
    expect([...url.searchParams.entries()]).toEqual([["state", "xyzABC123"]]);
  });

  it.each([
    { name: "missing slug", extra: {} },
    { name: "whitespace-only slug", extra: { integrationSlug: new Secret("   ") } },
    { name: "slug longer than 32 characters", extra: { integrationSlug: new Secret("a".repeat(33)) } },
  ])("rejects a $name", ({ extra }) => {
    const { ctx } = makeCtx(fakeVercel().fetch, extra);
    expect(() =>
      vercelAdapter.buildAuthorizeUrl({ client: ctx.client, state: "s", redirectUri: "https://x.example/cb" }),
    ).toThrow(/VERCEL_INTEGRATION_SLUG/);
  });
});

const callbackParams = {
  code: "jMIukZ1DBCKXHje3X14BCkU0",
  configurationId: CONFIGURATION_ID,
  teamId: TEAM_ID,
  state: "xyzABC123",
  next: "https://vercel.com/acme",
  source: "external",
};
const exchangeInput = {
  code: "jMIukZ1DBCKXHje3X14BCkU0",
  redirectUri: "https://stackdash.example/api/connections/vercel/callback",
  callbackParams,
};

/** A Hobby install's callback: no `teamId`, and the Hobby fixture's installation. */
const hobbyExchangeInput = {
  ...exchangeInput,
  callbackParams: {
    code: callbackParams.code,
    configurationId: tokenHobby.installation_id,
    state: callbackParams.state,
    next: callbackParams.next,
    source: callbackParams.source,
  },
};

/** The client credentials example answered for the Hobby installation, which has no team. */
const hobbyClientCredentials = { ...tokenClientCredentials, installation_id: tokenHobby.installation_id, team_id: null };

describe("vercelAdapter.exchangeCode", () => {
  it("posts the code, then stores a client credentials token for the installation with its expiry, never the exchange's token", async () => {
    const api = fakeVercel({ "/v2/oauth/access_token": shortLivedTokens });
    const { ctx } = makeCtx(api.fetch);

    const credential = await vercelAdapter.exchangeCode(exchangeInput, ctx);

    const requests = api.callsTo("/v2/oauth/access_token");
    expect(requests.map((call) => call.init?.method)).toEqual(["POST", "POST"]);
    expect(requests.map((call) => formOf(call.init))).toEqual([
      {
        client_id: "oac_exampleClientId",
        client_secret: "example-client-secret",
        code: "jMIukZ1DBCKXHje3X14BCkU0",
        redirect_uri: "https://stackdash.example/api/connections/vercel/callback",
      },
      renewalForm,
    ]);
    expect(credential.accessToken.reveal()).toBe(tokenClientCredentials.access_token);
    expect(credential.expiresAt).toEqual(new Date(NOW.getTime() + tokenClientCredentials.expires_in * 1000));
    expect(credential.refreshToken).toBeUndefined();
    expect(credential.metadata).toEqual({ configurationId: CONFIGURATION_ID, teamId: TEAM_ID });
    expect(credential.tokenType).toBe("Bearer");
    // The scopes the installation approved, never the token response's own `scope`.
    expect(credential.scopes).toEqual(vercelAdapter.oauth.scopes);
    expect(JSON.stringify(credential)).not.toContain(tokenClientCredentials.access_token);
  });

  it("keeps a long-lived token as the exchange returned it, with no expiry, when the response has no expires_in", async () => {
    const api = fakeVercel();
    const { ctx } = makeCtx(api.fetch);

    const credential = await vercelAdapter.exchangeCode(exchangeInput, ctx);

    expect(api.callsTo("/v2/oauth/access_token")).toHaveLength(1);
    expect(credential.accessToken.reveal()).toBe(ACCESS_TOKEN);
    expect(credential.expiresAt).toBeUndefined();
    expect(credential.refreshToken).toBeUndefined();
    expect(credential.metadata).toEqual({ configurationId: CONFIGURATION_ID, teamId: TEAM_ID });
    expect(credential.tokenType).toBe("Bearer");
    expect(credential.scopes).toEqual(vercelAdapter.oauth.scopes);
    expect(JSON.stringify(credential)).not.toContain(ACCESS_TOKEN);
  });

  it("omits teamId from metadata for a Hobby install (team_id null, no teamId callback param)", async () => {
    const api = fakeVercel({ "/v2/oauth/access_token": () => Response.json(tokenHobby) });
    const { ctx } = makeCtx(api.fetch);

    const credential = await vercelAdapter.exchangeCode(hobbyExchangeInput, ctx);

    expect(credential.metadata).toEqual({ configurationId: tokenHobby.installation_id, userId: USER_ID });
  });

  it.each([
    {
      name: "a short-lived token, neither response naming the user",
      exchange: { ...tokenTeamShortLived, user_id: undefined },
      installation: { ...tokenClientCredentials, user_id: undefined },
      requests: 2,
    },
    { name: "a long-lived token", exchange: { ...tokenTeam, user_id: undefined }, installation: tokenClientCredentials, requests: 1 },
    {
      name: "a short-lived token, both responses with user_id null",
      exchange: { ...tokenTeamShortLived, user_id: null },
      installation: { ...tokenClientCredentials, user_id: null },
      requests: 2,
    },
    { name: "a long-lived token with user_id empty", exchange: { ...tokenTeam, user_id: "" }, installation: tokenClientCredentials, requests: 1 },
  ])("connects a team whose code exchange has no user_id, identified by its team id: $name", async ({ exchange, installation, requests }) => {
    const api = fakeVercel({ "/v2/oauth/access_token": tokenEndpoint(exchange, installation) });
    const { ctx } = makeCtx(api.fetch);

    const credential = await vercelAdapter.exchangeCode(exchangeInput, ctx);

    expect(api.callsTo("/v2/oauth/access_token")).toHaveLength(requests);
    expect(credential.metadata).toEqual({ configurationId: CONFIGURATION_ID, teamId: TEAM_ID });
    await expect(vercelAdapter.listAccounts(credential, ctx)).resolves.toEqual([
      { externalId: TEAM_ID, displayName: "My Team", kind: "team" },
    ]);
  });

  it.each([
    // A different id in each response, so the code exchange's is shown to win.
    {
      name: "both token responses name it",
      exchange: { ...tokenHobby, expires_in: 3600 },
      installation: { ...hobbyClientCredentials, user_id: "user_from_client_credentials" },
    },
    {
      name: "only the client credentials response names it",
      exchange: { ...tokenHobby, user_id: undefined, expires_in: 3600 },
      installation: hobbyClientCredentials,
    },
    {
      name: "the code exchange's user_id is null and the client credentials response names it",
      exchange: { ...tokenHobby, user_id: null, expires_in: 3600 },
      installation: hobbyClientCredentials,
    },
    {
      name: "only the code exchange names it",
      exchange: { ...tokenHobby, expires_in: 3600 },
      installation: { ...hobbyClientCredentials, user_id: undefined },
    },
  ])("identifies a Hobby install with short-lived tokens by its user when $name", async ({ exchange, installation }) => {
    const api = fakeVercel({ "/v2/oauth/access_token": tokenEndpoint(exchange, installation) });
    const { ctx } = makeCtx(api.fetch);

    const credential = await vercelAdapter.exchangeCode(hobbyExchangeInput, ctx);

    expect(credential.accessToken.reveal()).toBe(tokenClientCredentials.access_token);
    expect(credential.metadata).toEqual({ configurationId: tokenHobby.installation_id, userId: USER_ID });
    await expect(vercelAdapter.listAccounts(credential, ctx)).resolves.toEqual([
      { externalId: USER_ID, displayName: "Vercel personal account", kind: "user" },
    ]);
  });

  it.each([
    {
      name: "a short-lived token, neither response naming the user",
      exchange: { ...tokenHobby, user_id: undefined, expires_in: 3600 },
      installation: { ...hobbyClientCredentials, user_id: undefined },
      requests: 2,
    },
    {
      name: "a short-lived token, user_id null in both responses",
      exchange: { ...tokenHobby, user_id: null, expires_in: 3600 },
      installation: { ...hobbyClientCredentials, user_id: null },
      requests: 2,
    },
    {
      name: "a long-lived token whose code exchange has no user_id",
      exchange: { ...tokenHobby, user_id: undefined },
      installation: hobbyClientCredentials,
      requests: 1,
    },
  ])("refuses a Hobby install it cannot identify as invalid_response (boundary): $name", async ({ exchange, installation, requests }) => {
    const api = fakeVercel({ "/v2/oauth/access_token": tokenEndpoint(exchange, installation) });

    await expect(vercelAdapter.exchangeCode(hobbyExchangeInput, makeCtx(api.fetch).ctx)).rejects.toMatchObject({
      code: "invalid_response",
    });
    expect(api.callsTo("/v2/oauth/access_token")).toHaveLength(requests);
  });

  it.each([
    { name: "callback configurationId differs from installation_id", params: { configurationId: "icfg_other" } },
    { name: "callback teamId differs from team_id", params: { teamId: "team_other" } },
  ])("rejects a tampered callback before any token is requested for it: $name", async ({ params }) => {
    const api = fakeVercel({ "/v2/oauth/access_token": shortLivedTokens });
    const { ctx } = makeCtx(api.fetch);
    await expect(
      vercelAdapter.exchangeCode({ ...exchangeInput, callbackParams: { ...callbackParams, ...params } }, ctx),
    ).rejects.toBeInstanceOf(InvalidResponseError);
    expect(api.callsTo("/v2/oauth/access_token")).toHaveLength(1);
  });

  it("maps a token response schema mismatch (no access_token) to invalid_response", async () => {
    const api = fakeVercel({
      "/v2/oauth/access_token": () => Response.json({ ...tokenTeam, access_token: undefined }),
    });
    const { ctx } = makeCtx(api.fetch);
    await expect(vercelAdapter.exchangeCode(exchangeInput, ctx)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("fails the connect when Vercel will not issue the installation a token (400 unauthorized_client)", async () => {
    const api = fakeVercel({
      "/v2/oauth/access_token": (url, init) =>
        formOf(init)["grant_type"] === "client_credentials"
          ? Response.json({ error: { code: "unauthorized_client", message: "Refused." } }, { status: 400 })
          : shortLivedTokens(url, init),
    });
    await expect(vercelAdapter.exchangeCode(exchangeInput, makeCtx(api.fetch).ctx)).rejects.toBeInstanceOf(InvalidResponseError);
  });
});

describe("vercelAdapter.refreshTokens", () => {
  // Within five minutes of expiry, where `refreshIfExpiring` renews it.
  const expiring: OAuthCredential = { ...teamCredential, expiresAt: new Date(NOW.getTime() + 60_000) };

  it("requests a token for the stored installation with the client credentials grant and keeps the grant", async () => {
    // Half an hour, not the example's hour: the expiry comes from `expires_in`, never an assumed hour.
    const api = fakeVercel({ "/v2/oauth/access_token": () => Response.json({ ...tokenClientCredentials, expires_in: 1800 }) });

    const renewed = await vercelAdapter.refreshTokens?.(expiring, makeCtx(api.fetch).ctx);

    const requests = api.callsTo("/v2/oauth/access_token");
    // The client id and secret in the form only, never HTTP Basic as well, and no `scope`.
    expect(requests.map((call) => formOf(call.init))).toEqual([renewalForm]);
    expect(new Headers(requests[0]?.init?.headers).has("authorization")).toBe(false);
    expect(renewed?.accessToken.reveal()).toBe(tokenClientCredentials.access_token);
    expect(renewed?.expiresAt).toEqual(new Date(NOW.getTime() + 1800 * 1000));
    expect(renewed?.refreshToken).toBeUndefined();
    expect(renewed?.tokenType).toBe("Bearer");
    expect(renewed?.scopes).toEqual(expiring.scopes);
    expect(renewed?.metadata).toEqual(expiring.metadata);
  });

  it.each([
    { name: "null", userId: null },
    { name: "empty", userId: "" },
    { name: "not a string", userId: 42 },
  ])("still renews when the response's user_id is $name, which counts as missing", async ({ userId }) => {
    const api = fakeVercel({ "/v2/oauth/access_token": () => Response.json({ ...tokenClientCredentials, user_id: userId }) });

    const renewed = await vercelAdapter.refreshTokens?.(expiring, makeCtx(api.fetch).ctx);

    expect(renewed?.accessToken.reveal()).toBe(tokenClientCredentials.access_token);
    expect(renewed?.metadata).toEqual(expiring.metadata);
  });

  it.each([
    { name: "400 invalid_grant: the installation is removed, disabled, or not this integration's", status: 400, code: "invalid_grant", error: AuthRevokedError },
    { name: "400 invalid_client: a wrong client secret, or the integration disabled or deleted", status: 400, code: "invalid_client", error: InvalidResponseError },
    { name: "401 invalid_client, as Vercel answers a failed HTTP Basic login", status: 401, code: "invalid_client", error: InvalidResponseError },
    { name: "400 unauthorized_client: the integration cannot use the grant", status: 400, code: "unauthorized_client", error: InvalidResponseError },
    { name: "400 invalid_request", status: 400, code: "invalid_request", error: InvalidResponseError },
    { name: "401 with no body (boundary)", status: 401, code: undefined, error: InvalidResponseError },
    { name: "401 with a code other than invalid_client (boundary)", status: 401, code: "unauthorized", error: InvalidResponseError },
    { name: "401 invalid_grant, which Vercel only documents as a 400 (boundary)", status: 401, code: "invalid_grant", error: InvalidResponseError },
    { name: "403 with no body, which Vercel does not document here (boundary)", status: 403, code: undefined, error: InvalidResponseError },
    { name: "429 rate_limit_exceeded", status: 429, code: "rate_limit_exceeded", error: RateLimitedError },
    { name: "503 with no body", status: 503, code: undefined, error: ProviderUnavailableError },
  ])("maps a refused renewal to its error: $name", async ({ status, code, error }) => {
    const refusal = code === undefined ? new Response(null, { status }) : Response.json({ error: { code, message: "Refused." } }, { status });
    const api = fakeVercel({ "/v2/oauth/access_token": () => refusal });
    await expect(vercelAdapter.refreshTokens?.(expiring, makeCtx(api.fetch).ctx)).rejects.toBeInstanceOf(error);
  });

  it.each([
    { status: 400, code: "invalid_client", message: "Vercel refused the token request (400 invalid_client)" },
    { status: 400, code: "unauthorized_client", message: "Vercel refused the token request (400 unauthorized_client)" },
    { status: 401, code: undefined, message: "Vercel refused the token request (401)" },
  ])("names the status and code of a refused renewal in the error it logs: $status $code", async ({ status, code, message }) => {
    const refusal = code === undefined ? new Response(null, { status }) : Response.json({ error: { code, message: "Refused." } }, { status });
    const api = fakeVercel({ "/v2/oauth/access_token": () => refusal });
    await expect(vercelAdapter.refreshTokens?.(expiring, makeCtx(api.fetch).ctx)).rejects.toMatchObject({ message, status });
  });

  it.each([
    { name: "a token for another installation", body: { ...tokenClientCredentials, installation_id: "icfg_other" } },
    { name: "no expires_in", body: { ...tokenClientCredentials, expires_in: undefined } },
    { name: "a token type other than Bearer", body: { ...tokenClientCredentials, token_type: "mac" } },
  ])("refuses a renewal answered with $name (boundary)", async ({ body }) => {
    const api = fakeVercel({ "/v2/oauth/access_token": () => Response.json(body) });
    await expect(vercelAdapter.refreshTokens?.(expiring, makeCtx(api.fetch).ctx)).rejects.toBeInstanceOf(InvalidResponseError);
  });

  it("asks for a reconnect without calling Vercel when the credential has no installation id", async () => {
    const api = fakeVercel();
    const withoutInstallation: OAuthCredential = { ...expiring, metadata: { userId: USER_ID, teamId: TEAM_ID } };
    await expect(vercelAdapter.refreshTokens?.(withoutInstallation, makeCtx(api.fetch).ctx)).rejects.toBeInstanceOf(AuthRevokedError);
    expect(api.calls).toHaveLength(0);
  });
});

describe("vercelAdapter tokens through the sync job (#757)", () => {
  const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
  const MINUTE_MS = 60_000;
  const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

  /**
   * A Vercel team connected at NOW through `exchangeCode`, the code exchange answered with
   * `exchange`, and stored as the callback stores it; `tickAt` runs the job tick at a later time, a
   * due sync of the connection included. Like Vercel, the fake refuses a token once its
   * `expires_in` has run out (401), which is how polling stopped an hour after connecting. Each
   * client credentials request gets a new token in the body `installation` (the documentation's
   * example by default), or the refusal `refuseRenewals` sets, and
   * `lockHeld` records for each whether the connection's refresh lock was held while Vercel was
   * asked.
   */
  async function connectTeam(
    exchange: Readonly<{ access_token: string; expires_in?: number; user_id?: string | undefined }>,
    installation: object = tokenClientCredentials,
  ) {
    let clock = NOW;
    const now = () => clock;
    const store = new MemoryJobStore(now);
    const expiresAt = new Map<string, number>();
    const lockHeld: boolean[] = [];
    let issued = 0;
    let refusal: Readonly<{ status: number; code: string | undefined }> | undefined;
    const api = fakeVercel({
      "/v2/oauth/access_token": (_url, init) => {
        if (formOf(init)["grant_type"] !== "client_credentials") {
          if (exchange.expires_in !== undefined) expiresAt.set(exchange.access_token, clock.getTime() + exchange.expires_in * 1000);
          return Response.json(exchange);
        }
        lockHeld.push(store.refreshLocks.size > 0);
        if (refusal !== undefined) {
          const { status, code } = refusal;
          return code === undefined ? new Response(null, { status }) : Response.json({ error: { code, message: "Refused." } }, { status });
        }
        issued += 1;
        const accessToken = `test-installation-access-token-${issued}`;
        expiresAt.set(accessToken, clock.getTime() + tokenClientCredentials.expires_in * 1000);
        return Response.json({ ...installation, access_token: accessToken });
      },
    });
    const fetch: FetchLike = async (input, init) => {
      const response = await api.fetch(input, init);
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
      const expiry = token === undefined ? undefined : expiresAt.get(token);
      return expiry !== undefined && expiry <= clock.getTime() ? new Response(null, { status: 401 }) : response;
    };
    const { ctx } = makeCtx(fetch);
    const credential = await vercelAdapter.exchangeCode(exchangeInput, ctx);
    const connection = store.addConnection({
      workspace_id: WORKSPACE_ID,
      provider: "vercel",
      display_name: "Vercel",
      granted_scopes: [...credential.scopes],
    });
    store.addAccount({ workspace_id: WORKSPACE_ID, connection_id: connection.id, external_id: TEAM_ID });
    store.credentials.set(connection.id, credential);
    const deps: SyncDeps = {
      store,
      getAdapter: () => vercelAdapter,
      loadOAuthClient: () => ctx.client,
      createOAuthContext: (client) => ({ ...ctx, client, now }),
      now,
      random: () => 0.5,
      logError: () => "REF-TEST",
      log: silent,
      evaluateAlerts: async () => {},
      evaluateAchievements: async () => 0,
      addMissingSourceWebhooks: async () => 0,
      notifications: () => memoryNotificationDeps(),
    };
    return {
      api,
      store,
      connection,
      credential,
      lockHeld,
      refuseRenewals(status: number, code: string | undefined) {
        refusal = { status, code };
      },
      /** Runs the job tick at `at` and returns the connection's latest sync job. */
      async tickAt(at: Date) {
        clock = at;
        await runTick(deps);
        const job = store.jobs.filter((row) => row.kind === "sync").at(-1);
        if (job === undefined) throw new Error("No sync job ran");
        return job;
      },
    };
  }

  /** The Authorization header of each Vercel API read in `calls`, token requests left out. */
  function readTokens(calls: readonly Call[]): Set<string | null> {
    return new Set(
      calls
        .filter((call) => call.url.pathname !== "/v2/oauth/access_token")
        .map((call) => new Headers(call.init?.headers).get("authorization")),
    );
  }

  it("syncs 61 minutes after connecting, after one renewal for the stored installation under the refresh lock", async () => {
    const team = await connectTeam(tokenTeamShortLived);

    // A first sync a minute after connecting, and the next 61 minutes after connecting, once the
    // token connecting stored has expired.
    expect(await team.tickAt(new Date(NOW.getTime() + MINUTE_MS))).toMatchObject({ status: "succeeded" });
    const firstSyncCalls = team.api.calls.length;
    const syncedAt = new Date(NOW.getTime() + 61 * MINUTE_MS);
    expect(await team.tickAt(syncedAt)).toMatchObject({ status: "succeeded" });

    // Connecting stored a token good for an hour, which the first sync used as it was.
    expect(team.credential.expiresAt).toEqual(new Date(NOW.getTime() + HOUR_MS));
    expect(readTokens(team.api.calls.slice(0, firstSyncCalls))).toEqual(new Set(["Bearer test-installation-access-token-1"]));
    // The second renewed it once, for the installation connecting stored, while holding the
    // connection's refresh lock (connecting asked before the connection existed), and saved the
    // new token, good for an hour from then, before syncing with it.
    const secondSync = team.api.calls.slice(firstSyncCalls);
    const renewals = secondSync.filter((call) => call.url.pathname === "/v2/oauth/access_token");
    expect(renewals.map((call) => formOf(call.init))).toEqual([renewalForm]);
    expect(team.lockHeld).toEqual([false, true]);
    const [renewed, ...more] = team.store.savedCredentials;
    expect(more).toEqual([]);
    expect(renewed?.accessToken.reveal()).toBe("test-installation-access-token-2");
    expect(renewed?.expiresAt).toEqual(new Date(syncedAt.getTime() + HOUR_MS));
    expect(renewed?.metadata).toEqual(team.credential.metadata);
    expect(readTokens(secondSync)).toEqual(new Set(["Bearer test-installation-access-token-2"]));
    expect(team.store.refreshLocks.size).toBe(0);
    expect(team.connection).toMatchObject({ status: "active", consecutive_failures: 0, last_error_code: null });
  });

  it("keeps syncing with a long-lived token (no expires_in) and never renews it", async () => {
    const team = await connectTeam(tokenTeam);
    expect(team.credential.expiresAt).toBeUndefined();

    for (const minutes of [1, 61]) {
      expect(await team.tickAt(new Date(NOW.getTime() + minutes * MINUTE_MS))).toMatchObject({ status: "succeeded" });
    }

    // The code exchange was the only token request, and every read used its token.
    expect(team.api.callsTo("/v2/oauth/access_token")).toHaveLength(1);
    expect(team.store.savedCredentials).toEqual([]);
    expect(readTokens(team.api.calls)).toEqual(new Set([`Bearer ${ACCESS_TOKEN}`]));
  });

  it("connects and syncs a team when neither token response carries user_id (#799)", async () => {
    const team = await connectTeam({ ...tokenTeamShortLived, user_id: undefined }, { ...tokenClientCredentials, user_id: undefined });
    expect(team.credential.metadata).toEqual({ configurationId: CONFIGURATION_ID, teamId: TEAM_ID });

    // The first sync with the token connecting stored, the second after renewing it.
    for (const minutes of [1, 61]) {
      expect(await team.tickAt(new Date(NOW.getTime() + minutes * MINUTE_MS))).toMatchObject({ status: "succeeded" });
    }

    expect(team.store.savedCredentials.map((credential) => credential.metadata)).toEqual([team.credential.metadata]);
    expect(team.connection).toMatchObject({ status: "active", consecutive_failures: 0, last_error_code: null });
  });

  it.each([
    {
      name: "400 invalid_grant, the installation removed",
      status: 400,
      code: "invalid_grant",
      job: { status: "failed", error_code: "auth_revoked" },
      connection: { status: "needs_attention", last_error_code: "auth_revoked" },
    },
    {
      name: "400 invalid_client, the integration disabled",
      status: 400,
      code: "invalid_client",
      job: { status: "queued", error_code: "invalid_response" },
      connection: { status: "active", last_error_code: "invalid_response" },
    },
    {
      name: "401 invalid_client, a wrong client secret",
      status: 401,
      code: "invalid_client",
      job: { status: "queued", error_code: "invalid_response" },
      connection: { status: "active", last_error_code: "invalid_response" },
    },
    {
      name: "401 with no body",
      status: 401,
      code: undefined,
      job: { status: "queued", error_code: "invalid_response" },
      connection: { status: "active", last_error_code: "invalid_response" },
    },
  ])("asks for a reconnect only when Vercel refuses the renewal with invalid_grant: $name", async ({ status, code, job, connection }) => {
    const team = await connectTeam(tokenTeamShortLived);
    team.refuseRenewals(status, code);

    expect(await team.tickAt(new Date(NOW.getTime() + 61 * MINUTE_MS))).toMatchObject(job);

    expect(team.connection).toMatchObject(connection);
    expect(team.store.savedCredentials).toEqual([]);
    expect(team.store.refreshLocks.size).toBe(0);
    // The expired token is never sent to Vercel.
    expect(readTokens(team.api.calls)).toEqual(new Set());
  });
});

describe("vercelAdapter.listAccounts", () => {
  it("returns the team the grant covers, read with the bearer token and teamId", async () => {
    const api = fakeVercel();
    const { ctx } = makeCtx(api.fetch);

    await expect(vercelAdapter.listAccounts(teamCredential, ctx)).resolves.toEqual([
      { externalId: TEAM_ID, displayName: "My Team", kind: "team" },
    ]);
    const [call] = api.calls;
    expect(call?.url.searchParams.get("teamId")).toBe(TEAM_ID);
    expect(new Headers(call?.init?.headers).get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
  });

  it("returns the personal account without a request for a Hobby install", async () => {
    const api = fakeVercel();
    const { ctx } = makeCtx(api.fetch);

    await expect(vercelAdapter.listAccounts(hobbyCredential, ctx)).resolves.toEqual([
      { externalId: USER_ID, displayName: "Vercel personal account", kind: "user" },
    ]);
    expect(api.calls).toHaveLength(0);
  });

  it("falls back to the slug when the team name is empty", async () => {
    const api = fakeVercel({ [`/v2/teams/${TEAM_ID}`]: () => Response.json({ ...team, name: "" }) });
    const { ctx } = makeCtx(api.fetch);
    await expect(vercelAdapter.listAccounts(teamCredential, ctx)).resolves.toEqual([
      { externalId: TEAM_ID, displayName: "my-team", kind: "team" },
    ]);
  });

  it("asks for reconnection when the credential has no installation metadata", async () => {
    const { ctx } = makeCtx(fakeVercel().fetch);
    const bare: OAuthCredential = {
      accessToken: teamCredential.accessToken,
      scopes: teamCredential.scopes,
      tokenType: teamCredential.tokenType,
    };
    await expect(vercelAdapter.listAccounts(bare, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("asks for reconnection when a Hobby credential has no user id (boundary)", async () => {
    const api = fakeVercel();
    const withoutUser: OAuthCredential = { ...hobbyCredential, metadata: { configurationId: tokenHobby.installation_id } };
    await expect(vercelAdapter.listAccounts(withoutUser, makeCtx(api.fetch).ctx)).rejects.toBeInstanceOf(AuthRevokedError);
    expect(api.calls).toHaveLength(0);
  });
});

describe("vercelAdapter.detectMissingPermissions", () => {
  it("reports nothing for the full grant", () => {
    expect(vercelAdapter.detectMissingPermissions({ scopes: [...vercelAdapter.oauth.scopes] })).toEqual([]);
  });

  it("reports the scopes absent from an empty or partial grant", () => {
    expect(vercelAdapter.detectMissingPermissions({ scopes: [] })).toEqual(vercelAdapter.oauth.scopes);
    expect(
      vercelAdapter.detectMissingPermissions({ scopes: ["deployment:read", "team:read"] }),
    ).toEqual(["billing:read"]);
  });

  it("reports nothing for a grant from before the project scope was dropped", () => {
    expect(
      vercelAdapter.detectMissingPermissions({ scopes: ["billing:read", "deployment:read", "project:read", "team:read"] }),
    ).toEqual([]);
  });
});

describe("vercelAdapter.sync", () => {
  it("returns validated month-to-date spend per category, deployment events, and the latest created cursor", async () => {
    const api = fakeVercel();
    const { ctx } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    const metrics = validateAdapterMetrics("vercel", result.metrics);
    expect(metrics.ok).toBe(true);
    // Usage rows 12.345 + 0.004 + 0.004 + 0.004 = 12.357 USD, rounded once to 1236 cents.
    // Credit (-5.10) and Adjustment (-0.25) are netted into the total: 29.507 -> 2951.
    expect(amounts(result.metrics)).toEqual({
      "vercel.spend.usage": 1236,
      "vercel.spend.purchase": 2000,
      "vercel.spend.tax": 250,
      "vercel.spend.total": 2951,
    });
    for (const metric of result.metrics) {
      expect(metric).toMatchObject({
        kind: "verified_spend",
        currency: "USD",
        externalAccountId: TEAM_ID,
        retrievedAt: NOW,
        provenance: { source: "provider_api", endpoint: "https://api.vercel.com/v1/billing/charges" },
        timeframe: {
          type: "period",
          start: new Date("2026-10-01T00:00:00Z"),
          end: new Date("2026-11-01T00:00:00Z"),
        },
      });
    }

    const events = validateAdapterEvents(vercelAdapter.eventTypes, result.events);
    expect(events.ok).toBe(true);
    expect(result.events.map((event) => [event.typeId, event.dedupeKey])).toEqual([
      ["vercel.deployment.succeeded", "dpl_2euZBFqxYdDMDG1jTrHFnNZ2eUVa:READY"],
      ["vercel.deployment.failed", "dpl_3fErC2xYdDMDG1jTrHFnNZ2eUVc:ERROR"],
      ["vercel.deployment.succeeded", "dpl_5gOlD2xYdDMDG1jTrHFnNZ2eUVd:READY"],
    ]);
    // What the boards count by (#155): the production deployments of page 1 and the preview of page 2.
    expect(result.events.map((event) => [event.dedupeKey, event.attributes])).toEqual([
      ["dpl_2euZBFqxYdDMDG1jTrHFnNZ2eUVa:READY", { environment: "production", target: "production" }],
      ["dpl_3fErC2xYdDMDG1jTrHFnNZ2eUVc:ERROR", { environment: "production", target: "production" }],
      ["dpl_5gOlD2xYdDMDG1jTrHFnNZ2eUVd:READY", { environment: "preview" }],
    ]);
    expect(result.events[0]).toMatchObject({
      title: "Production deployment of docs succeeded",
      severity: "success",
      occurredAt: new Date("2026-10-31T11:05:00Z"),
      url: "https://vercel.com/acme/docs/J1hXN00qjUeoYfpEEf7dnDtpSiVq",
    });
    expect(result.events[1]).toEqual({
      typeId: "vercel.deployment.failed",
      occurredAt: new Date(1793441100000),
      severity: "critical",
      title: "Production deployment of web failed",
      body: "Error code: BUILD_FAILED",
      externalAccountId: TEAM_ID,
      dedupeKey: "dpl_3fErC2xYdDMDG1jTrHFnNZ2eUVc:ERROR",
      attributes: { environment: "production", target: "production" },
    });
    const serialized = JSON.stringify(result.events);
    for (const personal of ["dev@example.com", "example-dev", "usr_example", "example commit"]) {
      expect(serialized).not.toContain(personal);
    }
    expect(result.cursor).toBe("1793444400000");
    expect(result.partialErrors).toBeUndefined();
    // A sync with no cursor read from the backfill start and reached it: covered from that day.
    expect(result.eventsCoveredFrom).toBe(EVENTS_FROM);
    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { now: NOW })).toEqual([]);

    const deploymentCalls = api.callsTo("/v7/deployments");
    expect(deploymentCalls.map((call) => Object.fromEntries(call.url.searchParams))).toEqual([
      { since: EVENTS_SINCE, limit: "100", teamId: TEAM_ID },
      { since: EVENTS_SINCE, limit: "100", until: "1793440799999", teamId: TEAM_ID },
    ]);
    const [billingCall] = api.callsTo("/v1/billing/charges");
    expect(Object.fromEntries(billingCall?.url.searchParams ?? [])).toEqual({
      from: "2026-10-01T00:00:00.000Z",
      to: "2026-11-01T00:00:00.000Z",
      teamId: TEAM_ID,
    });
    for (const call of api.calls) {
      expect(new Headers(call.init?.headers).get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(call.url.pathname).not.toMatch(/^\/v\d+\/projects\/|\/env/);
    }
  });

  it("counts Vercel spend once on the dashboard: the total only, not its usage, purchase, and tax parts again", async () => {
    const result = await vercelAdapter.sync(teamSync, makeCtx(fakeVercel().fetch).ctx);
    // The parts sit beside the total in the same account, kind, currency, and month, so showing
    // only the total is the breakdown rule at work, not an absence of parts.
    expect(amounts(result.metrics)).toMatchObject({ "vercel.spend.usage": 1236, "vercel.spend.purchase": 2000, "vercel.spend.tax": 250 });
    // billing-charges.jsonl netted once: usage 12.345 + 3 x 0.004, purchase 20, tax 2.5, credit -5.1,
    // and adjustment -0.25 come to 29.507 USD, 2951 cents. Adding the parts again would show 6437.
    const TOTAL_MINOR = 2951;
    const once = [{ currency: "USD", verifiedMinor: TOTAL_MINOR, estimatedMinor: null }];
    expect(dashboardSpendAfterSync(vercelAdapter, result.metrics, NOW)).toEqual({ provider: once, totals: once });
  });

  it("produces identical metric keys and event dedupe keys for duplicate events across two syncs", async () => {
    const api = fakeVercel();
    const { ctx } = makeCtx(api.fetch);

    const first = await vercelAdapter.sync(teamSync, ctx);
    const second = await vercelAdapter.sync({ ...teamSync, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) }, ctx);

    expect(second.events.map((event) => event.dedupeKey)).toEqual(first.events.map((event) => event.dedupeKey));
    expect(second.metrics.map((metric) => metric.metricKey)).toEqual(first.metrics.map((metric) => metric.metricKey));
    expect(second.cursor).toBe(first.cursor);
    // The second sync reads from the cursor minus the one hour overlap, not the backfill start, and
    // reports no coverage: the first sync already did.
    const secondSyncFirstPage = api.callsTo("/v7/deployments")[2];
    expect(secondSyncFirstPage?.url.searchParams.get("since")).toBe(String(1793444400000 - HOUR_MS));
    expect(second.eventsCoveredFrom).toBeUndefined();
  });

  it("returns zero spend, no events, and no cursor for empty lists on the first sync", async () => {
    const api = fakeVercel({
      "/v7/deployments": emptyDeployments,
      "/v1/billing/charges": () => new Response(""),
    });
    const { ctx } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    expect(amounts(result.metrics)).toEqual({
      "vercel.spend.usage": 0,
      "vercel.spend.purchase": 0,
      "vercel.spend.tax": 0,
      "vercel.spend.total": 0,
    });
    expect(result.events).toEqual([]);
    expect(result.cursor).toBeUndefined();
    expect(api.callsTo("/v7/deployments")).toHaveLength(1);
  });

  it("keeps the previous cursor when an empty list follows a sync", async () => {
    const api = fakeVercel({ "/v7/deployments": emptyDeployments });
    const { ctx } = makeCtx(api.fetch);
    const result = await vercelAdapter.sync({ ...teamSync, cursor: "1793444400000" }, ctx);
    expect(result.cursor).toBe("1793444400000");
  });

  it(`stops at the pagination cap of ${MAX_DEPLOYMENT_PAGES} pages and keeps where it stopped in the cursor`, async () => {
    let page = 0;
    const api = fakeVercel({
      "/v7/deployments": () => {
        page += 1;
        const created = 1793444400000 - page * 1000;
        return Response.json({
          deployments: [{ uid: `dpl_page${page}`, name: "docs", readyState: "READY", created, ready: created }],
          pagination: { next: created - 1 },
        });
      },
    });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    expect(api.callsTo("/v7/deployments")).toHaveLength(MAX_DEPLOYMENT_PAGES);
    expect(result.events).toHaveLength(MAX_DEPLOYMENT_PAGES);
    expect(JSON.parse(result.cursor ?? "")).toEqual({
      v: 2,
      latest: 1793444400000 - 1000,
      backfill: { from: EVENTS_FROM, until: 1793444400000 - MAX_DEPLOYMENT_PAGES * 1000 - 1 },
    });
    expect(result.eventsCoveredFrom).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith("vercel.deployments.page_cap_reached", { pages: MAX_DEPLOYMENT_PAGES });
  });

  it("returns events with a billing permission_missing partial error and no metrics on billing 403 (Hobby plan or role)", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": () => Response.json({ error: { code: "forbidden" } }, { status: 403 }),
    });
    const { ctx } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    expect(result.metrics).toEqual([]);
    expect(result.events).toHaveLength(3);
    expect(result.cursor).toBe("1793444400000");
    expect(result.partialErrors).toHaveLength(1);
    const [partial] = result.partialErrors ?? [];
    expect(partial).toBeInstanceOf(PermissionMissingError);
    expect(partial?.missingScopes).toEqual(["billing:read"]);
    expect(partial?.status).toBe(403);
    expect(partial?.message).toMatch(/Pro or Enterprise/);
    expect(partial?.message).not.toContain(ACCESS_TOKEN);
  });

  it.each([
    { name: "no body", body: null, errorCode: undefined },
    { name: "an error code", body: JSON.stringify({ error: { code: "not_found", message: "No billing for team acme" } }), errorCode: "not_found" },
    { name: "a code that is not an identifier", body: JSON.stringify({ error: { code: "team acme <none>" } }), errorCode: undefined },
  ])("reads a 404 on the month request as a month to date of 0 and logs it with only its error code ($name)", async ({ body, errorCode }) => {
    const api = fakeVercel({ "/v1/billing/charges": () => new Response(body, { status: 404 }) });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    expect(amounts(result.metrics)).toEqual({
      "vercel.spend.usage": 0,
      "vercel.spend.purchase": 0,
      "vercel.spend.tax": 0,
      "vercel.spend.total": 0,
    });
    expect(result.events).toHaveLength(3);
    expect(result.partialErrors).toBeUndefined();
    expect(checkSyncResult(vercelAdapter, TEAM_ID, result)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.month_not_found", {
      status: 404,
      errorCode,
      from: "2026-10-01T00:00:00.000Z",
      to: "2026-11-01T00:00:00.000Z",
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/acme/);
  });

  it("still fails the whole sync on any other invalid month response (400, boundary)", async () => {
    const api = fakeVercel({ "/v1/billing/charges": () => new Response(null, { status: 400 }) });

    await expect(vercelAdapter.sync(teamSync, makeCtx(api.fetch).ctx)).rejects.toBeInstanceOf(InvalidResponseError);
  });

  it("skips billing for a Hobby account and reports it as a partial error, without teamId on requests", async () => {
    const api = fakeVercel();
    const { ctx } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync({ credential: hobbyCredential, externalAccountId: USER_ID }, ctx);

    expect(api.callsTo("/v1/billing/charges")).toHaveLength(0);
    expect(api.calls.every((call) => !call.url.searchParams.has("teamId"))).toBe(true);
    expect(result.metrics).toEqual([]);
    expect(result.events.every((event) => event.externalAccountId === USER_ID)).toBe(true);
    expect(result.partialErrors?.[0]?.missingScopes).toEqual(["billing:read"]);
  });

  it("fails the whole sync on a deployments 403 (disabled installation)", async () => {
    const api = fakeVercel({
      "/v7/deployments": () =>
        Response.json({ error: { code: "integration_configuration_disabled" } }, { status: 403 }),
    });
    const { ctx } = makeCtx(api.fetch);
    await expect(vercelAdapter.sync(teamSync, ctx)).rejects.toBeInstanceOf(PermissionMissingError);
  });

  it.each([
    { name: "another team than the grant's", credential: teamCredential, externalAccountId: "team_otherteam000000000000" },
    { name: "a team on a personal account's grant", credential: hobbyCredential, externalAccountId: TEAM_ID },
    { name: "the user behind a team's grant", credential: teamCredential, externalAccountId: USER_ID },
  ])("refuses $name as not covered, before any request (#761, boundary: another account)", async ({ credential, externalAccountId }) => {
    const api = fakeVercel();
    const { ctx } = makeCtx(api.fetch);

    const error = await vercelAdapter.sync({ credential, externalAccountId }, ctx).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AccountNotCoveredError);
    expect(error).toMatchObject({ code: "account_not_covered" });
    expect(api.calls).toHaveLength(0);
  });

  it.each([
    { name: "deployments", path: "/v7/deployments" },
    { name: "billing", path: "/v1/billing/charges" },
  ])("maps a $name 401 to an auth revoked error", async ({ path }) => {
    const api = fakeVercel({ [path]: () => new Response(null, { status: 401 }) });
    const { ctx } = makeCtx(api.fetch);
    await expect(vercelAdapter.sync(teamSync, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it.each([
    { name: "deployments", path: "/v7/deployments" },
    { name: "billing", path: "/v1/billing/charges" },
  ])("maps a $name 429 with Retry-After to rate_limited with the delay", async ({ path }) => {
    const api = fakeVercel({
      [path]: () =>
        Response.json(
          { error: { code: "rate_limited", limit: { remaining: 0, resetMs: 1793448030000 } } },
          { status: 429, headers: { "Retry-After": "30" } },
        ),
    });
    const { ctx } = makeCtx(api.fetch);
    const error = await vercelAdapter.sync(teamSync, ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error).toMatchObject({ code: "rate_limited", retryAfterMs: 30_000 });
  });

  it.each([
    {
      name: "deployment without uid",
      path: "/v7/deployments",
      route: () => Response.json({ deployments: [{ name: "docs", readyState: "READY", created: 1 }], pagination: { next: null } }),
    },
    { name: "billing line that is not JSON", path: "/v1/billing/charges", route: () => new Response('{"BilledCost":1\nnot json') },
    {
      name: "billing row with an unknown charge category",
      path: "/v1/billing/charges",
      route: () => jsonl([{ BilledCost: 1, BillingCurrency: "USD", ChargeCategory: "Refund" }]),
    },
    {
      name: "billing row with a non-decimal amount",
      path: "/v1/billing/charges",
      route: () => jsonl([{ BilledCost: "12,50", BillingCurrency: "USD", ChargeCategory: "Usage" }]),
    },
  ])("maps a response schema mismatch ($name) to invalid_response", async ({ path, route }) => {
    const api = fakeVercel({ [path]: route });
    const { ctx } = makeCtx(api.fetch);
    await expect(vercelAdapter.sync(teamSync, ctx)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("skips non-USD billing rows instead of summing them as dollars", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": () =>
        jsonl([
          charge("2026-10-30", "Usage", 10, { currency: "EUR" }),
          charge("2026-10-30", "Usage", 1.5),
        ]),
    });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    expect(amounts(result.metrics)["vercel.spend.usage"]).toBe(150);
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.non_usd_rows_skipped", { count: 1 });
  });

  it("omits the total when credits exceed charges (negative net) and keeps the category metrics", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": () =>
        jsonl([
          charge("2026-10-30", "Usage", 1),
          charge("2026-10-30", "Credit", -5),
        ]),
    });
    const { ctx } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    expect(amounts(result.metrics)).toEqual({
      "vercel.spend.usage": 100,
      "vercel.spend.purchase": 0,
      "vercel.spend.tax": 0,
    });
    expect(validateAdapterMetrics("vercel", result.metrics).ok).toBe(true);
  });

  it("rounds money once, half to even, on the exact sum (0.005 + 0.005 + 0.0049 -> 1 cent, not 0 per row)", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": () =>
        jsonl([
          charge("2026-10-30", "Usage", 0.005),
          charge("2026-10-30", "Usage", 0.005),
          charge("2026-10-30", "Usage", "0.0049"),
        ]),
    });
    const { ctx } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    // Exact sum 0.0149 -> 1 cent; rounding each row half to even first would give 0 + 0 + 0.
    expect(amounts(result.metrics)["vercel.spend.usage"]).toBe(1);
  });

  it("ignores a malformed cursor and reads again from the backfill start", async () => {
    const api = fakeVercel();
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync({ ...teamSync, cursor: "not-a-timestamp" }, ctx);

    expect(api.callsTo("/v7/deployments")[0]?.url.searchParams.get("since")).toBe(EVENTS_SINCE);
    expect(result.eventsCoveredFrom).toBe(EVENTS_FROM);
    expect(logger.warn).toHaveBeenCalledWith("vercel.deployments.cursor_ignored", expect.any(Object));
  });

  it("rejects an external account the credential does not cover", async () => {
    const { ctx } = makeCtx(fakeVercel().fetch);
    await expect(vercelAdapter.sync({ ...teamSync, externalAccountId: "team_other" }, ctx)).rejects.toThrow(
      /does not cover/,
    );
  });
});

describe("vercelAdapter.sync: deployments from the backfill start (#724)", () => {
  /**
   * GET /v7/deployments over deployments created at `times`, newest first, paged the way the
   * fixtures show Vercel paging: `since` and `until` both inclusive, and `next` one millisecond
   * before the oldest deployment on the page while older ones match.
   */
  function history(times: () => readonly number[]): Route {
    return (url) => {
      const since = Number(url.searchParams.get("since"));
      const until = Number(url.searchParams.get("until") ?? Number.POSITIVE_INFINITY);
      const limit = Number(url.searchParams.get("limit"));
      const matching = times()
        .filter((at) => at >= since && at <= until)
        .sort((a, b) => b - a);
      const page = matching.slice(0, limit);
      const oldest = page.at(-1);
      return Response.json({
        deployments: page.map((at) => ({ uid: `dpl_${at}`, name: "docs", readyState: "READY", created: at, ready: at })),
        pagination: { next: matching.length > limit && oldest !== undefined ? oldest - 1 : null },
      });
    };
  }

  /** `count` deployments an hour apart, the newest an hour before `newest`. */
  function hourly(count: number, newest: number): number[] {
    return Array.from({ length: count }, (_, index) => newest - (index + 1) * HOUR_MS);
  }

  /** An account's first sync (no cursor), with its `backfillFrom` as the job passes it, or a later one. */
  function syncAt(at: Date, fetch: FetchLike, cursor: string | undefined) {
    const { ctx } = makeCtx(fetch);
    return vercelAdapter.sync({ ...teamSync, ...(cursor === undefined ? { backfillFrom: EVENTS_FROM } : { cursor }) }, { ...ctx, now: () => at });
  }

  it("reads every deployment from 00:00 UTC on backfillFrom on an account's first sync and is covered from that day", async () => {
    // One on the backfill start's first millisecond, one a millisecond before it, which is not asked for.
    const times = [utcDayStartMs(EVENTS_FROM), utcDayStartMs(EVENTS_FROM) - 1, NOW.getTime() - HOUR_MS];
    const api = fakeVercel({ "/v7/deployments": history(() => times) });

    const result = await syncAt(NOW, api.fetch, undefined);

    expect(api.callsTo("/v7/deployments").map((call) => call.url.searchParams.get("since"))).toEqual([EVENTS_SINCE]);
    expect(result.events.map((event) => event.occurredAt.getTime())).toEqual([NOW.getTime() - HOUR_MS, utcDayStartMs(EVENTS_FROM)]);
    expect(result.eventsCoveredFrom).toBe(EVENTS_FROM);
    expect(result.cursor).toBe(String(NOW.getTime() - HOUR_MS));
    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: EVENTS_FROM, now: NOW })).toEqual([]);
  });

  it("keeps a capped first sync uncovered, then is covered once a later sync reads back to the start", async () => {
    // 1,450 deployments an hour apart: 1,000 fit the first sync's ten pages of 100.
    const times = hourly(1_450, NOW.getTime());
    const api = fakeVercel({ "/v7/deployments": history(() => times) });

    const first = await syncAt(NOW, api.fetch, undefined);
    expect(first.events).toHaveLength(1_000);
    expect(first.eventsCoveredFrom).toBeUndefined();
    const oldestRead = NOW.getTime() - 1_000 * HOUR_MS;
    expect(JSON.parse(first.cursor ?? "")).toEqual({ v: 2, latest: NOW.getTime() - HOUR_MS, backfill: { from: EVENTS_FROM, until: oldestRead - 1 } });

    // An hour later one new deployment: the sync reads it first, then the backfill in the pages left.
    const later = new Date(NOW.getTime() + HOUR_MS);
    times.push(later.getTime() - 60_000);
    const calls = api.callsTo("/v7/deployments").length;
    const second = await syncAt(later, api.fetch, first.cursor);
    expect(api.callsTo("/v7/deployments").slice(calls).map((call) => [call.url.searchParams.get("since"), call.url.searchParams.get("until")])).toEqual([
      [String(NOW.getTime() - 2 * HOUR_MS), null],
      [EVENTS_SINCE, String(oldestRead - 1)],
      ...Array.from({ length: 4 }, (_, page) => [EVENTS_SINCE, String(oldestRead - (page + 1) * 100 * HOUR_MS - 1)]),
    ]);
    expect(second.eventsCoveredFrom).toBe(EVENTS_FROM);
    expect(second.cursor).toBe(String(later.getTime() - 60_000));
    expect(checkSyncResult(vercelAdapter, TEAM_ID, second, { now: later })).toEqual([]);
    // Every deployment from the backfill start is stored once between the two syncs.
    const read = new Set([...first.events, ...second.events].map((event) => event.dedupeKey));
    expect(read.size).toBe(times.filter((at) => at >= utcDayStartMs(EVENTS_FROM)).length);
  });

  it("stays uncovered while a later sync still stops at the cap (boundary: 1,000 + 900 of 2,000)", async () => {
    const times = hourly(1_400, NOW.getTime()).flatMap((at) => [at, at - 1]).slice(0, 2_000);
    const api = fakeVercel({ "/v7/deployments": history(() => times) });

    const first = await syncAt(NOW, api.fetch, undefined);
    const second = await syncAt(new Date(NOW.getTime() + HOUR_MS), api.fetch, first.cursor);
    expect(second.events.length).toBeGreaterThanOrEqual(900);
    expect(second.eventsCoveredFrom).toBeUndefined();
    expect(JSON.parse(second.cursor ?? "")).toMatchObject({ v: 2, backfill: { from: EVENTS_FROM } });
    const third = await syncAt(new Date(NOW.getTime() + 2 * HOUR_MS), api.fetch, second.cursor);
    expect(third.eventsCoveredFrom).toBe(EVENTS_FROM);
    expect(new Set([...first.events, ...second.events, ...third.events].map((event) => event.dedupeKey)).size).toBe(2_000);
  });

  it("goes on from where newer deployments stopped when they fill every page (boundary: the read from the cursor capped)", async () => {
    const times = hourly(1_100, NOW.getTime());
    const api = fakeVercel({ "/v7/deployments": history(() => times) });
    const first = await syncAt(NOW, api.fetch, undefined);

    // 1,050 deployments in the hours the second sync reads from its cursor: more than every page holds.
    const burstFrom = NOW.getTime() - 2 * HOUR_MS;
    times.push(...Array.from({ length: 1_050 }, (_, index) => burstFrom + 1 + index * 10_000));
    const second = await syncAt(new Date(NOW.getTime() + HOUR_MS), api.fetch, first.cursor);
    expect(second.eventsCoveredFrom).toBeUndefined();
    // The backfill goes on from that read's 1,000th deployment, not from where the first sync stopped.
    const fromCursor = times.filter((at) => at >= burstFrom).sort((a, b) => b - a);
    expect(JSON.parse(second.cursor ?? "")).toEqual({
      v: 2,
      latest: fromCursor[0],
      backfill: { from: EVENTS_FROM, until: (fromCursor[999] ?? 0) - 1 },
    });

    const read = new Set([...first.events, ...second.events].map((event) => event.dedupeKey));
    let { cursor } = second;
    let coveredFrom: string | undefined;
    for (let hour = 2; coveredFrom === undefined && hour < 6; hour += 1) {
      const next = await syncAt(new Date(NOW.getTime() + hour * HOUR_MS), api.fetch, cursor);
      for (const event of next.events) read.add(event.dedupeKey);
      cursor = next.cursor;
      coveredFrom = next.eventsCoveredFrom;
    }
    expect(coveredFrom).toBe(EVENTS_FROM);
    expect(read.size).toBe(times.length);
  });
});

describe("vercelAdapter.sync on an account's first sync (backfill)", () => {
  const BACKFILL_FROM = backfillFrom(NOW);
  const MONTH_FROM = "2026-10-01T00:00:00.000Z";
  const firstSync = { ...teamSync, backfillFrom: BACKFILL_FROM };

  function pastDays(metrics: readonly AdapterMetric[]): Record<string, number | undefined> {
    return Object.fromEntries(
      metrics.flatMap((metric) => (metric.forDate === undefined ? [] : [[metric.forDate, "amountMinor" in metric ? metric.amountMinor : undefined]])),
    );
  }

  it("reads the days before the month in one more request and states a daily total for each of the 62 days before today", async () => {
    const earlier = [
      ...datesUntil(BACKFILL_FROM, "2026-10-01")
        .filter((date) => date !== "2026-09-15")
        .map((date) => charge(date, "Usage", 1)),
      charge("2026-09-30", "Purchase", 20),
      charge("2026-09-30", "Tax", 2.5),
      charge("2026-09-30", "Credit", -5.1),
    ];
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(billingJsonl), () => jsonl(earlier)),
    });
    const { ctx } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(firstSync, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(api.callsTo("/v1/billing/charges").map((call) => Object.fromEntries(call.url.searchParams))).toEqual([
      { from: MONTH_FROM, to: "2026-11-01T00:00:00.000Z", teamId: TEAM_ID },
      { from: "2026-08-30T00:00:00.000Z", to: MONTH_FROM, teamId: TEAM_ID },
    ]);
    // The month to date readings are the ones a later sync stores.
    expect(liveReadings(result.metrics)).toEqual({
      "vercel.spend.usage": 1236,
      "vercel.spend.purchase": 2000,
      "vercel.spend.tax": 250,
      "vercel.spend.total": 2951,
    });
    const expected = Object.fromEntries(
      datesUntil(BACKFILL_FROM, "2026-10-31").map((date) => {
        if (date === "2026-09-15" || date >= "2026-10-01") return [date, date === "2026-10-30" ? 2951 : 0];
        // 2026-09-30: usage 1.00, purchase 20.00, tax 2.50, and a 5.10 credit.
        return [date, date === "2026-09-30" ? 1840 : 100];
      }),
    );
    expect(Object.keys(expected)).toHaveLength(62);
    expect(pastDays(result.metrics)).toEqual(expected);
    for (const metric of result.metrics.filter((candidate) => candidate.forDate !== undefined)) {
      const start = new Date(`${metric.forDate ?? ""}T00:00:00.000Z`);
      expect(metric).toMatchObject({
        metricKey: "vercel.spend.total",
        label: "Vercel billed spend for one day",
        kind: "verified_spend",
        currency: "USD",
        retrievedAt: NOW,
        timeframe: { type: "period", start, end: new Date(start.getTime() + 24 * HOUR_MS) },
      });
    }
  });

  it("compares spend on the week and month views on the day the team connects", async () => {
    // A dollar a day from the first day read, and two dollars so far today, 2026-10-31.
    const earlier = datesUntil(BACKFILL_FROM, "2026-10-01").map((date) => charge(date, "Usage", 1));
    const month = [...datesUntil("2026-10-01", "2026-10-31").map((date) => charge(date, "Usage", 1)), charge("2026-10-31", "Usage", 2)];
    const api = fakeVercel({ "/v1/billing/charges": billing(MONTH_FROM, () => jsonl(month), () => jsonl(earlier)) });
    const result = await vercelAdapter.sync(firstSync, makeCtx(api.fetch).ctx);

    const connection: ConnectionInput = {
      id: "c-vercel",
      provider: "vercel",
      display_name: "Vercel",
      status: "active",
      last_synced_at: NOW.toISOString(),
      last_sync_requested_at: null,
      poll_interval_seconds: vercelAdapter.pollIntervalSeconds,
      granted_scopes: [...vercelAdapter.oauth.scopes],
    };
    const snapshots = result.metrics.map((metric) => toSnapshotRow(metric, { id: connection.id, workspace_id: "w1" }, { id: TEAM_ID }));
    const spend = (kind: HeadlineWindowKind) =>
      buildHeadline({
        snapshots,
        connections: [connection],
        events: {
          current: [],
          previous: [],
          firstReadings: new Map([[connection.id, "2026-10-31"]]),
          eventsFrom: new Map([[connection.id, "2026-10-31"]]),
        },
        eventTypes: headlineEventTypes(declaredEventTypes, declaredSignupDailyTotals),
        projectedSpend: declaredProjectedSpend,
        revenueProviders: revenueProviderIds,
        spendProviders: spendProviderIds,
        windows: headlineWindows(kind, NOW),
      }).spend;

    // Saturday: Monday 2026-10-26 to today against 2026-10-19 to 2026-10-24.
    const week = spend("week");
    expect(week.comparisonGap).toBeNull();
    expect(week.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 700,
      comparison: { status: "change", direction: "up", previous: 600 },
    });
    // October so far against the whole of September.
    const monthView = spend("month");
    expect(monthView.comparisonGap).toBeNull();
    expect(monthView.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 3_200,
      comparison: { status: "change", direction: "up", previous: 3_000 },
    });
  });

  it.each([
    // Los Angeles is still on 2026-10-31: its billing day runs until 07:00 UTC, and no billing day
    // of November has started.
    {
      name: "before November's first billing day starts",
      at: "2026-11-01T03:00:00.000Z",
      today: [],
      monthToDate: 0,
      lastOfOctober: undefined,
      pastDayCount: 61,
      unfinished: [["vercel.billing.past_day_unfinished", { date: "2026-10-31" }]],
    },
    // November's first billing day started at 07:00 UTC and lasts 25 hours (daylight saving ends).
    {
      name: "after November's first billing day starts",
      at: "2026-11-01T12:00:00.000Z",
      today: [charge("2026-11-01", "Usage", 2, { period: ["2026-11-01T07:00:00.000Z", "2026-11-02T08:00:00.000Z"] })],
      monthToDate: 200,
      lastOfOctober: 400,
      pastDayCount: 62,
      unfinished: [],
    },
  ])(
    "counts the billing day that runs into a month's first day once: in the month before, as a past day once it has ended ($name, boundary)",
    async ({ at, today, monthToDate, lastOfOctober, pastDayCount, unfinished }) => {
      const now = new Date(at);
      const from = backfillFrom(now);
      // The month request may return the row of 2026-10-31, which runs until 07:00 UTC on the 1st.
      const lastOfOctoberRow = charge("2026-10-31", "Usage", 4);
      const api = fakeVercel({
        "/v1/billing/charges": billing(
          "2026-11-01T00:00:00.000Z",
          () => jsonl([lastOfOctoberRow, ...today]),
          () => jsonl([charge("2026-10-30", "Usage", 1), lastOfOctoberRow]),
        ),
      });
      const { ctx, logger } = ctxAt(now, api.fetch);

      const result = await vercelAdapter.sync({ ...teamSync, backfillFrom: from }, ctx);

      expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: from })).toEqual([]);
      expect(liveReadings(result.metrics)).toEqual({
        "vercel.spend.usage": monthToDate,
        "vercel.spend.purchase": 0,
        "vercel.spend.tax": 0,
        "vercel.spend.total": monthToDate,
      });
      // A first sync reads October once, in the request for the days before the month, and states
      // October's last day only once its billing day has ended: before then it is still running,
      // and a past day is never read again.
      expect(api.callsTo("/v1/billing/charges")).toHaveLength(2);
      const past = pastDays(result.metrics);
      expect(Object.keys(past)).toHaveLength(pastDayCount);
      expect(past["2026-10-30"]).toBe(100);
      expect(past["2026-10-31"]).toBe(lastOfOctober);
      expect(logger.warn.mock.calls.filter(([event]) => event === "vercel.billing.past_day_unfinished")).toEqual(unfinished);
    },
  );

  it.each([
    // Daylight saving ends: 2026-11-01 runs from 07:00 UTC to 08:00 UTC the next day.
    {
      name: "25 hours",
      at: "2026-11-03T12:00:00.000Z",
      monthFrom: "2026-11-01T00:00:00.000Z",
      month: [charge("2026-11-01", "Usage", 2), charge("2026-11-02", "Usage", 3)],
      earlier: [],
      expected: { "2026-11-01": 200, "2026-11-02": 300 },
    },
    // Daylight saving starts: 2026-03-08 runs from 08:00 UTC to 07:00 UTC the next day.
    {
      name: "23 hours",
      at: "2026-04-01T12:00:00.000Z",
      monthFrom: "2026-04-01T00:00:00.000Z",
      month: [],
      earlier: [charge("2026-03-08", "Usage", 5), charge("2026-03-09", "Usage", 6)],
      expected: { "2026-03-08": 500, "2026-03-09": 600 },
    },
  ])("states a billing day of $name under its Los Angeles date (boundary)", async ({ at, monthFrom, month, earlier, expected }) => {
    const now = new Date(at);
    const from = backfillFrom(now);
    const api = fakeVercel({ "/v1/billing/charges": billing(monthFrom, () => jsonl(month), () => jsonl(earlier)) });
    const { ctx, logger } = ctxAt(now, api.fetch);

    const result = await vercelAdapter.sync({ ...teamSync, backfillFrom: from }, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: from })).toEqual([]);
    expect(pastDays(result.metrics)).toMatchObject(expected);
    expect(Object.keys(pastDays(result.metrics))).toHaveLength(62);
    expect(logger.warn).not.toHaveBeenCalledWith("vercel.billing.non_daily_rows", expect.anything());
  });

  it("leaves out a day with a negative charge category, a negative net, or a row that is not one billing day, and keeps the sync going", async () => {
    const earlier = [
      charge("2026-09-10", "Usage", -1),
      charge("2026-09-11", "Usage", 1),
      charge("2026-09-11", "Credit", -2),
      // One UTC day, not a Los Angeles one: it touches the billing days of 2026-09-19 and 2026-09-20.
      charge("2026-09-20", "Usage", 1, { period: ["2026-09-20T00:00:00.000Z", "2026-09-21T00:00:00.000Z"] }),
      charge("2026-09-25", "Usage", 3),
    ];
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(billingJsonl), () => jsonl(earlier)),
    });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(firstSync, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(liveReadings(result.metrics)["vercel.spend.total"]).toBe(2951);
    const past = pastDays(result.metrics);
    const leftOut = ["2026-09-10", "2026-09-11", "2026-09-19", "2026-09-20"];
    expect(Object.keys(past).sort()).toEqual(datesUntil(BACKFILL_FROM, "2026-10-31").filter((date) => !leftOut.includes(date)));
    expect(past).toMatchObject({ "2026-09-09": 0, "2026-09-21": 0, "2026-09-25": 300 });
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.negative_daily_category", { dates: ["2026-09-10"] });
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.negative_daily_total", { dates: ["2026-09-11"] });
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.non_daily_rows", { rows: 1, dates: ["2026-09-19", "2026-09-20"] });
  });

  it("makes only the month request and states no past day on a later sync (no backfillFrom)", async () => {
    const api = fakeVercel();
    const result = await vercelAdapter.sync(teamSync, makeCtx(api.fetch).ctx);

    expect(api.callsTo("/v1/billing/charges")).toHaveLength(1);
    expect(result.metrics.every((metric) => metric.forDate === undefined)).toBe(true);
    expect(checkSyncResult(vercelAdapter, TEAM_ID, result)).toEqual([]);
  });

  it("states no past day and reads only the month when credits exceed charges this month (negative net)", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": () => jsonl([charge("2026-10-30", "Usage", 1), charge("2026-10-30", "Credit", -5)]),
    });
    const result = await vercelAdapter.sync(firstSync, makeCtx(api.fetch).ctx);

    expect(api.callsTo("/v1/billing/charges")).toHaveLength(1);
    expect(amounts(result.metrics)).toEqual({ "vercel.spend.usage": 100, "vercel.spend.purchase": 0, "vercel.spend.tax": 0 });
    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
  });

  it.each([
    { name: "a Hobby account (no billing request)", sync: { credential: hobbyCredential, externalAccountId: USER_ID }, billingCalls: 0 },
    { name: "a billing 403 (plan or role)", sync: teamSync, billingCalls: 1, route: () => new Response(null, { status: 403 }) },
  ])("behaves as a later sync for $name: no spend, a partial error, and deployments", async ({ sync, billingCalls, route }) => {
    const api = fakeVercel(route === undefined ? {} : { "/v1/billing/charges": route });
    const result = await vercelAdapter.sync({ ...sync, backfillFrom: BACKFILL_FROM }, makeCtx(api.fetch).ctx);

    expect(api.callsTo("/v1/billing/charges")).toHaveLength(billingCalls);
    expect(result.metrics).toEqual([]);
    expect(result.events).toHaveLength(3);
    expect(result.partialErrors?.[0]?.missingScopes).toEqual(["billing:read"]);
  });

  it("keeps the month and this month's past days when the request for earlier days is refused (403)", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(billingJsonl), () => new Response(null, { status: 403 })),
    });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(firstSync, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(liveReadings(result.metrics)["vercel.spend.total"]).toBe(2951);
    expect(Object.keys(pastDays(result.metrics))).toEqual(datesUntil("2026-10-01", "2026-10-31"));
    expect(result.partialErrors).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.backfill_refused", { status: 403 });
  });

  it("keeps the month and this month's past days when the request for earlier days is invalid (400, boundary)", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(billingJsonl), () => new Response(null, { status: 400 })),
    });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(firstSync, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(liveReadings(result.metrics)["vercel.spend.total"]).toBe(2951);
    expect(Object.keys(pastDays(result.metrics))).toEqual(datesUntil("2026-10-01", "2026-10-31"));
    expect(result.events).toHaveLength(3);
    expect(result.partialErrors).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith("vercel.billing.backfill_invalid_response", {
      status: 400,
      from: `${BACKFILL_FROM}T00:00:00.000Z`,
      to: MONTH_FROM,
    });
  });

  it("reads a 404 for the earlier days as days of 0 when the month request answered 200 (boundary)", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(billingJsonl), () => new Response(null, { status: 404 })),
    });
    const result = await vercelAdapter.sync(firstSync, makeCtx(api.fetch).ctx);

    const past = pastDays(result.metrics);
    expect(Object.keys(past)).toHaveLength(62);
    expect(past).toMatchObject({ [BACKFILL_FROM]: 0, "2026-09-30": 0, "2026-10-30": 2951 });
    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
  });

  it("states this month's past days as 0 and the earlier days as read when the month answers 404 and the earlier range 200", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(null, { status: 404 }), () => jsonl([charge("2026-09-15", "Usage", 3)])),
    });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(firstSync, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(liveReadings(result.metrics)).toEqual({
      "vercel.spend.usage": 0,
      "vercel.spend.purchase": 0,
      "vercel.spend.tax": 0,
      "vercel.spend.total": 0,
    });
    expect(pastDays(result.metrics)).toEqual(
      Object.fromEntries(datesUntil(BACKFILL_FROM, "2026-10-31").map((date) => [date, date === "2026-09-15" ? 300 : 0])),
    );
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.month_not_found", expect.objectContaining({ status: 404 }));
    expect(logger.warn).not.toHaveBeenCalledWith("vercel.billing.backfill_not_found", expect.anything());
  });

  it.each([
    { name: "404", status: 404, event: "vercel.billing.backfill_not_found", fields: { status: 404, errorCode: undefined, from: `${BACKFILL_FROM}T00:00:00.000Z`, to: MONTH_FROM } },
    { name: "403", status: 403, event: "vercel.billing.backfill_refused", fields: { status: 403 } },
  ])("states no past day, keeping the month to date of 0, when the month answers 404 and the earlier range $name", async ({ status, event, fields }) => {
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(null, { status: 404 }), () => new Response(null, { status })),
    });
    const { ctx, logger } = makeCtx(api.fetch);

    const result = await vercelAdapter.sync(firstSync, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(api.callsTo("/v1/billing/charges")).toHaveLength(2);
    expect(amounts(result.metrics)).toEqual({
      "vercel.spend.usage": 0,
      "vercel.spend.purchase": 0,
      "vercel.spend.tax": 0,
      "vercel.spend.total": 0,
    });
    expect(result.metrics.every((metric) => metric.forDate === undefined)).toBe(true);
    expect(result.events).toHaveLength(3);
    expect(result.partialErrors).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(event, fields);
  });

  it("states no past day when every past day is in this month and the month answers 404", async () => {
    const api = fakeVercel({
      "/v1/billing/charges": billing(MONTH_FROM, () => new Response(null, { status: 404 }), () => new Response(billingJsonl)),
    });
    const { ctx, logger } = makeCtx(api.fetch);
    const backfillFrom = "2026-10-10";

    const result = await vercelAdapter.sync({ ...teamSync, backfillFrom }, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { backfillFrom })).toEqual([]);
    expect(api.callsTo("/v1/billing/charges")).toHaveLength(1);
    expect(liveReadings(result.metrics)).toEqual({
      "vercel.spend.usage": 0,
      "vercel.spend.purchase": 0,
      "vercel.spend.tax": 0,
      "vercel.spend.total": 0,
    });
    expect(result.metrics.every((metric) => metric.forDate === undefined)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith("vercel.billing.month_not_found", expect.objectContaining({ status: 404 }));
    expect(logger.warn).not.toHaveBeenCalledWith("vercel.billing.backfill_not_found", expect.anything());
  });

  it.each(billingFailures)(
    "fails the first sync, so it is retried with its backfill, when the request for earlier days fails: $name",
    async ({ failure, error }) => {
      const api = fakeVercel({ "/v1/billing/charges": () => new Response(billingJsonl) });
      const fetch = failing(api.fetch, (url) => url.pathname === "/v1/billing/charges" && url.searchParams.get("from") !== MONTH_FROM, failure);
      const { ctx } = makeCtx(fetch);
      await expect(vercelAdapter.sync(firstSync, { ...ctx, timeoutMs: 20 })).rejects.toBeInstanceOf(error);
    },
  );
});

describe("vercelAdapter.sync: a month's last billing day, which ends on the next month's 1st (#731)", () => {
  const WORKSPACE = "ws-vercel";
  const NOVEMBER_FROM = "2026-11-01T00:00:00.000Z";
  const OCTOBER = { from: "2026-10-01T00:00:00.000Z", to: NOVEMBER_FROM };

  /**
   * Billing that answers each request with the rows that have started by `at` and whose charge
   * period overlaps the requested range, the wider of the two ways Vercel may select rows
   * (docs/providers/vercel.md, Unverified): each read also returns the billing day that runs into
   * its first day.
   */
  function overlapping(rows: () => readonly ChargeRow[], at: Date): Route {
    return (url) => {
      const from = url.searchParams.get("from") ?? "";
      const to = url.searchParams.get("to") ?? "";
      const started = rows().filter((row) => row.ChargePeriodStart <= at.toISOString());
      return jsonl(started.filter((row) => row.ChargePeriodStart < to && row.ChargePeriodEnd > from));
    };
  }

  function statedFor(metrics: readonly AdapterMetric[], date: string) {
    return amounts(metrics.filter((metric) => metric.forDate === date));
  }

  const connection: ConnectionInput = {
    id: "c-vercel",
    provider: "vercel",
    display_name: "Vercel",
    status: "active",
    last_synced_at: "2026-12-01T08:00:00.000Z",
    last_sync_requested_at: null,
    poll_interval_seconds: vercelAdapter.pollIntervalSeconds,
    granted_scopes: [...vercelAdapter.oauth.scopes],
  };

  /** Syncs the team at `at` and stores the result, validated as the sync runner validates a first or a later sync. */
  async function syncAndStore(store: MemoryJobStore, rows: () => readonly ChargeRow[], at: string, firstSync: boolean): Promise<void> {
    const syncedAt = new Date(at);
    const from = firstSync ? backfillFrom(syncedAt) : undefined;
    const api = fakeVercel({ "/v1/billing/charges": overlapping(rows, syncedAt) });
    const result = await vercelAdapter.sync(from === undefined ? teamSync : { ...teamSync, backfillFrom: from }, ctxAt(syncedAt, api.fetch).ctx);
    const validated = validateAdapterMetrics("vercel", result.metrics, { backfillFrom: from });
    if (!validated.ok) throw new Error(JSON.stringify(validated.issues));
    const account = {
      id: "acct-row-vercel",
      external_id: TEAM_ID,
      display_name: "Acme",
      sync_cursor: null,
      first_synced_at: firstSync ? null : "2026-09-01T09:00:00.000Z",
      events_covered_from: null,
      last_error_code: null,
    };
    await ingestSyncResult({
      store,
      provider: "vercel",
      connection: { id: connection.id, workspace_id: WORKSPACE },
      account,
      metrics: validated.items,
      events: [],
      cursor: undefined,
      syncedAt,
    });
  }

  /** The headline's spend over the whole of `month`, against the whole month `before` it. */
  function monthSpend(snapshots: readonly SnapshotInput[], month: DateRange, before: DateRange): MoneyFigure {
    return buildHeadline({
      snapshots,
      connections: [connection],
      events: { current: [], previous: [], firstReadings: new Map(), eventsFrom: new Map() },
      eventTypes: headlineEventTypes(declaredEventTypes, declaredSignupDailyTotals),
      projectedSpend: declaredProjectedSpend,
      revenueProviders: revenueProviderIds,
      spendProviders: spendProviderIds,
      windows: { kind: "month", complete: true, current: month, previous: before },
    }).spend;
  }

  function verifiedUsd(figure: MoneyFigure): FigureValue | null | undefined {
    return figure.lines?.find((entry) => entry.currency === "USD")?.verified;
  }

  // Each month's last billing day runs into the next month's 1st, when that month's first starts.
  const rows: readonly ChargeRow[] = [
    charge("2026-09-30", "Usage", 7),
    charge("2026-10-15", "Usage", 1),
    charge("2026-10-31", "Usage", 4),
    charge("2026-10-31", "Purchase", 20),
    charge("2026-10-31", "Tax", 2.5),
    charge("2026-10-31", "Credit", -5.1),
    charge("2026-11-01", "Usage", 2),
    charge("2026-11-15", "Usage", 1),
    charge("2026-11-30", "Usage", 3),
    charge("2026-12-01", "Usage", 2),
  ];
  // Neither September's last day, which runs into October's 1st, nor November's first is October's.
  const october = {
    ...OCTOBER,
    lastDay: "2026-10-31",
    totals: { "vercel.spend.usage": 500, "vercel.spend.purchase": 2_000, "vercel.spend.tax": 250, "vercel.spend.total": 2_240 },
  };
  const november = {
    from: NOVEMBER_FROM,
    to: "2026-12-01T00:00:00.000Z",
    lastDay: "2026-11-30",
    totals: { "vercel.spend.usage": 600, "vercel.spend.purchase": 0, "vercel.spend.tax": 0, "vercel.spend.total": 600 },
  };

  it.each([
    // October's last billing day runs until 07:00 UTC on 2026-11-01, in Pacific daylight time.
    { name: "a millisecond before October's last billing day ends", at: "2026-11-01T06:59:59.999Z", monthToDate: 0, previous: null },
    { name: "as October's last billing day ends", at: "2026-11-01T07:00:00.000Z", monthToDate: 200, previous: october },
    // November's first billing day lasts 25 hours, until 08:00 UTC on 2026-11-02 (daylight saving ends).
    { name: "as November's second billing day starts", at: "2026-11-02T08:00:00.000Z", monthToDate: 200, previous: october },
    // November's third billing day, the last that reads October, runs until 08:00 UTC on 2026-11-04.
    { name: "a millisecond before November's third billing day ends", at: "2026-11-04T07:59:59.999Z", monthToDate: 200, previous: october },
    { name: "as November's third billing day ends", at: "2026-11-04T08:00:00.000Z", monthToDate: 200, previous: null },
    // November's last billing day runs until 08:00 UTC on 2026-12-01, in Pacific standard time.
    { name: "a millisecond before November's last billing day ends", at: "2026-12-01T07:59:59.999Z", monthToDate: 0, previous: null },
    { name: "as November's last billing day ends", at: "2026-12-01T08:00:00.000Z", monthToDate: 200, previous: november },
  ])(
    "reads the previous month once more on a later sync while Los Angeles is on one of the month's first 3 days, and states its final total on its last day ($name, boundary)",
    async ({ at, monthToDate, previous }) => {
      const now = new Date(at);
      const api = fakeVercel({ "/v1/billing/charges": overlapping(() => rows, now) });

      const result = await vercelAdapter.sync(teamSync, ctxAt(now, api.fetch).ctx);

      expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { now })).toEqual([]);
      // The month to date leaves out the previous month's last billing day, which runs into its 1st.
      expect(liveReadings(result.metrics)).toMatchObject({ "vercel.spend.usage": monthToDate, "vercel.spend.total": monthToDate });
      const reads = api.callsTo("/v1/billing/charges").map((call) => [call.url.searchParams.get("from"), call.url.searchParams.get("to")]);
      expect(reads.slice(1)).toEqual(previous === null ? [] : [[previous.from, previous.to]]);
      const stated = result.metrics.filter((metric) => metric.forDate !== undefined);
      expect(amounts(stated)).toEqual(previous?.totals ?? {});
      for (const metric of stated) {
        expect(metric).toMatchObject({
          forDate: previous?.lastDay,
          label: result.metrics.find((live) => live.forDate === undefined && live.metricKey === metric.metricKey)?.label,
          retrievedAt: now,
          timeframe: { type: "period", start: new Date(previous?.from ?? ""), end: new Date(previous?.to ?? "") },
        });
      }
    },
  );

  it.each([
    {
      name: "October, whose last billing day ends at 07:00 UTC in Pacific daylight time",
      month: { start: "2026-10-01", end: "2026-10-31" },
      before: { start: "2026-09-01", end: "2026-09-30" },
      nextDay: "2026-11-01",
      endsAt: "2026-11-01T07:00:00.000Z",
      lastRead: 3_300,
      final: 3_500,
    },
    {
      name: "November, whose last billing day ends at 08:00 UTC in Pacific standard time",
      month: { start: "2026-11-01", end: "2026-11-30" },
      before: { start: "2026-10-01", end: "2026-10-31" },
      nextDay: "2026-12-01",
      endsAt: "2026-12-01T08:00:00.000Z",
      lastRead: 3_200,
      final: 3_400,
    },
  ])(
    "stores a month's total with its last billing day in full once a sync runs after that day ends: $name (boundary)",
    async ({ month, before, nextDay, endsAt, lastRead, final }) => {
      // A dollar a day, then a last day that has billed $3.00 by 22:00 UTC, $4.00 a millisecond
      // before it ends, and $5.00 in all; the next month's first day bills $2.00.
      let lastDayCost = 3;
      const monthRows = () => [
        ...datesUntil(month.start, month.end).map((date) => charge(date, "Usage", 1)),
        charge(month.end, "Usage", lastDayCost),
        charge(nextDay, "Usage", 2),
      ];
      const store = new MemoryJobStore(() => new Date(endsAt));
      const stored = () => store.listSnapshotsBetween(WORKSPACE, month.start, nextDay);
      const totals = async () =>
        (await stored())
          .filter((row) => row.metric_key === "vercel.spend.total")
          .map((row) => [row.snapshot_date, row.period_start, row.amount_minor, row.retrieved_at])
          .sort();
      const lastReadAt = `${month.end}T22:00:00.000Z`;
      const justBefore = new Date(Date.parse(endsAt) - 1).toISOString();

      await syncAndStore(store, monthRows, lastReadAt, false);
      lastDayCost = 4;
      await syncAndStore(store, monthRows, justBefore, false);
      // Until the last day ends, the month's stored total is its last read before 00:00 UTC on the 1st.
      expect(await totals()).toEqual([
        [month.end, `${month.start}T00:00:00.000Z`, lastRead, lastReadAt],
        [nextDay, `${nextDay}T00:00:00.000Z`, 0, justBefore],
      ]);
      expect(verifiedUsd(monthSpend(await stored(), month, before))?.value).toBe(lastRead);

      lastDayCost = 5;
      await syncAndStore(store, monthRows, endsAt, false);
      // The month's final total replaces that read, and the next month's first day stays its own.
      expect(await totals()).toEqual([
        [month.end, `${month.start}T00:00:00.000Z`, final, endsAt],
        [nextDay, `${nextDay}T00:00:00.000Z`, 200, endsAt],
      ]);
      expect(verifiedUsd(monthSpend(await stored(), month, before))?.value).toBe(final);
    },
  );

  it("leaves a running last day out of a first sync, so the month has no figure, until a later sync after it ends states the month in full (boundary: first sync on the 1st)", async () => {
    // A dollar a day from 2026-08-31, the first day read, and October's last day: $4.00 by 03:00
    // UTC on the 1st, $5.00 in all.
    let lastDayCost = 4;
    const monthRows = () => [...datesUntil("2026-08-31", "2026-10-31").map((date) => charge(date, "Usage", 1)), charge("2026-10-31", "Usage", lastDayCost)];
    const store = new MemoryJobStore(() => new Date("2026-11-01T07:00:00.000Z"));
    const octoberSpend = async () =>
      monthSpend(await store.listSnapshotsBetween(WORKSPACE, "2026-08-31", "2026-11-01"), { start: "2026-10-01", end: "2026-10-31" }, { start: "2026-09-01", end: "2026-09-30" });

    await syncAndStore(store, monthRows, "2026-11-01T03:00:00.000Z", true);
    // October's last day has no daily amount, so October is unavailable, never a smaller amount.
    expect(await octoberSpend()).toMatchObject({ included: [], unavailable: ["Vercel"] });

    lastDayCost = 5;
    await syncAndStore(store, monthRows, "2026-11-01T07:00:00.000Z", false);
    // October's final total nets against the daily amounts of the 1st to the 30th: the 31st in full.
    const october = await octoberSpend();
    expect(october).toMatchObject({ included: ["Vercel"], unavailable: [] });
    expect(verifiedUsd(october)).toEqual({
      value: 3_500,
      comparison: { status: "change", direction: "up", percent: expect.closeTo(16.7, 1), previous: 3_000 },
    });
  });

  const status = (code: number) => () => new Response(null, { status: code });
  const novemberSoFar = () => jsonl([charge("2026-11-01", "Usage", 2)]);

  it.each([
    {
      name: "a 404 after the month request answered 200, as a month of no costs",
      month: novemberSoFar,
      previous: status(404),
      stated: { "vercel.spend.usage": 0, "vercel.spend.purchase": 0, "vercel.spend.tax": 0, "vercel.spend.total": 0 },
      logged: [],
    },
    {
      name: "a 404 when the month request answered 404 too, as nothing (boundary)",
      month: status(404),
      previous: status(404),
      stated: {},
      logged: [["warn", "vercel.billing.previous_month_not_found", { status: 404, errorCode: undefined, ...OCTOBER }]],
    },
    {
      name: "a 403, as nothing",
      month: novemberSoFar,
      previous: status(403),
      stated: {},
      logged: [["warn", "vercel.billing.previous_month_refused", { status: 403 }]],
    },
    {
      name: "a 400, as nothing",
      month: novemberSoFar,
      previous: status(400),
      stated: {},
      logged: [["error", "vercel.billing.previous_month_invalid_response", { status: 400, ...OCTOBER }]],
    },
    {
      name: "a charge category below zero, as nothing",
      month: novemberSoFar,
      previous: () => jsonl([charge("2026-10-31", "Usage", -1)]),
      stated: {},
      logged: [["error", "vercel.billing.previous_month_invalid_response", { status: undefined, ...OCTOBER }]],
    },
    {
      name: "credits above charges, as its categories without the net total",
      month: novemberSoFar,
      previous: () => jsonl([charge("2026-10-31", "Usage", 1), charge("2026-10-31", "Credit", -5)]),
      stated: { "vercel.spend.usage": 100, "vercel.spend.purchase": 0, "vercel.spend.tax": 0 },
      logged: [["warn", "vercel.billing.negative_total", { amountMinor: -400, ...OCTOBER }]],
    },
  ])("states the previous month's final total from $name, and keeps the month and the deployments", async ({ month, previous, stated, logged }) => {
    const now = new Date("2026-11-01T12:00:00.000Z");
    const api = fakeVercel({ "/v1/billing/charges": billing(NOVEMBER_FROM, month, previous) });
    const { ctx, logger } = ctxAt(now, api.fetch);

    const result = await vercelAdapter.sync(teamSync, ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { now })).toEqual([]);
    expect(statedFor(result.metrics, "2026-10-31")).toEqual(stated);
    expect(Object.keys(liveReadings(result.metrics))).toEqual(["vercel.spend.usage", "vercel.spend.purchase", "vercel.spend.tax", "vercel.spend.total"]);
    expect(result.events).toHaveLength(3);
    expect(result.partialErrors).toBeUndefined();
    const calls = [...logger.warn.mock.calls.map((call) => ["warn", ...call]), ...logger.error.mock.calls.map((call) => ["error", ...call])];
    expect(calls.filter(([, event]) => event === "vercel.billing.negative_total" || String(event).startsWith("vercel.billing.previous_month"))).toEqual(logged);
  });

  it("states the previous month's final total when credits exceed charges this month (negative net)", async () => {
    const now = new Date("2026-11-01T12:00:00.000Z");
    const api = fakeVercel({
      "/v1/billing/charges": billing(
        NOVEMBER_FROM,
        () => jsonl([charge("2026-11-01", "Usage", 1), charge("2026-11-01", "Credit", -5)]),
        () => jsonl([charge("2026-10-31", "Usage", 3)]),
      ),
    });

    const result = await vercelAdapter.sync(teamSync, ctxAt(now, api.fetch).ctx);

    expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { now })).toEqual([]);
    expect(liveReadings(result.metrics)).toEqual({ "vercel.spend.usage": 100, "vercel.spend.purchase": 0, "vercel.spend.tax": 0 });
    expect(statedFor(result.metrics, "2026-10-31")).toEqual({
      "vercel.spend.usage": 300,
      "vercel.spend.purchase": 0,
      "vercel.spend.tax": 0,
      "vercel.spend.total": 300,
    });
  });

  it.each(billingFailures)(
    "leaves the previous month's final total to the next sync, and keeps the month and the deployments, when its request fails: $name",
    async ({ failure, status, code }) => {
      const now = new Date("2026-11-01T12:00:00.000Z");
      const api = fakeVercel({ "/v1/billing/charges": novemberSoFar });
      const fetch = failing(api.fetch, (url) => url.pathname === "/v1/billing/charges" && url.searchParams.get("from") === OCTOBER.from, failure);
      const { ctx, logger } = ctxAt(now, fetch);

      const result = await vercelAdapter.sync(teamSync, { ...ctx, timeoutMs: 20 });

      expect(checkSyncResult(vercelAdapter, TEAM_ID, result, { now })).toEqual([]);
      expect(statedFor(result.metrics, "2026-10-31")).toEqual({});
      expect(liveReadings(result.metrics)).toMatchObject({ "vercel.spend.usage": 200, "vercel.spend.total": 200 });
      expect(result.events).toHaveLength(3);
      expect(result.partialErrors).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith("vercel.billing.previous_month_unavailable", { status, code, ...OCTOBER });
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it("fails the sync when the previous month's request finds the token revoked (401)", async () => {
    const api = fakeVercel({ "/v1/billing/charges": billing(NOVEMBER_FROM, novemberSoFar, status(401)) });
    await expect(vercelAdapter.sync(teamSync, ctxAt(new Date("2026-11-01T12:00:00.000Z"), api.fetch).ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });
});

describe("vercelAdapter webhooks", () => {
  // Made up, and built from parts so CI's secret scan (gitleaks) does not read it as a credential.
  const CLIENT_SECRET = new Secret(["example", "client", "value"].join("-"));
  const SUCCEEDED_BODY = JSON.stringify(webhookDeploymentSucceeded);
  const TOLERANCE_MS = VERCEL_WEBHOOK_TOLERANCE_SECONDS * 1000;

  function descriptor(): WebhookDescriptor {
    const { webhooks } = vercelAdapter;
    if (webhooks === undefined) throw new Error("the Vercel adapter declares no webhook");
    return webhooks;
  }

  type Delivery = Partial<{ secret: Secret; signedBody: string; signature: string | null }>;

  // A delivery as Vercel sends it: the hex HMAC SHA-1 of the raw body under the client secret.
  // Each option bends one part of it for a boundary test.
  function delivery(rawBody: string, options: Delivery = {}): WebhookRequest {
    const headers = new Headers({ "content-type": "application/json" });
    const signature =
      options.signature === undefined ? hmacHex("sha1", options.secret ?? CLIENT_SECRET, options.signedBody ?? rawBody) : options.signature;
    if (signature !== null) headers.set(VERCEL_SIGNATURE_HEADER, signature);
    return { headers, rawBody: new TextEncoder().encode(rawBody) };
  }

  function verified(rawBody: string) {
    return descriptor().verify(delivery(rawBody), CLIENT_SECRET, NOW);
  }

  function parsed(rawBody: string) {
    const request = delivery(rawBody);
    expect(descriptor().verify(request, CLIENT_SECRET, NOW).ok).toBe(true);
    return descriptor().parse(request, makeCtx(fakeVercel().fetch).ctx);
  }

  function withEnvelope(overrides: Record<string, unknown>, base: object = webhookDeploymentSucceeded): string {
    return JSON.stringify({ ...base, ...overrides });
  }

  function withPayload(overrides: Record<string, unknown>, base: { payload: object } = webhookDeploymentSucceeded): string {
    return JSON.stringify({ ...base, payload: { ...base.payload, ...overrides } });
  }

  it("is registered on the integration with the client secret and subscribes to the events it maps", () => {
    expect(descriptor().registration).toEqual({ kind: "app", secretEnv: vercelAdapter.oauth.clientSecretEnv });
    expect(descriptor().subscriptions).toEqual(["deployment.succeeded", "deployment.error", "integration-configuration.removed"]);
    expect(checkAdapterDeclaration(vercelAdapter)).toEqual([]);
  });

  it("verifies the recorded delivery and maps it to the event the sync stores for the same deployment", async () => {
    const request = delivery(SUCCEEDED_BODY);
    expect(descriptor().verify(request, CLIENT_SECRET, NOW)).toEqual({ ok: true, deliveryId: "evt_exampleSucceeded0001" });
    const outcome = descriptor().parse(request, makeCtx(fakeVercel().fetch).ctx);
    expect(checkWebhookOutcome(vercelAdapter, outcome)).toEqual([]);

    const polled = (await vercelAdapter.sync(teamSync, makeCtx(fakeVercel().fetch).ctx)).events.find(
      (event) => event.dedupeKey === "dpl_2euZBFqxYdDMDG1jTrHFnNZ2eUVa:READY",
    );
    expect(polled).toBeDefined();
    // One dedupe key, so the timeline stores it once. Dated to when Vercel generated the event,
    // one second after the deployment's `ready` time the poll reads.
    expect(outcome).toEqual({
      kind: "events",
      externalAccountId: TEAM_ID,
      events: [{ ...polled, occurredAt: new Date(1793444701000) }],
    });
    const serialized = JSON.stringify(outcome);
    for (const dropped of ["example commit", "example-dev", USER_ID, "docs-9jaeg38me.vercel.app", "docs.example.com"]) {
      expect(serialized).not.toContain(dropped);
    }
  });

  it("maps a failed production deployment to the polled failure's type, title, and dedupe key, without an error code", async () => {
    const outcome = parsed(JSON.stringify(webhookDeploymentError));
    expect(checkWebhookOutcome(vercelAdapter, outcome)).toEqual([]);
    const polled = (await vercelAdapter.sync(teamSync, makeCtx(fakeVercel().fetch).ctx)).events.find(
      (event) => event.dedupeKey === "dpl_3fErC2xYdDMDG1jTrHFnNZ2eUVc:ERROR",
    );
    expect(outcome).toEqual({
      kind: "events",
      externalAccountId: TEAM_ID,
      events: [
        {
          typeId: polled?.typeId,
          occurredAt: new Date(1793441101000),
          severity: "critical",
          title: polled?.title,
          externalAccountId: TEAM_ID,
          dedupeKey: polled?.dedupeKey,
          url: "https://vercel.com/acme/web/M4kAQ33tmXhrBisHHi0gqGwsVlYt",
          attributes: { environment: "production", target: "production" },
        },
      ],
    });
  });

  it("keeps a failure stored from the delivery and adds the error code once the next poll reads it (#499)", async () => {
    const store = new MemoryJobStore(() => NOW);
    const connection = { id: "conn-vercel", workspace_id: "ws-vercel" };
    const account = { id: "acct-row-vercel", external_id: TEAM_ID, display_name: "Acme", sync_cursor: null, first_synced_at: null, events_covered_from: null, last_error_code: null };
    const outcome = parsed(JSON.stringify(webhookDeploymentError));
    if (outcome.kind !== "events") throw new Error("the delivery maps to no events");
    // Written as the webhook job writes a delivery's events (src/lib/jobs/webhook-delivery.ts).
    expect(await store.insertEvents(outcome.events.map((event) => toEventRow(event, "vercel", connection, account)))).toBe(1);
    // A copy: the store fills its row in place.
    const delivered = { ...store.events[0] };
    expect(delivered).toMatchObject({ body: null, title: "Production deployment of web failed" });

    const polled = await vercelAdapter.sync(teamSync, makeCtx(fakeVercel().fetch).ctx);
    await ingestSyncResult({
      store,
      provider: "vercel",
      connection,
      account,
      metrics: [],
      events: polled.events,
      cursor: polled.cursor,
      syncedAt: NOW,
    });

    // The poll's time (a second earlier) and its missing link do not reach the stored event.
    expect(store.events.filter((event) => event.dedupe_key === "vercel:dpl_3fErC2xYdDMDG1jTrHFnNZ2eUVc:ERROR")).toEqual([
      { ...delivered, body: "Error code: BUILD_FAILED" },
    ]);
  });

  it.each([
    ["a preview (null target)", { target: null }, "Preview deployment of web failed", { environment: "preview" }],
    ["a staging target", { target: "staging" }, "Staging deployment of web failed", { environment: "preview", target: "staging" }],
    ["no target at all", { target: undefined }, "Preview deployment of web failed", { environment: "preview" }],
    // Not a name Vercel documents: the event keeps its environment and leaves the target out, rather
    // than failing validation and with it the delivery, or storing a name nobody enumerated.
    ["a target outside the attribute's rule", { target: "QA env" }, "Preview deployment of web failed", { environment: "preview" }],
    ["a well-formed target Vercel does not document", { target: "qa" }, "Preview deployment of web failed", { environment: "preview" }],
  ])("maps a failure on %s to a warning, recorded as a preview (boundary)", (_case, payload, title, attributes) => {
    const outcome = parsed(withPayload(payload, webhookDeploymentError));
    expect(outcome).toMatchObject({ kind: "events", events: [{ title, severity: "warning" }] });
    if (outcome.kind === "events") expect(outcome.events[0]?.attributes).toEqual(attributes);
    expect(checkWebhookOutcome(vercelAdapter, outcome)).toEqual([]);
  });

  it.each([
    ["a dashboard link that is not https", { links: { deployment: "http://vercel.com/acme/docs/J1hX" } }],
    ["no links", { links: null }],
  ])("drops %s from the event (boundary)", (_case, payload) => {
    const outcome = parsed(withPayload(payload));
    expect(outcome.kind).toBe("events");
    if (outcome.kind === "events") expect(outcome.events[0]).not.toHaveProperty("url");
  });

  it.each([
    ["team is null", { team: null }],
    ["team.id is null", { team: { id: null } }],
    ["team is absent", { team: undefined }],
  ])("maps a Hobby delivery to the user's account when %s (boundary)", (_case, payload) => {
    const outcome = parsed(withPayload(payload));
    expect(outcome).toMatchObject({ kind: "events", externalAccountId: USER_ID, events: [{ externalAccountId: USER_ID }] });
    expect(checkWebhookOutcome(vercelAdapter, outcome)).toEqual([]);
  });

  it("reports an uninstall for the team, at the time Vercel generated the event", () => {
    const outcome = parsed(JSON.stringify(webhookRemoved));
    expect(outcome).toEqual({ kind: "uninstalled", externalAccountId: TEAM_ID, occurredAt: new Date(1793448000000) });
    expect(checkWebhookOutcome(vercelAdapter, outcome)).toEqual([]);
  });

  it("reports a Hobby uninstall for the user's account (boundary)", () => {
    const outcome = parsed(withPayload({ team: null }, webhookRemoved));
    expect(outcome).toEqual({ kind: "uninstalled", externalAccountId: USER_ID, occurredAt: new Date(1793448000000) });
  });

  it.each([
    ["a deployment", webhookDeploymentSucceeded, "events"],
    ["an uninstall", webhookRemoved, "uninstalled"],
  ])("maps %s for a team without an acting user (boundary)", (_case, base, kind) => {
    for (const user of [undefined, null]) {
      expect(parsed(withPayload({ user }, base))).toMatchObject({ kind, externalAccountId: TEAM_ID });
    }
  });

  it.each<[string, string, Delivery, string]>([
    ["no signature header", SUCCEEDED_BODY, { signature: null }, "missing_signature"],
    ["an empty signature header", SUCCEEDED_BODY, { signature: "" }, "missing_signature"],
    ["a signature made with another secret", SUCCEEDED_BODY, { secret: new Secret("another-client-value") }, "bad_signature"],
    ["a SHA-256 signature instead of SHA-1", SUCCEEDED_BODY, { signature: hmacHex("sha256", CLIENT_SECRET, SUCCEEDED_BODY) }, "bad_signature"],
    ["an uppercase hex signature", SUCCEEDED_BODY, { signature: hmacHex("sha1", CLIENT_SECRET, SUCCEEDED_BODY).toUpperCase() }, "bad_signature"],
    ["a tampered body", SUCCEEDED_BODY.replace("docs", "evil"), { signedBody: SUCCEEDED_BODY }, "bad_signature"],
    // A captured delivery re-sent under a new id: the id is inside the signed body.
    ["a valid delivery replayed under another id", withEnvelope({ id: "evt_replayed" }), { signedBody: SUCCEEDED_BODY }, "bad_signature"],
    ["a signed body that is not JSON", "type=deployment.succeeded", {}, "malformed"],
    ["no delivery id", withEnvelope({ id: undefined }), {}, "malformed"],
    ["a blank delivery id", withEnvelope({ id: "   " }), {}, "malformed"],
    ["a delivery id of 201 characters", withEnvelope({ id: "e".repeat(201) }), {}, "malformed"],
    ["no createdAt", withEnvelope({ createdAt: undefined }), {}, "malformed"],
    ["a createdAt one second past the tolerance", withEnvelope({ createdAt: NOW.getTime() - TOLERANCE_MS - 1000 }), {}, "stale"],
    ["a createdAt one second past the tolerance in the future", withEnvelope({ createdAt: NOW.getTime() + TOLERANCE_MS + 1000 }), {}, "stale"],
  ])("rejects a delivery with %s (boundary)", (_case, body, options, reason) => {
    expect(descriptor().verify(delivery(body, options), CLIENT_SECRET, NOW)).toEqual({ ok: false, reason });
  });

  it.each([
    ["exactly at the tolerance", NOW.getTime() - TOLERANCE_MS],
    ["just under 24 hours old, Vercel's last retry", NOW.getTime() - 24 * HOUR_MS + 1000],
  ])("accepts a createdAt %s (boundary)", (_case, createdAt) => {
    expect(verified(withEnvelope({ createdAt }))).toEqual({ ok: true, deliveryId: "evt_exampleSucceeded0001" });
  });

  it("accepts a delivery id of exactly 200 characters, trimmed (boundary)", () => {
    const id = "e".repeat(200);
    expect(verified(withEnvelope({ id: ` ${id} ` }))).toEqual({ ok: true, deliveryId: id });
  });

  it.each([
    ["project.created, since accounts are teams and not projects", withEnvelope({ type: "project.created" })],
    ["project.removed", withEnvelope({ type: "project.removed" })],
    ["deployment.created, which the sync never shows", withEnvelope({ type: "deployment.created" })],
    ["deployment.canceled", withEnvelope({ type: "deployment.canceled" })],
    ["deployment.ready, sent only to integrations that register checks", withEnvelope({ type: "deployment.ready" })],
    ["a JSON array", "[]"],
  ])("ignores %s without a warning (boundary)", (_case, body) => {
    const { ctx, logger } = makeCtx(fakeVercel().fetch);
    const outcome = descriptor().parse(delivery(body), ctx);
    expect(outcome).toMatchObject({ kind: "ignored" });
    expect(checkWebhookOutcome(vercelAdapter, outcome)).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a deployment delivery without a deployment id", withPayload({ deployment: { name: "docs" } }), "deployment.succeeded"],
    ["a Hobby deployment delivery without a user", withPayload({ team: null, user: undefined }), "deployment.succeeded"],
    ["a Hobby uninstall with a null user", withPayload({ team: { id: null }, user: null }, webhookRemoved), "integration-configuration.removed"],
  ])("ignores %s and warns with the event type only (boundary)", (_case, body, type) => {
    const { ctx, logger } = makeCtx(fakeVercel().fetch);
    const outcome = descriptor().parse(delivery(body), ctx);
    expect(outcome).toEqual({ kind: "ignored", reason: "not a delivery Vercel maps" });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("vercel.webhook.unreadable", { type });
  });
});
