import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { evaluateAchievements, type MetricReading } from "@/lib/achievements/evaluate";
import { metricReadingOf } from "@/lib/achievements/store";
import { addUtcDays, checkedRows, findAnomalies } from "@/lib/alerts/anomaly";
import { countedSnapshots, spendToCount, type ConnectionInput } from "@/lib/dashboard/aggregate";
import { buildHeadline, headlineEventTypes, headlineWindows, type HeadlineWindowKind } from "@/lib/dashboard/headline";
import { buildTrends, type TrendGranularity, type TrendRow } from "@/lib/dashboard/trends";
import { ingestSyncResult, toSnapshotRow } from "@/lib/jobs/ingest";
import { MemoryJobStore } from "@/lib/jobs/memory-store";
import { TICK_BUDGET_MS, TICK_LEASE_SECONDS } from "@/lib/jobs/runner";
import { achievementRuleMetricKey } from "../achievements";
import { backfillFrom } from "../backfill";
import { AccountNotCoveredError, AuthRevokedError, InvalidResponseError, PermissionMissingError, ProviderUnavailableError, RateLimitedError } from "../errors";
import { validateAdapterEvents } from "../events";
import { checkAdapterDeclaration, checkSyncResult, checkWebhookOutcome, dashboardSpendAfterSync } from "../harness";
import { validateAdapterMetrics, type AdapterMetric } from "../metrics";
import { declaredEventTypes, declaredProjectedSpend, declaredSignupDailyTotals, revenueProviderIds, spendProviderIds } from "../registry";
import { Secret, type FetchLike, type OAuthContext, type OAuthCredential, type SyncResult, type WebhookDescriptor, type WebhookRequest } from "../types";
import { monthsToSync } from "./billing";
import { releasePublishedEvent, TAG_MAX } from "./activity";
import { buildUserAuthorizeUrl, githubAdapter, InstallationOwnerRequiredError, readCallback, type GitHubCallback } from "./index";
import { activitySince, CursorSchema, starMetricNames, starMilestones, type Cursor } from "./repositories";
import { githubWebhookSignature } from "./webhooks";

// Every fixture below is from documentation (docs/providers/github.md, "Sample responses"), not
// recorded: trimmed, with synthetic ids, logins, tokens, and amounts.
import aiCreditUsage from "./fixtures/ai-credit-usage.json";
import billingUsage from "./fixtures/billing-usage.json";
import billingSummary from "./fixtures/billing-usage-summary.json";
import forks from "./fixtures/forks.json";
import installation from "./fixtures/installation.json";
import installationRepositories from "./fixtures/installation-repositories.json";
import installationToken from "./fixtures/installation-token.json";
import issues from "./fixtures/issues.json";
import premiumRequestUsage from "./fixtures/premium-request-usage.json";
import pulls from "./fixtures/pulls.json";
import starHistory from "./fixtures/stargazers-history.json";
// Shaped like "GitHub event types" (common properties, `ReleaseEvent` with the release object),
// with synthetic ids and people.
import repositoryEvents from "./fixtures/repository-events.json";
import userInstallations from "./fixtures/user-installations.json";
import orgMembership from "./fixtures/user-org-membership.json";
import userToken from "./fixtures/user-token.json";
import authenticatedUser from "./fixtures/user.json";
// Webhook bodies: GitHub's documented example payloads (docs.github.com, "Webhook events and
// payloads", and the octokit/webhooks examples it is generated from), trimmed, with the
// repository, accounts, and people replaced by the synthetic ones above.
import appAuthorizationRevoked from "./fixtures/webhook-github-app-authorization-revoked.json";
import installationDeleted from "./fixtures/webhook-installation-deleted.json";
import installationSuspend from "./fixtures/webhook-installation-suspend.json";
import issueOpenedDelivery from "./fixtures/webhook-issues-opened.json";
import pullRequestClosedDelivery from "./fixtures/webhook-pull-request-closed.json";
import starCreatedDelivery from "./fixtures/webhook-star-created.json";

const NOW = new Date("2026-10-31T12:00:00Z");
const APP_ID = "424242";
const CLIENT_ID = "Iv1.fixtureclientid";
const INSTALLATION_ID = "12345678";
const ACCOUNT_ID = "9000001";
const REDIRECT_URI = "https://stackdash.example/api/connections/github/callback";

// Throwaway key generated per run: the JWT is signed and verified without any real app secret.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

type Call = { method: string; url: URL; headers: Headers; body: string | undefined };
type Handler = (call: Call) => Response;
type Routes = Record<string, Handler>;

const api = (path: string) => `api.github.com${path}`;
const json = (body: unknown, init?: ResponseInit): Handler => () => Response.json(structuredClone(body), init);
// The events feed a page at a time, then `[]`, as GitHub answers a page past the last.
const feedPages = (...pages: readonly unknown[][]): Handler => (call) =>
  Response.json(structuredClone(pages[Number(call.url.searchParams.get("page")) - 1] ?? []));

const orgBilling = "/organizations/example-org/settings/billing";
const repoPath = "/repos/example-org/example-repo";
// The installation's one repository, listed with `count` stars.
const listWithStars = (count: number): Routes => ({
  [`GET ${api("/installation/repositories")}`]: json({
    ...installationRepositories,
    repositories: [{ ...installationRepositories.repositories[0], stargazers_count: count }],
  }),
});

function orgRoutes(): Routes {
  return {
    [`GET ${api(`/app/installations/${INSTALLATION_ID}`)}`]: json(installation),
    [`POST ${api(`/app/installations/${INSTALLATION_ID}/access_tokens`)}`]: json(installationToken, { status: 201 }),
    [`GET ${api("/installation/repositories")}`]: json(installationRepositories),
    [`GET ${api(`${repoPath}/forks`)}`]: json(forks),
    // Activity lists are empty by default, so the star, fork, and billing cases see only their own
    // events; "sync: timeline activity" below reads the recorded lists.
    [`GET ${api(`${repoPath}/pulls`)}`]: json([]),
    [`GET ${api(`${repoPath}/issues`)}`]: json([]),
    [`GET ${api(`${repoPath}/events`)}`]: json([]),
    // The documented sample, from 2025: a first sync finds it does not reach this week and states no
    // past star days. "sync: a first sync's star history" answers with current weeks.
    [`GET ${api(`${repoPath}/stargazers/history`)}`]: json(starHistory),
    [`GET ${api(`${orgBilling}/usage/summary`)}`]: json(billingSummary),
    [`GET ${api(`${orgBilling}/usage`)}`]: json(billingUsage),
    [`GET ${api(`${orgBilling}/ai_credit/usage`)}`]: json(aiCreditUsage),
    [`GET ${api(`${orgBilling}/premium_request/usage`)}`]: json(premiumRequestUsage),
    "POST github.com/login/oauth/access_token": json(userToken),
    [`GET ${api("/user/installations")}`]: json(userInstallations),
    // The authorizing user is example-user (the personal account below) and an active owner of example-org.
    [`GET ${api("/user/memberships/orgs/example-org")}`]: json(orgMembership),
    [`GET ${api("/user")}`]: json(authenticatedUser),
    [`DELETE ${api(`/applications/${CLIENT_ID}/token`)}`]: () => new Response(null, { status: 204 }),
  };
}

function harness(overrides: Routes = {}, options: { now?: Date; privateKeyPem?: string } = {}) {
  const routes = { ...orgRoutes(), ...overrides };
  const calls: Call[] = [];
  const warnings: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const call: Call = {
      method,
      url,
      headers: new Headers(init?.headers),
      body: init?.body === undefined || init.body === null ? undefined : String(init.body),
    };
    calls.push(call);
    const handler = routes[`${method} ${url.host}${url.pathname}`];
    return handler === undefined ? new Response("not mocked", { status: 418 }) : handler(call);
  };
  const ctx: OAuthContext = {
    fetch,
    now: () => options.now ?? NOW,
    timeoutMs: 1000,
    logger: {
      info: () => undefined,
      warn: (event) => warnings.push(event),
      error: () => undefined,
    },
    client: {
      clientId: CLIENT_ID,
      clientSecret: new Secret("fixture-client-secret"),
      extra: {
        appSlug: new Secret("stackdash-example"),
        appId: new Secret(APP_ID),
        privateKey: new Secret(options.privateKeyPem ?? privateKey),
      },
    },
  };
  const callsTo = (method: string, path: string) =>
    calls.filter((call) => call.method === method && `${call.url.host}${call.url.pathname}` === path);
  return { ctx, calls, callsTo, warnings };
}

const orgCredential: OAuthCredential = {
  accessToken: new Secret("ghu_revokedverificationtoken"),
  scopes: ["metadata:read", "organization_administration:read"],
  tokenType: "bearer",
  metadata: { installationId: INSTALLATION_ID, accountId: ACCOUNT_ID, accountLogin: "example-org", accountType: "Organization" },
};

const personalInstallation = {
  ...installation,
  account: { login: "example-user", id: 9000002, type: "User" },
  permissions: { metadata: "read", plan: "read" },
};

function personalRoutes(): Routes {
  const userBilling = "/users/example-user/settings/billing";
  return {
    [`GET ${api(`/app/installations/${INSTALLATION_ID}`)}`]: json(personalInstallation),
    [`GET ${api(`${userBilling}/usage/summary`)}`]: json(billingSummary),
    [`GET ${api(`${userBilling}/usage`)}`]: json(billingUsage),
    [`GET ${api(`${userBilling}/ai_credit/usage`)}`]: json(aiCreditUsage),
    [`GET ${api(`${userBilling}/premium_request/usage`)}`]: json(premiumRequestUsage),
  };
}

function metric(metrics: readonly AdapterMetric[], metricKey: string): AdapterMetric | undefined {
  return metrics.find((candidate) => candidate.metricKey === metricKey);
}

/** `metrics` as stored (`toSnapshotRow`) and read back for achievements by `loadReadings`'s own mapping. */
function storedReadings(metrics: readonly AdapterMetric[]): MetricReading[] {
  return metrics.flatMap((item) => metricReadingOf(toSnapshotRow(item, { id: "connection-1", workspace_id: "workspace-1" }, { id: "account-1" })) ?? []);
}

function decodeJwtPart(part: string | undefined): Record<string, unknown> {
  return z.record(z.string(), z.unknown()).parse(JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")));
}

function syncInput(cursor?: string) {
  return {
    credential: orgCredential,
    externalAccountId: ACCOUNT_ID,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

describe("githubAdapter descriptor", () => {
  it("polls hourly and declares stable event type ids", () => {
    expect(githubAdapter.pollIntervalSeconds).toBe(3600);
    expect(githubAdapter.eventTypes.map((eventType) => eventType.id)).toEqual([
      "github.stars.daily",
      "github.stars.milestone",
      "github.stars.new",
      "github.forks.new",
      "github.pull_request.merged",
      "github.issue.opened",
      "github.release.published",
    ]);
    expect(githubAdapter.oauth.extraEnv).toEqual({
      appSlug: "GITHUB_APP_SLUG",
      appId: "GITHUB_APP_ID",
      privateKey: "GITHUB_APP_PRIVATE_KEY",
    });
  });

  it("discloses every read permission before connecting, with what each activity permission also allows", () => {
    // GitHub Apps have no OAuth scopes: the connect screen lists the app's permissions instead.
    expect(githubAdapter.oauth.scopes).toEqual([]);
    // No Contents read: it also reads code, so releases come from the events feed (Metadata read).
    expect(githubAdapter.permissions.map((permission) => [permission.scope, permission.access])).toEqual([
      ["metadata:read", "read"],
      ["organization_administration:read", "read"],
      ["members:read", "read"],
      ["plan:read", "read"],
      ["pull_requests:read", "read"],
      ["issues:read", "read"],
    ]);
    const descriptionOf = (scope: string) => githubAdapter.permissions.find((permission) => permission.scope === scope)?.description ?? "";
    expect(descriptionOf("metadata:read")).toMatch(/published releases from each repository's event feed/);
    expect(descriptionOf("pull_requests:read")).toMatch(/keeps only the number/);
    expect(descriptionOf("issues:read")).toMatch(/keeps only the number/);
    // The activity permissions are optional, and Members read serves only the owner check while
    // connecting: a grant without them is not missing anything.
    expect(githubAdapter.detectMissingPermissions({ scopes: ["metadata:read", "organization_administration:read"] })).toEqual([]);
  });
});

describe("connect flow URLs", () => {
  it("builds the app install URL with the state and no scopes or redirect", () => {
    const { ctx } = harness();
    const url = githubAdapter.buildAuthorizeUrl({ client: ctx.client, state: "state-1", redirectUri: REDIRECT_URI });
    expect(url.origin + url.pathname).toBe("https://github.com/apps/stackdash-example/installations/new");
    expect([...url.searchParams.entries()]).toEqual([["state", "state-1"]]);
  });

  it("builds the user authorize URL with redirect, state, and S256 PKCE, and sends no scope", () => {
    const { ctx } = harness();
    const url = buildUserAuthorizeUrl({
      client: ctx.client,
      state: "state-2",
      redirectUri: REDIRECT_URI,
      codeChallenge: "challenge-abc",
    });
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      state: "state-2",
      code_challenge: "challenge-abc",
      code_challenge_method: "S256",
    });
  });

  it("refuses a user authorize URL without a PKCE challenge (boundary: missing challenge)", () => {
    const { ctx } = harness();
    expect(() => buildUserAuthorizeUrl({ client: ctx.client, state: "s", redirectUri: REDIRECT_URI })).toThrow(TypeError);
  });

  it.each<{ name: string; params: Record<string, string>; expected: GitHubCallback }>([
    { name: "install redirect", params: { installation_id: "123", setup_action: "install", state: "s" }, expected: { step: "installed", installationId: "123" } },
    { name: "authorization redirect", params: { code: "abc", state: "s" }, expected: { step: "authorized", code: "abc" } },
    { name: "owner approval requested (no installation id)", params: { setup_action: "request", state: "s" }, expected: { step: "requested" } },
    { name: "user declined", params: { error: "access_denied", state: "s" }, expected: { step: "denied" } },
    { name: "non-numeric installation id", params: { installation_id: "12;drop" }, expected: { step: "requested" } },
  ])("reads the callback: $name", ({ params, expected }) => {
    expect(readCallback(params)).toEqual(expected);
  });
});

describe("app JWT", () => {
  it("is RS256 signed with iat 60 s in the past, exp within 10 minutes, and iss = app id", async () => {
    const { ctx, callsTo } = harness();
    await githubAdapter.listAccounts(orgCredential, ctx);
    const [call] = callsTo("GET", api(`/app/installations/${INSTALLATION_ID}`));
    const jwt = call?.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const [header, payload, signature] = jwt.split(".");

    expect(decodeJwtPart(header)).toEqual({ alg: "RS256", typ: "JWT" });
    const nowSeconds = NOW.getTime() / 1000;
    const claims = decodeJwtPart(payload);
    expect(claims).toEqual({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: APP_ID });
    expect(Number(claims.exp) - nowSeconds).toBeLessThanOrEqual(600);
    const verified = createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature ?? "", "base64url");
    expect(verified).toBe(true);
  });

  it("accepts a private key stored with \\n escapes (boundary: single-line env value)", async () => {
    const { ctx } = harness({}, { privateKeyPem: privateKey.replaceAll("\n", "\\n") });
    await expect(githubAdapter.listAccounts(orgCredential, ctx)).resolves.toHaveLength(1);
  });
});

describe("exchangeCode", () => {
  const exchangeInput = {
    code: "code-123",
    redirectUri: REDIRECT_URI,
    codeVerifier: "verifier-xyz",
    callbackParams: { code: "code-123", state: "s", installation_id: INSTALLATION_ID },
  };

  it("verifies an organization owner's installation, revokes the user token, and stores no refresh token", async () => {
    const { ctx, callsTo } = harness();
    const credential = await githubAdapter.exchangeCode(exchangeInput, ctx);

    const [tokenCall] = callsTo("POST", "github.com/login/oauth/access_token");
    expect(Object.fromEntries(new URLSearchParams(tokenCall?.body))).toEqual({
      client_id: CLIENT_ID,
      client_secret: "fixture-client-secret",
      code: "code-123",
      redirect_uri: REDIRECT_URI,
      code_verifier: "verifier-xyz",
    });
    expect(tokenCall?.headers.get("accept")).toBe("application/json");
    expect(callsTo("GET", api("/user/installations"))[0]?.headers.get("authorization")).toBe(
      `Bearer ${userToken.access_token}`,
    );
    expect(callsTo("GET", api("/user/memberships/orgs/example-org"))[0]?.headers.get("authorization")).toBe(
      `Bearer ${userToken.access_token}`,
    );

    const [revokeCall] = callsTo("DELETE", api(`/applications/${CLIENT_ID}/token`));
    expect(revokeCall?.headers.get("authorization")).toBe(
      `Basic ${Buffer.from(`${CLIENT_ID}:fixture-client-secret`).toString("base64")}`,
    );
    expect(JSON.parse(revokeCall?.body ?? "{}")).toEqual({ access_token: userToken.access_token });

    expect(credential.refreshToken).toBeUndefined();
    expect(credential.expiresAt).toBeUndefined();
    expect(credential.metadata).toEqual({
      installationId: INSTALLATION_ID,
      accountId: ACCOUNT_ID,
      accountLogin: "example-org",
      accountType: "Organization",
    });
    expect(credential.scopes).toEqual(["metadata:read", "organization_administration:read"]);
    expect(JSON.stringify(credential)).not.toContain("ghu_");
  });

  it("keeps the rotating user refresh token for a personal account", async () => {
    const { ctx, callsTo } = harness({
      [`GET ${api("/user/installations")}`]: json({ total_count: 1, installations: [personalInstallation] }),
    });
    const credential = await githubAdapter.exchangeCode(exchangeInput, ctx);

    expect(credential.accessToken.reveal()).toBe(userToken.access_token);
    expect(credential.refreshToken?.reveal()).toBe(userToken.refresh_token);
    expect(credential.expiresAt).toEqual(new Date(NOW.getTime() + 28800 * 1000));
    expect(credential.metadata?.accountType).toBe("User");
    expect(callsTo("DELETE", api(`/applications/${CLIENT_ID}/token`))).toHaveLength(0);
  });

  it("rejects an installation id the user cannot access (boundary: spoofed callback param)", async () => {
    const { ctx, callsTo } = harness();
    const spoofed = { ...exchangeInput, callbackParams: { ...exchangeInput.callbackParams, installation_id: "999" } };
    await expect(githubAdapter.exchangeCode(spoofed, ctx)).rejects.toBeInstanceOf(InstallationOwnerRequiredError);
    expect(callsTo("DELETE", api(`/applications/${CLIENT_ID}/token`))).toHaveLength(1);
  });

  it.each<{ name: string; params: Record<string, string> }>([
    { name: "missing", params: { code: "code-123" } },
    { name: "not numeric", params: { code: "code-123", installation_id: "abc" } },
  ])("rejects a callback whose installation id is $name", async ({ params }) => {
    const { ctx, calls } = harness();
    await expect(githubAdapter.exchangeCode({ ...exchangeInput, callbackParams: params }, ctx)).rejects.toBeInstanceOf(
      InvalidResponseError,
    );
    expect(calls).toHaveLength(0);
  });

  it("finds the installation on a later page of /user/installations (boundary: pagination)", async () => {
    const filler = Array.from({ length: 100 }, (_, index) => ({ ...installation, id: 1000 + index }));
    const { ctx, callsTo } = harness({
      [`GET ${api("/user/installations")}`]: ({ url }) =>
        Response.json({
          total_count: 101,
          installations: url.searchParams.get("page") === "1" ? filler : [installation],
        }),
    });
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).resolves.toMatchObject({
      metadata: { installationId: INSTALLATION_ID },
    });
    expect(callsTo("GET", api("/user/installations"))).toHaveLength(2);
  });

  it("stops searching after 10 pages of installations (boundary: pagination cap)", async () => {
    const filler = Array.from({ length: 100 }, (_, index) => ({ ...installation, id: 1000 + index }));
    const { ctx, callsTo } = harness({
      [`GET ${api("/user/installations")}`]: json({ total_count: 5000, installations: filler }),
    });
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).rejects.toBeInstanceOf(InstallationOwnerRequiredError);
    expect(callsTo("GET", api("/user/installations"))).toHaveLength(10);
  });

  it("maps bad_verification_code (HTTP 200 error body) to auth revoked", async () => {
    const { ctx } = harness({ "POST github.com/login/oauth/access_token": json({ error: "bad_verification_code" }) });
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("rejects a suspended installation", async () => {
    const { ctx, callsTo } = harness({
      [`GET ${api("/user/installations")}`]: json({
        total_count: 1,
        installations: [{ ...installation, suspended_at: "2026-10-01T00:00:00Z" }],
      }),
    });
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
    expect(callsTo("DELETE", api(`/applications/${CLIENT_ID}/token`))).toHaveLength(1);
  });

  // Shaped like GitHub's "Get an organization membership for the authenticated user" example: its
  // answer for example-org, naming the organization by `organizationId`.
  const membership = (state: string, role: string, organizationId = Number(ACCOUNT_ID)) => ({
    ...orgMembership,
    state,
    role,
    organization: { ...orgMembership.organization, id: organizationId },
  });
  const membershipAnswer = (answer: Handler): Routes => ({ [`GET ${api("/user/memberships/orgs/example-org")}`]: answer });

  it.each<{ name: string; answer: Handler }>([
    { name: "a member", answer: json(membership("active", "member")) },
    { name: "a billing manager", answer: json(membership("active", "billing_manager")) },
    { name: "a pending owner invitation", answer: json(membership("pending", "admin")) },
    { name: "a role GitHub adds later", answer: json(membership("active", "moderator")) },
    // GitHub answers 404 to a user "not affiliated with the organization": an outside collaborator
    // reaches the installation through a repository and has no membership.
    { name: "an outside collaborator", answer: json({ message: "Not Found" }, { status: 404 }) },
    // The login is asked and the id decides: an owner's answer about another organization does not count.
    { name: "the owner of an organization with another id", answer: json(membership("active", "admin", 8000000)) },
  ])("refuses an organization installation to $name and revokes the user token (boundary: not an active owner)", async ({ answer }) => {
    const { ctx, callsTo } = harness(membershipAnswer(answer));
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).rejects.toBeInstanceOf(InstallationOwnerRequiredError);
    const revocations = callsTo("DELETE", api(`/applications/${CLIENT_ID}/token`));
    expect(revocations.map((call) => JSON.parse(call.body ?? "{}"))).toEqual([{ access_token: userToken.access_token }]);
  });

  it("refuses an organization installation when GitHub forbids the membership read, and logs it (boundary: 403)", async () => {
    // An organization that blocks the app answers 403, and so does an installation without Members read,
    // which the fixture installation lacks: the log tells the two apart.
    const { ctx } = harness(
      membershipAnswer(json({ message: "Resource not accessible by integration" }, { status: 403 })),
    );
    const logged: { event: string; fields: unknown }[] = [];
    const loggingCtx: OAuthContext = { ...ctx, logger: { ...ctx.logger, warn: (event, fields) => logged.push({ event, fields }) } };
    await expect(githubAdapter.exchangeCode(exchangeInput, loggingCtx)).rejects.toBeInstanceOf(InstallationOwnerRequiredError);
    expect(logged).toEqual([{ event: "github.owner_check_forbidden", fields: { status: 403, membersRead: false } }]);
  });

  it.each<{ name: string; answer: Handler; error: typeof RateLimitedError | typeof ProviderUnavailableError }>([
    {
      name: "a rate limited 403",
      answer: json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      error: RateLimitedError,
    },
    { name: "an outage", answer: json({ message: "Server Error" }, { status: 502 }), error: ProviderUnavailableError },
  ])("does not read $name on the membership read as a refusal, and still revokes the user token", async ({ answer, error }) => {
    const { ctx, callsTo } = harness(membershipAnswer(answer));
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).rejects.toBeInstanceOf(error);
    expect(callsTo("DELETE", api(`/applications/${CLIENT_ID}/token`))).toHaveLength(1);
  });

  it("refuses a personal installation to a GitHub user other than its account (boundary: personal mismatch)", async () => {
    const { ctx } = harness({
      [`GET ${api("/user/installations")}`]: json({ total_count: 1, installations: [personalInstallation] }),
      // A collaborator on one of example-user's repositories, who can see the installation.
      [`GET ${api("/user")}`]: json({ ...authenticatedUser, login: "example-collaborator", id: 9000003 }),
    });
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).rejects.toBeInstanceOf(InstallationOwnerRequiredError);
  });

  it("refuses a non-owner before saying that the installation is suspended", async () => {
    const { ctx } = harness({
      [`GET ${api("/user/installations")}`]: json({
        total_count: 1,
        installations: [{ ...installation, suspended_at: "2026-10-01T00:00:00Z" }],
      }),
      ...membershipAnswer(json(membership("active", "member"))),
    });
    await expect(githubAdapter.exchangeCode(exchangeInput, ctx)).rejects.toBeInstanceOf(InstallationOwnerRequiredError);
  });
});

describe("refreshTokens", () => {
  const personalCredential: OAuthCredential = {
    accessToken: new Secret("ghu_oldaccess"),
    refreshToken: new Secret("ghr_oldrefresh"),
    expiresAt: NOW,
    scopes: ["metadata:read", "plan:read"],
    tokenType: "bearer",
    metadata: { installationId: INSTALLATION_ID, accountId: "9000002", accountLogin: "example-user", accountType: "User" },
  };

  it("rotates the access and refresh token pair and keeps the metadata", async () => {
    const { ctx, callsTo } = harness();
    const refreshed = await githubAdapter.refreshTokens?.(personalCredential, ctx);
    const [call] = callsTo("POST", "github.com/login/oauth/access_token");
    expect(Object.fromEntries(new URLSearchParams(call?.body))).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "ghr_oldrefresh",
    });
    expect(refreshed?.accessToken.reveal()).toBe(userToken.access_token);
    expect(refreshed?.refreshToken?.reveal()).toBe(userToken.refresh_token);
    expect(refreshed?.expiresAt).toEqual(new Date(NOW.getTime() + 28800 * 1000));
    expect(refreshed?.metadata).toEqual(personalCredential.metadata);
  });

  it("maps bad_refresh_token to auth revoked (boundary: expired refresh token)", async () => {
    const { ctx } = harness({ "POST github.com/login/oauth/access_token": json({ error: "bad_refresh_token" }) });
    await expect(githubAdapter.refreshTokens?.(personalCredential, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("refuses to refresh an organization credential that holds no refresh token", async () => {
    const { ctx, calls } = harness();
    await expect(githubAdapter.refreshTokens?.(orgCredential, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
    expect(calls).toHaveLength(0);
  });
});

describe("listAccounts", () => {
  it("returns the installation account as an organization", async () => {
    const { ctx } = harness();
    await expect(githubAdapter.listAccounts(orgCredential, ctx)).resolves.toEqual([
      { externalId: ACCOUNT_ID, displayName: "example-org", kind: "organization" },
    ]);
  });

  it("returns a personal installation as a user", async () => {
    const { ctx } = harness(personalRoutes());
    await expect(githubAdapter.listAccounts(orgCredential, ctx)).resolves.toEqual([
      { externalId: "9000002", displayName: "example-user", kind: "user" },
    ]);
  });

  it("maps a 404 for a deleted installation to auth revoked", async () => {
    const { ctx } = harness({
      [`GET ${api(`/app/installations/${INSTALLATION_ID}`)}`]: json({ message: "Not Found" }, { status: 404 }),
    });
    await expect(githubAdapter.listAccounts(orgCredential, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("asks for reconnection when the credential lacks installation metadata", async () => {
    const { ctx } = harness();
    const withoutMetadata: OAuthCredential = {
      accessToken: orgCredential.accessToken,
      scopes: orgCredential.scopes,
      tokenType: orgCredential.tokenType,
    };
    await expect(githubAdapter.listAccounts(withoutMetadata, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });
});

describe("detectMissingPermissions", () => {
  it.each<{ name: string; scopes: string[]; missing: string[] }>([
    { name: "organization grant", scopes: ["metadata:read", "organization_administration:read"], missing: [] },
    { name: "personal grant", scopes: ["metadata:read", "plan:read"], missing: [] },
    { name: "write level counts as read", scopes: ["metadata:write", "plan:read"], missing: [] },
    { name: "no metadata", scopes: ["organization_administration:read"], missing: ["metadata:read"] },
    {
      name: "empty grant",
      scopes: [],
      missing: ["metadata:read", "organization_administration:read", "plan:read"],
    },
  ])("$name", ({ scopes, missing }) => {
    expect(githubAdapter.detectMissingPermissions({ scopes })).toEqual(missing);
  });
});

describe("sync", () => {
  it("collects verified billing, usage, and stars for an organization (happy path, first sync)", async () => {
    const { ctx, callsTo } = harness();
    const result = await githubAdapter.sync(syncInput(), ctx);

    const metrics = validateAdapterMetrics("github", result.metrics);
    expect(metrics.ok).toBe(true);
    expect(validateAdapterEvents(githubAdapter.eventTypes, result.events).ok).toBe(true);
    expect(result.partialErrors).toBeUndefined();

    expect(metric(result.metrics, "github.spend.actions")).toMatchObject({
      kind: "verified_spend",
      amountMinor: 802,
      currency: "USD",
      timeframe: { type: "period", start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-11-01T00:00:00Z") },
      provenance: { source: "provider_api", endpoint: "/organizations/{org}/settings/billing/usage/summary" },
      retrievedAt: NOW,
      externalAccountId: ACCOUNT_ID,
    });
    expect(metric(result.metrics, "github.spend.actions.actions_linux_4_core")).toMatchObject({ amountMinor: 0 });
    expect(metric(result.metrics, "github.usage.actions.minutes")).toMatchObject({
      kind: "usage",
      value: 1000.546875,
      unit: "minutes",
    });
    expect(metric(result.metrics, "github.spend.copilot")).toMatchObject({
      amountMinor: 100,
      provenance: { endpoint: "/organizations/{org}/settings/billing/ai_credit/usage" },
    });
    expect(metric(result.metrics, "github.usage.copilot.credits")).toMatchObject({ value: 100, unit: "credits" });
    expect(metric(result.metrics, "github.daily_spend.actions")).toMatchObject({
      amountMinor: 96,
      timeframe: { type: "period", start: new Date("2026-10-30T00:00:00Z"), end: new Date("2026-10-31T00:00:00Z") },
    });
    expect(metric(result.metrics, "github.stars.repo_5000001")).toMatchObject({ value: 95, unit: "stars" });
    expect(metric(result.metrics, "github.stars.total")).toMatchObject({ value: 95 });
    // The harness checks only that an achievement's metric key has the adapter's prefix; this
    // proves every key the achievements read is one a sync emits, so none waits on a misspelling.
    // New stars per day are reported once a baseline day closes, so the next day's first sync counts too.
    const achievementKeys = new Set((githubAdapter.achievements ?? []).flatMap((achievement) => achievementRuleMetricKey(achievement.rule) ?? []));
    expect([...achievementKeys]).toEqual(["github.stars.total", "github.stars.gained.daily"]);
    const nextDay = await githubAdapter.sync(syncInput(result.cursor), harness({}, { now: new Date("2026-11-01T00:10:00Z") }).ctx);
    for (const key of achievementKeys) expect(metric([...result.metrics, ...nextDay.metrics], key), key).toBeDefined();

    // First sync sets baselines without backfilling old forks or milestones.
    expect(result.events).toEqual([]);
    const cursor = JSON.parse(result.cursor ?? "{}") as Cursor;
    expect(cursor.repos["5000001"]).toEqual({
      day: "2026-10-31",
      dayCount: 95,
      milestone: 0,
      forksSeenAt: "2026-10-30T09:00:00.000Z",
      forkIdsAtSeenAt: [7000002],
      forksReadAt: NOW.toISOString(),
      activity: { pullRequests: NOW.toISOString(), issues: NOW.toISOString(), releases: NOW.toISOString() },
      activityAttemptedAt: NOW.toISOString(),
    });

    // Organization billing uses the installation token, never the stored verification token.
    const summaryCall = callsTo("GET", api(`${orgBilling}/usage/summary`))[0];
    expect(summaryCall?.headers.get("authorization")).toBe(`Bearer ${installationToken.token}`);
    expect(Object.fromEntries(summaryCall?.url.searchParams ?? [])).toEqual({ year: "2026", month: "10" });
    const [mint] = callsTo("POST", api(`/app/installations/${INSTALLATION_ID}/access_tokens`));
    expect(JSON.parse(mint?.body ?? "{}")).toEqual({
      permissions: { metadata: "read", organization_administration: "read", pull_requests: "read", issues: "read" },
    });
    // Premium requests are only the fallback when AI credits have no rows.
    expect(callsTo("GET", api(`${orgBilling}/premium_request/usage`))).toHaveLength(0);
  });

  it("rounds money once on the exact sum, not per line item (boundary: sub-cent amounts)", async () => {
    // 8 + 3 x 0.005 = 8.015, rounded half to even once = 8.02. Rounding each item first gives 8.00.
    const { ctx } = harness();
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(metric(result.metrics, "github.spend.actions")).toMatchObject({ amountMinor: 802 });
  });

  it.each([
    { name: "the account of the installation an earlier grant was for", externalAccountId: "9000002" },
    { name: "the installation's own id in place of its account's", externalAccountId: INSTALLATION_ID },
  ])("refuses $name as not covered, before minting a token (#761, boundary: another account)", async ({ externalAccountId }) => {
    const { ctx, calls, callsTo } = harness();

    const error = await githubAdapter.sync({ credential: orgCredential, externalAccountId }, ctx).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AccountNotCoveredError);
    expect(error).toMatchObject({ code: "account_not_covered" });
    // Only the installation is read, to learn its account; no token is minted and nothing else is asked.
    expect(callsTo("POST", api(`/app/installations/${INSTALLATION_ID}/access_tokens`))).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });

  it("counts GitHub spend once on the dashboard: each product's month, not its SKU rows and daily spend again", async () => {
    // billing-usage.json's one day, read the day after it: the live daily spend row, which the
    // dashboard must not count beside the month it lies in.
    const result = await githubAdapter.sync(syncInput(), harness().ctx);
    // Every level GitHub reports the same money at: the product month, each SKU, and the day.
    const spend = result.metrics.filter((item) => item.kind === "verified_spend");
    expect(Object.fromEntries(spend.map((item) => [item.metricKey, "amountMinor" in item ? item.amountMinor : null]))).toEqual({
      "github.spend.actions": 802,
      "github.spend.actions.actions_linux": 800,
      "github.spend.actions.actions_linux_4_core": 0,
      "github.spend.actions.actions_linux_8_core": 0,
      "github.spend.actions.actions_linux_16_core": 0,
      "github.daily_spend.actions": 96,
      "github.spend.copilot": 100,
    });
    expect(metric(result.metrics, "github.daily_spend.actions")?.timeframe).toEqual({
      type: "period",
      start: new Date("2026-10-30T00:00:00Z"),
      end: new Date("2026-10-31T00:00:00Z"),
    });
    // Actions' month 8 + 3 x 0.005 = 8.015 USD rounds once to 802 cents, and Copilot's AI credits
    // add 1.00 USD: 902. The SKU rows (800) and the day (96) again would show 1798.
    const MONTH_MINOR = 802 + 100;
    const once = [{ currency: "USD", verifiedMinor: MONTH_MINOR, estimatedMinor: null }];
    expect(dashboardSpendAfterSync(githubAdapter, result.metrics, NOW)).toEqual({ provider: once, totals: once });
  });

  it("emits daily stars, milestones, and new forks after the first sync, with no fork owner data", async () => {
    const previous: Cursor = {
      v: 1,
      repos: {
        "5000001": {
          day: "2026-10-30",
          dayCount: 90,
          milestone: 0,
          forksSeenAt: "2026-10-29T09:00:00.000Z",
          forkIdsAtSeenAt: [7000001],
        },
      },
    };
    // Closed at 00:10, within the bound a day's star event needs (`DAY_CLOSE_MAX_DELAY_MS`).
    const { ctx } = harness(listWithStars(105), { now: new Date("2026-10-31T00:10:00Z") });
    const result = await githubAdapter.sync(syncInput(JSON.stringify(previous)), ctx);

    expect(validateAdapterEvents(githubAdapter.eventTypes, result.events).ok).toBe(true);
    expect(result.events.map((event) => event.dedupeKey)).toEqual([
      "github.stars.daily:5000001:2026-10-30",
      "github.stars.milestone:5000001:100",
      "github.forks.new:5000001:7000002",
    ]);
    expect(result.events[0]).toMatchObject({
      title: "example-org/example-repo gained 15 stars on 2026-10-30",
      occurredAt: new Date("2026-10-31T00:00:00Z"),
      url: "https://github.com/example-org/example-repo",
    });
    expect(result.events[2]).toMatchObject({
      occurredAt: new Date("2026-10-30T09:00:00Z"),
      url: "https://github.com/example-org/example-repo/forks",
    });
    expect(JSON.stringify(result.events)).not.toContain("fork-owner");
  });

  it("produces identical dedupe keys when the same poll repeats, and no repeats from the next cursor (boundary: duplicate events)", async () => {
    const previous: Cursor = {
      v: 1,
      repos: {
        "5000001": { day: "2026-10-30", dayCount: 90, milestone: 0, forksSeenAt: null, forkIdsAtSeenAt: [] },
      },
    };
    const overrides = listWithStars(105);
    const first = await githubAdapter.sync(syncInput(JSON.stringify(previous)), harness(overrides).ctx);
    const again = await githubAdapter.sync(syncInput(JSON.stringify(previous)), harness(overrides).ctx);
    expect(again.events.map((event) => event.dedupeKey)).toEqual(first.events.map((event) => event.dedupeKey));
    expect(again.metrics.map((item) => item.metricKey)).toEqual(first.metrics.map((item) => item.metricKey));

    const next = await githubAdapter.sync(syncInput(first.cursor), harness(overrides).ctx);
    expect(next.events).toEqual([]);
  });

  it("does not refire a milestone after the count dips and recovers (boundary: milestone once)", async () => {
    const previous: Cursor = {
      v: 1,
      repos: {
        "5000001": { day: "2026-10-31", dayCount: 99, milestone: 100, forksSeenAt: null, forkIdsAtSeenAt: [] },
      },
    };
    const { ctx } = harness({
      ...listWithStars(100),
      [`GET ${api(`${repoPath}/forks`)}`]: json([]),
    });
    const result = await githubAdapter.sync(syncInput(JSON.stringify(previous)), ctx);
    expect(result.events).toEqual([]);
  });

  it.each<{ after: number; upTo: number; expected: number[] }>([
    { after: 0, upTo: 99, expected: [] },
    { after: 0, upTo: 100, expected: [100] },
    { after: 99, upTo: 2500, expected: [100, 500, 1000, 2000] },
    { after: 1000, upTo: 1999, expected: [] },
    { after: 1000, upTo: 3000, expected: [2000, 3000] },
  ])("star milestones in ($after, $upTo] are $expected (boundary: off-by-one)", ({ after, upTo, expected }) => {
    expect(starMilestones(after, upTo)).toEqual(expected);
  });

  it("falls back to premium requests when AI credits have no rows (boundary: empty list)", async () => {
    const { ctx } = harness({ [`GET ${api(`${orgBilling}/ai_credit/usage`)}`]: json({ usageItems: [] }) });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(metric(result.metrics, "github.spend.copilot")).toMatchObject({
      amountMinor: 400,
      provenance: { endpoint: "/organizations/{org}/settings/billing/premium_request/usage" },
    });
    expect(metric(result.metrics, "github.usage.copilot.requests")).toMatchObject({ value: 100, unit: "requests" });
    expect(result.partialErrors).toBeUndefined();
  });

  it.each([
    { name: "403", response: json({ message: "Forbidden" }, { status: 403 }) },
    { name: "400", response: json({ message: "Not on enhanced billing" }, { status: 400 }) },
    { name: "404", response: json({ message: "Not Found" }, { status: 404 }) },
  ])(
    "reports billing as a partial permission error and still collects stars (boundary: non-enhanced billing $name)",
    async ({ response }) => {
      const { ctx } = harness({
        [`GET ${api(`${orgBilling}/usage/summary`)}`]: response,
        [`GET ${api(`${orgBilling}/usage`)}`]: response,
        [`GET ${api(`${orgBilling}/ai_credit/usage`)}`]: response,
        [`GET ${api(`${orgBilling}/premium_request/usage`)}`]: response,
      });
      const result = await githubAdapter.sync(syncInput(), ctx);

      expect(validateAdapterMetrics("github", result.metrics).ok).toBe(true);
      expect(result.metrics.filter((item) => item.kind === "verified_spend")).toEqual([]);
      expect(metric(result.metrics, "github.stars.repo_5000001")).toMatchObject({ value: 95 });
      expect(result.partialErrors).toHaveLength(4);
      for (const error of result.partialErrors ?? []) {
        expect(error).toBeInstanceOf(PermissionMissingError);
        expect(error.missingScopes).toEqual(["organization_administration:read"]);
      }
    },
  );

  it("reads personal billing with the user token and stars with an installation token", async () => {
    const { ctx, callsTo } = harness(personalRoutes());
    const personalCredential: OAuthCredential = {
      ...orgCredential,
      accessToken: new Secret("ghu_personalusertoken"),
      metadata: { installationId: INSTALLATION_ID, accountId: "9000002", accountLogin: "example-user", accountType: "User" },
    };
    const result = await githubAdapter.sync(
      { credential: personalCredential, externalAccountId: "9000002" },
      ctx,
    );

    expect(validateAdapterMetrics("github", result.metrics).ok).toBe(true);
    expect(metric(result.metrics, "github.spend.actions")).toMatchObject({
      amountMinor: 802,
      provenance: { endpoint: "/users/{username}/settings/billing/usage/summary" },
    });
    expect(
      callsTo("GET", api("/users/example-user/settings/billing/usage/summary"))[0]?.headers.get("authorization"),
    ).toBe("Bearer ghu_personalusertoken");
    expect(callsTo("GET", api("/installation/repositories"))[0]?.headers.get("authorization")).toBe(
      `Bearer ${installationToken.token}`,
    );
    const [mint] = callsTo("POST", api(`/app/installations/${INSTALLATION_ID}/access_tokens`));
    expect(JSON.parse(mint?.body ?? "{}")).toEqual({ permissions: { metadata: "read" } });
  });

  it("names plan:read when personal billing is unavailable", async () => {
    const forbidden = json({ message: "Forbidden" }, { status: 403 });
    const userBilling = "/users/example-user/settings/billing";
    const { ctx } = harness({
      ...personalRoutes(),
      [`GET ${api(`${userBilling}/usage/summary`)}`]: forbidden,
      [`GET ${api(`${userBilling}/usage`)}`]: forbidden,
      [`GET ${api(`${userBilling}/ai_credit/usage`)}`]: forbidden,
      [`GET ${api(`${userBilling}/premium_request/usage`)}`]: forbidden,
    });
    const result = await githubAdapter.sync({ credential: orgCredential, externalAccountId: "9000002" }, ctx);
    expect(result.partialErrors?.[0]?.missingScopes).toEqual(["plan:read"]);
  });

  it("throws auth revoked on a 401 (boundary: revoked token)", async () => {
    const { ctx } = harness({
      [`GET ${api("/installation/repositories")}`]: json({ message: "Bad credentials" }, { status: 401 }),
    });
    await expect(githubAdapter.sync(syncInput(), ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("throws rate limited with Retry-After on a 429, even on a billing endpoint (boundary: 429)", async () => {
    const { ctx } = harness({
      [`GET ${api(`${orgBilling}/usage/summary`)}`]: json({ message: "slow down" }, { status: 429, headers: { "Retry-After": "30" } }),
    });
    const error = await githubAdapter.sync(syncInput(), ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error instanceof RateLimitedError ? error.retryAfterMs : undefined).toBe(30_000);
  });

  it("maps a 403 when minting the installation token to auth revoked (boundary: suspended or removed install)", async () => {
    const { ctx } = harness({
      [`POST ${api(`/app/installations/${INSTALLATION_ID}/access_tokens`)}`]: json({ message: "Forbidden" }, { status: 403 }),
    });
    await expect(githubAdapter.sync(syncInput(), ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("returns only the stars total when there are no repositories and no billing rows (boundary: empty lists)", async () => {
    const empty = json({ usageItems: [] });
    const { ctx } = harness({
      [`GET ${api("/installation/repositories")}`]: json({ total_count: 0, repositories: [] }),
      [`GET ${api(`${orgBilling}/usage/summary`)}`]: empty,
      [`GET ${api(`${orgBilling}/usage`)}`]: empty,
      [`GET ${api(`${orgBilling}/ai_credit/usage`)}`]: empty,
      [`GET ${api(`${orgBilling}/premium_request/usage`)}`]: empty,
    });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(result.metrics.map((item) => item.metricKey)).toEqual(["github.stars.total"]);
    expect(metric(result.metrics, "github.stars.total")).toMatchObject({ value: 0 });
    expect(result.events).toEqual([]);
    expect(JSON.parse(result.cursor ?? "{}")).toEqual({ v: 1, repos: {} });
  });

  it("reads at most 100 repositories per sync and logs the truncation (boundary: pagination cap)", async () => {
    const repositories = Array.from({ length: 100 }, (_, index) => ({
      ...installationRepositories.repositories[0],
      id: 6000000 + index,
      name: "example-repo",
    }));
    const { ctx, callsTo, warnings } = harness({
      [`GET ${api("/installation/repositories")}`]: json({ total_count: 150, repositories }),
    });
    const result = await githubAdapter.sync(syncInput(), ctx);
    const [listCall] = callsTo("GET", api("/installation/repositories"));
    expect(listCall?.url.searchParams.get("per_page")).toBe("100");
    expect(callsTo("GET", api("/installation/repositories"))).toHaveLength(1);
    expect(callsTo("GET", api(`${repoPath}/forks`))).toHaveLength(100);
    expect(Object.keys((JSON.parse(result.cursor ?? "{}") as Cursor).repos)).toHaveLength(100);
    expect(warnings).toContain("github.sync.repositories_truncated");
  });

  it("fails with invalid_response when a billing response drifts from the schema", async () => {
    const drifted = structuredClone(billingSummary);
    const drift = { ...drifted, usageItems: drifted.usageItems.map((item) => ({ ...item, netAmount: String(item.netAmount) })) };
    const { ctx } = harness({ [`GET ${api(`${orgBilling}/usage/summary`)}`]: json(drift) });
    await expect(githubAdapter.sync(syncInput(), ctx)).rejects.toBeInstanceOf(InvalidResponseError);
  });

  it("fails with invalid_response when the repository list drifts and loses its star counts (boundary: schema drift)", async () => {
    // An undefined field is left out of the JSON body.
    const repositories = installationRepositories.repositories.map((repo) => ({ ...repo, stargazers_count: undefined }));
    const { ctx } = harness({ [`GET ${api("/installation/repositories")}`]: json({ ...installationRepositories, repositories }) });
    await expect(githubAdapter.sync(syncInput(), ctx)).rejects.toBeInstanceOf(InvalidResponseError);
  });

  it("treats a corrupt cursor as a first sync without backfilled events (boundary: bad cursor)", async () => {
    const { ctx, warnings } = harness();
    const result = await githubAdapter.sync(syncInput("not json"), ctx);
    expect(result.events).toEqual([]);
    expect(warnings).toContain("github.sync.cursor_reset");
  });

  it("also reads the previous month during the first days of a month (boundary: month rollover)", async () => {
    expect(monthsToSync(new Date("2026-11-03T23:59:59Z"))).toEqual([
      { year: 2026, month: 10 },
      { year: 2026, month: 11 },
    ]);
    expect(monthsToSync(new Date("2026-11-04T00:00:00Z"))).toEqual([{ year: 2026, month: 11 }]);
    expect(monthsToSync(new Date("2027-01-01T00:00:00Z"))).toEqual([
      { year: 2026, month: 12 },
      { year: 2027, month: 1 },
    ]);

    // `/usage` answers with the requested month's days only.
    const { ctx, callsTo } = harness(
      { [`GET ${api(`${orgBilling}/usage`)}`]: (call) => Response.json(call.url.searchParams.get("month") === "10" ? billingUsage : { usageItems: [] }) },
      { now: new Date("2026-11-02T08:00:00Z") },
    );
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(
      callsTo("GET", api(`${orgBilling}/usage/summary`)).map((call) => call.url.searchParams.get("month")),
    ).toEqual(["10", "11"]);
    expect(validateAdapterMetrics("github", result.metrics).ok).toBe(true);
  });
});

describe("sync: daily spend, one row per UTC day", () => {
  const DAILY = "github.daily_spend.actions";
  const usageRoute = `GET ${api(`${orgBilling}/usage`)}`;
  // A `/usage` line item as GitHub's reference shapes it (billing-usage.json), with a synthetic date and amount.
  const item = (date: string, netAmount: number) => ({
    ...billingUsage.usageItems[0],
    date,
    grossAmount: netAmount,
    discountAmount: 0,
    netAmount,
  });
  const usage = (...items: readonly unknown[]) => json({ usageItems: items });
  // NOW is 2026-10-31T12:00Z: three finished days of October, the 28th in two items, and today still open.
  const october = [item("2026-10-28", 0.5), item("2026-10-28", 0.25), item("2026-10-29", 1.2), item("2026-10-30", 0.96), item("2026-10-31", 0.3)];
  const dailyOf = (metrics: readonly AdapterMetric[]) =>
    metrics.flatMap((entry) =>
      entry.metricKey === DAILY && entry.kind === "verified_spend" && entry.timeframe.type === "period"
        ? [{ day: entry.timeframe.start.toISOString().slice(0, 10), forDate: entry.forDate, amountMinor: entry.amountMinor }]
        : [],
    );

  it("states each finished day on the day after it, yesterday as the live reading, and leaves today out", async () => {
    const { ctx } = harness({ [usageRoute]: usage(...october) });
    const result = await githubAdapter.sync(syncInput(), ctx);

    expect(dailyOf(result.metrics)).toEqual([
      { day: "2026-10-28", forDate: "2026-10-29", amountMinor: 75 },
      { day: "2026-10-29", forDate: "2026-10-30", amountMinor: 120 },
      { day: "2026-10-30", forDate: undefined, amountMinor: 96 },
    ]);
    // Every sync states them, not only the first: no backfillFrom.
    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result)).toEqual([]);
  });

  it("states the previous month's last day live on the 1st (boundary: month rollover)", async () => {
    const rollover = new Date("2026-11-01T00:10:00Z");
    const { ctx } = harness({
      [usageRoute]: (call) =>
        call.url.searchParams.get("month") === "10"
          ? Response.json({ usageItems: [item("2026-10-30", 0.96), item("2026-10-31", 0.4)] })
          : Response.json({ usageItems: [item("2026-11-01", 0.1)] }),
    }, { now: rollover });
    const result = await githubAdapter.sync(syncInput(), ctx);

    expect(dailyOf(result.metrics)).toEqual([
      { day: "2026-10-30", forDate: "2026-10-31", amountMinor: 96 },
      { day: "2026-10-31", forDate: undefined, amountMinor: 40 },
    ]);
    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result)).toEqual([]);
  });

  it("stores one row per day across daily syncs, and unusual day checks read only the days no month to date holds", async () => {
    const store = new MemoryJobStore(() => NOW);
    const connection = { id: "conn-1", workspace_id: "ws-1" };
    const account = { id: "acct-row-1", external_id: ACCOUNT_ID, display_name: "example-org", sync_cursor: null, events_covered_from: null, last_error_code: null };
    const firstSyncAt = new Date("2026-10-29T12:00:00Z");
    // What `/usage` holds so far, today's open day included: each sync reads its months' items up to its own day.
    const items = [item("2026-10-27", 0.4), ...october.slice(0, 4), item("2026-10-31", 0.4), item("2026-11-01", 0.1)];
    const syncAndStore = async (at: Date) => {
      const today = at.toISOString().slice(0, 10);
      const route = (call: Call) =>
        Response.json({ usageItems: items.filter((entry) => Number(entry.date.slice(5, 7)) === Number(call.url.searchParams.get("month")) && entry.date <= today) });
      const result = await githubAdapter.sync(syncInput(), harness({ [usageRoute]: route }, { now: at }).ctx);
      // Validated as the sync runner does: backfillFrom on the account's first sync only.
      const firstSync = at === firstSyncAt;
      const validated = validateAdapterMetrics("github", result.metrics, firstSync ? { backfillFrom: backfillFrom(at) } : {});
      if (!validated.ok) throw new Error(JSON.stringify(validated.issues));
      const synced = { ...account, first_synced_at: firstSync ? null : firstSyncAt.toISOString() };
      await ingestSyncResult({ store, provider: "github", connection, account: synced, metrics: validated.items, events: [], cursor: undefined, syncedAt: at });
    };
    const stored = (key: string) =>
      store.snapshots
        .filter((row) => row.metric_key === key)
        .map((row) => [row.snapshot_date, row.period_start, row.amount_minor])
        .sort();

    // The first sync on the 29th, then one a day through the 1st.
    await syncAndStore(firstSyncAt);
    await syncAndStore(new Date("2026-10-30T12:00:00Z"));
    await syncAndStore(new Date("2026-10-31T12:00:00Z"));
    expect(stored(DAILY)).toEqual([
      ["2026-10-28", "2026-10-27T00:00:00.000Z", 40],
      ["2026-10-29", "2026-10-28T00:00:00.000Z", 75],
      ["2026-10-30", "2026-10-29T00:00:00.000Z", 120],
      ["2026-10-31", "2026-10-30T00:00:00.000Z", 96],
    ]);

    // An hour later GitHub has late usage for the 29th: a second sync of the day replaces its row.
    items.push(item("2026-10-29", 0.3));
    await syncAndStore(new Date("2026-10-31T13:00:00Z"));
    await syncAndStore(new Date("2026-11-01T00:10:00Z"));
    expect(stored(DAILY)).toEqual([
      ["2026-10-28", "2026-10-27T00:00:00.000Z", 40],
      ["2026-10-29", "2026-10-28T00:00:00.000Z", 75],
      ["2026-10-30", "2026-10-29T00:00:00.000Z", 150],
      ["2026-10-31", "2026-10-30T00:00:00.000Z", 96],
      ["2026-11-01", "2026-10-31T00:00:00.000Z", 40],
    ]);
    // Each sync stores its month to date, so a day row from the 29th to the 31st lies inside the
    // month row beside it. The sync on the 1st reads October again for late usage and states its
    // final total on the 31st, in place of that day's last live reading, and November's month to
    // date on the 1st: each month keeps its own row.
    expect(
      store.snapshots
        .filter((row) => row.metric_key === "github.spend.actions")
        .map((row) => [row.snapshot_date, row.period_start, row.retrieved_at])
        .sort(),
    ).toEqual([
      ["2026-10-29", "2026-10-01T00:00:00.000Z", "2026-10-29T12:00:00.000Z"],
      ["2026-10-30", "2026-10-01T00:00:00.000Z", "2026-10-30T12:00:00.000Z"],
      ["2026-10-31", "2026-10-01T00:00:00.000Z", "2026-11-01T00:10:00.000Z"],
      ["2026-11-01", "2026-11-01T00:00:00.000Z", "2026-11-01T00:10:00.000Z"],
    ]);

    // Unusual day checks read a day row only where no month to date of its month is stored beside
    // it: the 27th, from before the first sync, and the 31st, stored on the 1st beside November's
    // month only, since October's final total is stored on the 31st (month rollover). The 28th to
    // the 30th are read through the month to date, as a day inside the month always was, so this
    // is not every stored day.
    const checked = checkedRows(await store.listAnomalySnapshots("ws-1", "2026-10-01", "2026-11-01"), [], githubAdapter.dailyTotals ?? []);
    expect(checked.filter((row) => row.metric_key === DAILY).map((row) => row.snapshot_date)).toEqual(["2026-10-28", "2026-11-01"]);
    expect(checked.filter((row) => row.metric_key === "github.spend.actions").map((row) => row.snapshot_date)).toEqual([
      "2026-10-29",
      "2026-10-30",
      "2026-10-31",
      "2026-11-01",
    ]);
  });
});

describe("sync: the previous month in a month's first 3 days (#732)", () => {
  type Bill = Readonly<{ actions: number; minutes: number; copilot: number }>;
  /**
   * The summary and AI credit answers for each month GitHub is asked for, from `bills` (keyed
   * `YYYY-MM`) as they stand at the call, so late usage can be added between syncs. No `/usage`
   * line items: these cases are about the months' totals.
   */
  const billingRoutes = (bills: Readonly<Record<string, Bill>>): Routes => {
    const billOf = (call: Call) => bills[`${call.url.searchParams.get("year")}-${call.url.searchParams.get("month")?.padStart(2, "0")}`];
    return {
      [`GET ${api(`${orgBilling}/usage/summary`)}`]: (call) => {
        const bill = billOf(call);
        return Response.json({
          ...billingSummary,
          usageItems:
            bill === undefined
              ? []
              : [{ ...billingSummary.usageItems[0], grossQuantity: bill.minutes, netQuantity: bill.minutes, grossAmount: bill.actions, netAmount: bill.actions }],
        });
      },
      [`GET ${api(`${orgBilling}/ai_credit/usage`)}`]: (call) => {
        const bill = billOf(call);
        return Response.json({
          ...aiCreditUsage,
          usageItems:
            bill === undefined
              ? []
              : [{ ...aiCreditUsage.usageItems[0], grossQuantity: bill.copilot * 100, netQuantity: bill.copilot * 100, grossAmount: bill.copilot, netAmount: bill.copilot }],
        });
      },
      [`GET ${api(`${orgBilling}/premium_request/usage`)}`]: json({ usageItems: [] }),
      [`GET ${api(`${orgBilling}/usage`)}`]: json({ usageItems: [] }),
    };
  };

  it("stores the previous month's readings on its last day, beside this month's, and late usage changes them until the 3rd (boundary: month rollover)", async () => {
    const store = new MemoryJobStore(() => NOW);
    const connection = { id: "conn-1", workspace_id: "ws-1" };
    const account = {
      id: "acct-row-1",
      external_id: ACCOUNT_ID,
      display_name: "example-org",
      sync_cursor: null,
      first_synced_at: "2026-09-01T09:00:00.000Z",
      events_covered_from: null,
      last_error_code: null,
    };
    const bills: Record<string, Bill> = { "2026-10": { actions: 30, minutes: 3_750, copilot: 1 } };
    const syncAndStore = async (at: string) => {
      const syncedAt = new Date(at);
      const result = await githubAdapter.sync(syncInput(), harness(billingRoutes(bills), { now: syncedAt }).ctx);
      // Validated as the sync runner validates a later sync: no backfillFrom.
      const validated = validateAdapterMetrics("github", result.metrics);
      if (!validated.ok) throw new Error(JSON.stringify(validated.issues));
      await ingestSyncResult({ store, provider: "github", connection, account, metrics: validated.items, events: [], cursor: undefined, syncedAt });
    };
    // Every stored row, as the dashboard and the jobs read them back.
    const rows = () => store.listSnapshotsBetween(connection.workspace_id, "2026-10-01", "2026-11-30");
    /** Each stored row of `key`: its day, its period's first day, its amount or value, and when it was read. */
    const stored = async (key: string) =>
      (await rows())
        .filter((row) => row.metric_key === key)
        .map((row) => [row.snapshot_date, row.period_start?.slice(0, 10), row.amount_minor ?? row.value, row.retrieved_at])
        .sort();
    const counted = async (at: string) =>
      spendToCount(countedSnapshots(await rows(), githubAdapter.projectedSpend ?? []), new Date(at))
        .map((row) => [row.metric_key, row.amount_minor])
        .sort();

    await syncAndStore("2026-10-31T22:00:00.000Z");
    // GitHub bills October's late usage after midnight, as November begins.
    bills["2026-10"] = { actions: 32.5, minutes: 4_062.5, copilot: 1.5 };
    bills["2026-11"] = { actions: 0.1, minutes: 12.5, copilot: 0.25 };
    await syncAndStore("2026-11-01T00:10:00.000Z");
    // The dashboard's spend is November's alone: October's final total is not its current period.
    expect(await counted("2026-11-01T00:10:00.000Z")).toEqual([
      ["github.spend.actions", 10],
      ["github.spend.copilot", 25],
    ]);
    bills["2026-10"] = { actions: 33, minutes: 4_125, copilot: 1.5 };
    bills["2026-11"] = { actions: 1.2, minutes: 150, copilot: 0.5 };
    await syncAndStore("2026-11-02T12:00:00.000Z");
    // From the 4th, October is no longer read, so what GitHub bills for it after the 3rd is not stored.
    bills["2026-10"] = { actions: 40, minutes: 5_000, copilot: 2 };
    bills["2026-11"] = { actions: 2.4, minutes: 300, copilot: 0.75 };
    await syncAndStore("2026-11-04T00:10:00.000Z");

    // October's final total replaced the 31st's live reading; each day of November keeps its own.
    expect(await stored("github.spend.actions")).toEqual([
      ["2026-10-31", "2026-10-01", 3_300, "2026-11-02T12:00:00.000Z"],
      ["2026-11-01", "2026-11-01", 10, "2026-11-01T00:10:00.000Z"],
      ["2026-11-02", "2026-11-01", 120, "2026-11-02T12:00:00.000Z"],
      ["2026-11-04", "2026-11-01", 240, "2026-11-04T00:10:00.000Z"],
    ]);
    // So did October's SKU, usage, and Copilot readings.
    const october31 = async (key: string) => (await stored(key)).find(([date]) => date === "2026-10-31");
    expect(
      await Promise.all(["github.spend.actions.actions_linux", "github.usage.actions.minutes", "github.spend.copilot", "github.usage.copilot.credits"].map(october31)),
    ).toEqual([
      ["2026-10-31", "2026-10-01", 3_300, "2026-11-02T12:00:00.000Z"],
      ["2026-10-31", "2026-10-01", 4_125, "2026-11-02T12:00:00.000Z"],
      ["2026-10-31", "2026-10-01", 150, "2026-11-02T12:00:00.000Z"],
      ["2026-10-31", "2026-10-01", 150, "2026-11-02T12:00:00.000Z"],
    ]);
    expect(await counted("2026-11-04T00:10:00.000Z")).toEqual([
      ["github.spend.actions", 240],
      ["github.spend.copilot", 75],
    ]);

    const now = new Date("2026-11-04T00:10:00.000Z");
    const actions = (trendRows: readonly TrendRow[], granularity: TrendGranularity) =>
      buildTrends(trendRows, [{ id: connection.id, provider: "github", granted_scopes: [] }], granularity, now)
        .find((series) => series.metricKey === "github.spend.actions")
        ?.points.map((point) => [point.bucket, point.value]);
    // The daily trend plots October's final total on its last day, and November's from the 1st.
    const daily = await rows();
    expect(actions(daily, "daily")?.slice(-5)).toEqual([
      ["2026-10-31", 3_300],
      ["2026-11-01", 10],
      ["2026-11-02", 120],
      ["2026-11-03", null],
      ["2026-11-04", 240],
    ]);
    // The monthly read returns each account and metric's latest row of a month, as
    // `usage_snapshot_monthly_latest` does without daily amounts: October's is its final total.
    const latestOfMonth = new Map<string, TrendRow>();
    for (const row of daily) {
      const key = `${row.external_account_id} ${row.metric_key} ${row.snapshot_date.slice(0, 7)}`;
      const kept = latestOfMonth.get(key);
      if (kept === undefined || row.snapshot_date > kept.snapshot_date) latestOfMonth.set(key, row);
    }
    expect(actions([...latestOfMonth.values()], "monthly")?.slice(-2)).toEqual([
      ["2026-10", 3_300],
      ["2026-11", 240],
    ]);
  });
});

describe("sync: a first sync's past days of spend", () => {
  // NOW is 2026-10-31T12:00Z, so the first sync reaches back to 2026-08-30: August, September, and October.
  const BACKFILL_FROM = backfillFrom(NOW);
  const usageRoute = `GET ${api(`${orgBilling}/usage`)}`;
  const summaryRoute = `GET ${api(`${orgBilling}/usage/summary`)}`;
  const noCopilot: Routes = {
    [`GET ${api(`${orgBilling}/ai_credit/usage`)}`]: json({ ...aiCreditUsage, usageItems: [] }),
    [`GET ${api(`${orgBilling}/premium_request/usage`)}`]: json({ ...premiumRequestUsage, usageItems: [] }),
  };
  // A `/usage` line item as GitHub's reference shapes it (billing-usage.json), with a synthetic product, date, and amount.
  const usageItem = (product: string, date: string, netAmount: number) => ({
    ...billingUsage.usageItems[0],
    product,
    sku: `${product} SKU`,
    date,
    grossAmount: netAmount,
    discountAmount: 0,
    netAmount,
  });
  // A summary row (billing-usage-summary.json) holding `product`'s month.
  const summaryOf = (...rows: readonly (readonly [string, number])[]) =>
    json({
      ...billingSummary,
      usageItems: rows.map(([product, netAmount]) => ({ ...billingSummary.usageItems[0], product, sku: `${product} SKU`, grossAmount: netAmount, netAmount })),
    });
  // `/usage` answers the requested month with that month's items only, as GitHub's reference describes.
  const usageByMonth = (items: readonly Readonly<{ date: string }>[]) => (call: Call) =>
    Response.json({
      usageItems: items.filter((entry) => entry.date.slice(0, 7) === `${call.url.searchParams.get("year")}-${call.url.searchParams.get("month")?.padStart(2, "0")}`),
    });
  const monthsRead = (calls: readonly Call[]) => calls.map((call) => `${call.url.searchParams.get("year")}-${call.url.searchParams.get("month")}`);
  /** Every UTC date from `from` up to, not including, `to`. */
  const datesUntil = (from: string, to: string) => {
    const dates: string[] = [];
    for (let date = from; date < to; date = addUtcDays(date, 1)) dates.push(date);
    return dates;
  };
  const pastDays = (metrics: readonly AdapterMetric[], metricKey: string) =>
    Object.fromEntries(
      metrics.flatMap((entry) => (entry.metricKey === metricKey && entry.forDate !== undefined && "amountMinor" in entry ? [[entry.forDate, entry.amountMinor]] : [])),
    );
  const liveOf = (metrics: readonly AdapterMetric[], metricKey: string) => metrics.filter((entry) => entry.metricKey === metricKey && entry.forDate === undefined);
  const october = { type: "period", start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-11-01T00:00:00Z") };
  const november = { type: "period", start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z") };

  // A dollar of Actions every day, two so far today; Packages on two September days only; Copilot
  // every day, all of it inside the included AI credits, so it bills nothing.
  const threeMonths = [
    ...datesUntil(BACKFILL_FROM, "2026-11-01").map((date) => usageItem("Actions", date, date === "2026-10-31" ? 2 : 1)),
    usageItem("Packages", "2026-09-10", 0.5),
    usageItem("Packages", "2026-09-20", 0.5),
    ...datesUntil(BACKFILL_FROM, "2026-11-01").map((date) => ({ ...usageItem("Copilot", date, 0), grossAmount: 3, discountAmount: 3 })),
  ];
  const octoberSummary = summaryOf(["Actions", 32]);
  const copilotIncluded: Routes = {
    [`GET ${api(`${orgBilling}/ai_credit/usage`)}`]: json({
      ...aiCreditUsage,
      usageItems: aiCreditUsage.usageItems.map((row) => ({ ...row, discountQuantity: row.grossQuantity, discountAmount: row.grossAmount, netQuantity: 0, netAmount: 0 })),
    }),
  };

  it("reads /usage once for each month the 62 days touch and states each product's spend for each day before today", async () => {
    const routes = { [usageRoute]: usageByMonth(threeMonths), [summaryRoute]: octoberSummary, ...copilotIncluded };
    const { ctx, callsTo } = harness(routes);
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/usage`)))).toEqual(["2026-8", "2026-9", "2026-10"]);
    // The summary and Copilot reads cover this month only, as on any sync.
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/usage/summary`)))).toEqual(["2026-10"]);
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/ai_credit/usage`)))).toEqual(["2026-10"]);

    const actionsDays = pastDays(result.metrics, "github.spend.actions");
    expect(Object.keys(actionsDays)).toEqual(datesUntil(BACKFILL_FROM, "2026-10-31"));
    expect(Object.keys(actionsDays)).toHaveLength(62);
    expect(new Set(Object.values(actionsDays))).toEqual(new Set([100]));
    // Packages billed on two September days; every other day is a day it billed nothing, stated as 0.
    expect(pastDays(result.metrics, "github.spend.packages")).toEqual(
      Object.fromEntries(datesUntil(BACKFILL_FROM, "2026-10-31").map((date) => [date, date === "2026-09-10" || date === "2026-09-20" ? 50 : 0])),
    );
    for (const entry of result.metrics.filter((candidate) => candidate.forDate !== undefined && candidate.metricKey.startsWith("github.spend."))) {
      const start = new Date(`${entry.forDate ?? ""}T00:00:00Z`);
      expect(entry).toMatchObject({
        kind: "verified_spend",
        currency: "USD",
        label: entry.metricKey === "github.spend.actions" ? "GitHub Actions spend for one day" : "GitHub Packages spend for one day",
        retrievedAt: NOW,
        provenance: { source: "provider_api", endpoint: "/organizations/{org}/settings/billing/usage" },
        timeframe: { type: "period", start, end: new Date(start.getTime() + 86_400_000) },
      });
    }
    // Copilot's month comes from the AI credit report, which has no days: none are stated from `/usage`.
    expect(pastDays(result.metrics, "github.spend.copilot")).toEqual({});
    expect(liveOf(result.metrics, "github.spend.copilot")).toEqual([expect.objectContaining({ amountMinor: 0 })]);

    // Packages billed nothing this month, so its days get a running total of 0; Actions keeps the summary's.
    expect(liveOf(result.metrics, "github.spend.packages")).toEqual([
      expect.objectContaining({ amountMinor: 0, timeframe: october, retrievedAt: NOW, label: "GitHub Packages spend" }),
    ]);
    expect(liveOf(result.metrics, "github.spend.actions")).toEqual([expect.objectContaining({ amountMinor: 3200, timeframe: october })]);
    // The dashboard's current spend is what a later sync shows.
    const later = await githubAdapter.sync(syncInput(), harness(routes).ctx);
    expect(dashboardSpendAfterSync(githubAdapter, result.metrics, NOW)).toEqual(dashboardSpendAfterSync(githubAdapter, later.metrics, NOW));
  });

  it("reads only the months monthsToSync gives on a later sync, and states no daily amount (no backfillFrom)", async () => {
    const { ctx, callsTo } = harness({ [usageRoute]: usageByMonth(threeMonths), [summaryRoute]: octoberSummary });
    const result = await githubAdapter.sync(syncInput(), ctx);

    expect(monthsRead(callsTo("GET", api(`${orgBilling}/usage`)))).toEqual(["2026-10"]);
    expect(result.metrics.filter((entry) => entry.forDate !== undefined && entry.metricKey.startsWith("github.spend."))).toEqual([]);
    expect(liveOf(result.metrics, "github.spend.packages")).toEqual([]);
    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result)).toEqual([]);
  });

  it("leaves out and logs a product's day with a net credit, and a product whose month is a net credit, and still syncs (boundary: credits)", async () => {
    const items = [
      ...datesUntil("2026-10-01", "2026-10-31").map((date) => usageItem("Actions", date, 1)),
      // 1.00 billed and a 1.50 credit on the 15th: a net credit of 0.50.
      usageItem("Actions", "2026-10-15", -1.5),
      usageItem("Codespaces", "2026-10-05", 4),
    ];
    const { ctx, warnings } = harness({ [usageRoute]: usageByMonth(items), [summaryRoute]: summaryOf(["Actions", 28.5], ["Codespaces", -6]) });
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    const actionsDays = pastDays(result.metrics, "github.spend.actions");
    // August and September billed no Actions, so their days are 0; the credit day is left out.
    expect(Object.keys(actionsDays)).toEqual(datesUntil(BACKFILL_FROM, "2026-10-31").filter((date) => date !== "2026-10-15"));
    expect(actionsDays["2026-09-30"]).toBe(0);
    expect(actionsDays["2026-10-14"]).toBe(100);
    // Codespaces' month is a credit, so it has no month to date and none of its days.
    expect(result.metrics.filter((entry) => entry.metricKey === "github.spend.codespaces")).toEqual([]);
    expect(warnings).toEqual(expect.arrayContaining(["github.billing.negative_net_spend", "github.billing.past_days_without_month_to_date"]));
  });

  it("states the previous month's days, not its product totals, on a first sync in a month's first days, and its final totals on a later sync (boundary: month rollover)", async () => {
    const at = new Date("2026-11-02T08:00:00Z");
    const from = backfillFrom(at);
    const items = datesUntil(from, "2026-11-03").map((date) => usageItem("Actions", date, 1));
    // October as GitHub reports it: 31 days at $1.00, until it bills $0.50 more late.
    let octoberActions = 31;
    const routes: Routes = {
      [usageRoute]: usageByMonth(items),
      [summaryRoute]: (call) => (call.url.searchParams.get("month") === "10" ? summaryOf(["Actions", octoberActions]) : summaryOf(["Actions", 2]))(call),
      ...noCopilot,
    };
    const { ctx, callsTo } = harness(routes, { now: at });
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: from }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: from })).toEqual([]);
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/usage`)))).toEqual(["2026-9", "2026-10", "2026-11"]);
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/usage/summary`)))).toEqual(["2026-10", "2026-11"]);
    // October's product total would share the 31st with that day's daily amount; its days stand for it instead.
    expect(liveOf(result.metrics, "github.spend.actions")).toEqual([expect.objectContaining({ amountMinor: 200, timeframe: november })]);
    expect(pastDays(result.metrics, "github.spend.actions")["2026-10-31"]).toBe(100);
    expect(result.metrics.filter((entry) => entry.metricKey === "github.spend.actions").map((entry) => entry.timeframe)).not.toContainEqual(october);
    // Its per SKU reading is October's final one, stated on its last day.
    expect(liveOf(result.metrics, "github.spend.actions.actions_sku").map((entry) => entry.timeframe)).toEqual([november]);
    expect(pastDays(result.metrics, "github.spend.actions.actions_sku")).toEqual({ "2026-10-31": 3_100 });

    const store = new MemoryJobStore(() => at);
    const ingest = async (metrics: readonly AdapterMetric[], syncedAt: Date, firstSyncedAt: string | null) =>
      ingestSyncResult({
        store,
        provider: "github",
        connection: { id: "conn-1", workspace_id: "ws-1" },
        account: { id: "acct-row-1", external_id: ACCOUNT_ID, display_name: "example-org", sync_cursor: null, first_synced_at: firstSyncedAt, events_covered_from: null, last_error_code: null },
        metrics,
        events: [],
        cursor: undefined,
        syncedAt,
      });
    await ingest(result.metrics, at, null);
    // Every stored row, as the dashboard and the jobs read them back.
    const rows = () => store.listSnapshotsBetween("ws-1", from, "2026-11-30");
    const stored = async () =>
      (await rows())
        .filter((row) => row.metric_key === "github.spend.actions")
        .sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date))
        .map((row) => [row.snapshot_date, row.period_start, row.amount_minor] as const);
    expect((await stored()).filter(([date]) => date !== "2026-11-02")).toEqual(datesUntil(from, "2026-11-02").map((date) => [date, `${date}T00:00:00.000Z`, 100]));
    expect((await stored()).filter(([date]) => date === "2026-11-02")).toEqual([["2026-11-02", "2026-11-01T00:00:00.000Z", 200]]);

    // A later sync in November's first 3 days states October's final total on the 31st, in place of
    // that day's daily amount, with what GitHub billed late.
    octoberActions = 31.5;
    const laterAt = new Date("2026-11-03T08:00:00Z");
    const later = await githubAdapter.sync(syncInput(), harness(routes, { now: laterAt }).ctx);
    const validated = validateAdapterMetrics("github", later.metrics);
    if (!validated.ok) throw new Error(JSON.stringify(validated.issues));
    await ingest(validated.items, laterAt, at.toISOString());
    expect((await stored()).filter(([date]) => date >= "2026-10-30")).toEqual([
      ["2026-10-30", "2026-10-30T00:00:00.000Z", 100],
      ["2026-10-31", "2026-10-01T00:00:00.000Z", 3_150],
      ["2026-11-01", "2026-11-01T00:00:00.000Z", 100],
      ["2026-11-02", "2026-11-01T00:00:00.000Z", 200],
      ["2026-11-03", "2026-11-01T00:00:00.000Z", 200],
    ]);
    // The daily trend reads the 31st as October's month to date: its days, then the late usage.
    const daily = buildTrends(await rows(), [{ id: "conn-1", provider: "github", granted_scopes: [] }], "daily", laterAt).find(
      (series) => series.metricKey === "github.spend.actions",
    );
    expect(daily?.points.filter((point) => point.bucket >= "2026-10-30" && point.bucket <= "2026-11-01").map((point) => point.value)).toEqual([3_000, 3_150, 100]);

    // The monthly read (`usage_snapshot_monthly_latest`, its case pinned in
    // supabase/tests/database/24b_finished_month_monthly_latest.test.sql) returns two rows for
    // October: the month to date the daily amounts of the 1st to the 30th make, and the final total
    // on the 31st. The monthly trend plots the final total, the newer of the two, in either order.
    const actionsRows = (await rows()).filter((row) => row.metric_key === "github.spend.actions");
    const octoberDays = actionsRows.filter((row) => row.snapshot_date >= "2026-10-01" && row.snapshot_date < "2026-10-31");
    const thirtieth = octoberDays.find((row) => row.snapshot_date === "2026-10-30");
    const finalTotal = actionsRows.find((row) => row.snapshot_date === "2026-10-31");
    if (thirtieth === undefined || finalTotal === undefined) throw new Error("October's rows are missing");
    const octoberToDate = {
      ...thirtieth,
      period_start: "2026-10-01T00:00:00.000Z",
      amount_minor: octoberDays.reduce((sum, row) => sum + (row.amount_minor ?? 0), 0),
    };
    for (const monthRows of [
      [finalTotal, octoberToDate],
      [octoberToDate, finalTotal],
    ]) {
      const monthly = buildTrends(monthRows, [{ id: "conn-1", provider: "github", granted_scopes: [] }], "monthly", laterAt).find(
        (series) => series.metricKey === "github.spend.actions",
      );
      expect(monthly?.points.find((point) => point.bucket === "2026-10")?.value).toBe(3_150);
    }
  });

  it("states the previous month's product totals on its last day when Copilot billed before this month and no day is stated (boundary: month rollover with Copilot)", async () => {
    const at = new Date("2026-11-02T08:00:00Z");
    const from = backfillFrom(at);
    const items = [...datesUntil(from, "2026-11-03").map((date) => usageItem("Actions", date, 1)), usageItem("Copilot", "2026-10-10", 3)];
    const { ctx, warnings } = harness(
      {
        [usageRoute]: usageByMonth(items),
        // Packages billed in October and not yet in November.
        [summaryRoute]: (call) => (call.url.searchParams.get("month") === "10" ? summaryOf(["Actions", 31], ["Packages", 4]) : summaryOf(["Actions", 2]))(call),
        ...noCopilot,
      },
      { now: at },
    );
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: from }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: from })).toEqual([]);
    expect(warnings).toContain("github.billing.past_days_skipped_for_copilot");
    // No daily amount: the only past days of spend are October's final totals, on its last day.
    expect(
      result.metrics.filter((entry) => entry.forDate !== undefined && entry.metricKey.startsWith("github.spend.")).map((entry) => [entry.metricKey, entry.forDate, entry.timeframe]),
    ).toEqual([
      ["github.spend.actions.actions_sku", "2026-10-31", october],
      ["github.spend.packages.packages_sku", "2026-10-31", october],
      ["github.spend.actions", "2026-10-31", october],
      ["github.spend.packages", "2026-10-31", october],
    ]);
    expect(pastDays(result.metrics, "github.spend.actions")).toEqual({ "2026-10-31": 3_100 });
    expect(pastDays(result.metrics, "github.spend.packages")).toEqual({ "2026-10-31": 400 });
    expect(liveOf(result.metrics, "github.spend.actions")).toEqual([expect.objectContaining({ amountMinor: 200, timeframe: november })]);
    expect(liveOf(result.metrics, "github.spend.packages")).toEqual([]);

    // Each month keeps its own row: October's on its last day, November's on the day it was read.
    const store = new MemoryJobStore(() => at);
    await ingestSyncResult({
      store,
      provider: "github",
      connection: { id: "conn-1", workspace_id: "ws-1" },
      account: { id: "acct-row-1", external_id: ACCOUNT_ID, display_name: "example-org", sync_cursor: null, first_synced_at: null, events_covered_from: null, last_error_code: null },
      metrics: result.metrics,
      events: [],
      cursor: undefined,
      syncedAt: at,
    });
    const stored = (key: string) =>
      store.snapshots
        .filter((row) => row.metric_key === key)
        .map((row) => [row.snapshot_date, row.period_start, row.amount_minor])
        .sort();
    expect(stored("github.spend.actions")).toEqual([
      ["2026-10-31", "2026-10-01T00:00:00.000Z", 3_100],
      ["2026-11-02", "2026-11-01T00:00:00.000Z", 200],
    ]);
    expect(stored("github.spend.packages")).toEqual([["2026-10-31", "2026-10-01T00:00:00.000Z", 400]]);
  });

  it("counts the previous month's last day beside Copilot's final total on a first sync in a month's first days (boundary: month rollover with a Copilot report)", async () => {
    // Connected on 2026-11-02: Actions at $1.00 a day, and an AI credit report whose Copilot use is
    // all inside the included credits, with no Copilot `/usage` line item. So each product's daily
    // amount holds October's 31st, and Copilot's final total for October shares that day.
    const at = new Date("2026-11-02T08:00:00Z");
    const from = backfillFrom(at);
    const routes: Routes = {
      [usageRoute]: usageByMonth(datesUntil(from, "2026-11-03").map((date) => usageItem("Actions", date, 1))),
      [summaryRoute]: (call) => (call.url.searchParams.get("month") === "10" ? summaryOf(["Actions", 31]) : summaryOf(["Actions", 2]))(call),
      ...copilotIncluded,
    };
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: from }, harness(routes, { now: at }).ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: from })).toEqual([]);
    expect(pastDays(result.metrics, "github.spend.actions")["2026-10-31"]).toBe(100);
    expect(pastDays(result.metrics, "github.spend.copilot")).toEqual({ "2026-10-31": 0 });

    const connection: ConnectionInput = {
      id: "c-github",
      provider: "github",
      display_name: "GitHub",
      status: "active",
      last_synced_at: at.toISOString(),
      last_sync_requested_at: null,
      poll_interval_seconds: githubAdapter.pollIntervalSeconds,
      granted_scopes: [...githubAdapter.oauth.scopes],
    };
    const snapshots = result.metrics.map((entry) => toSnapshotRow(entry, { id: connection.id, workspace_id: "w1" }, { id: ACCOUNT_ID }));
    // October against September, both whole: every day at $1.00, and Copilot's $0.00 in October.
    const october = buildHeadline({
      snapshots,
      connections: [connection],
      events: { current: [], previous: [], firstReadings: new Map([[connection.id, "2026-11-02"]]), eventsFrom: new Map([[connection.id, "2026-11-02"]]) },
      eventTypes: headlineEventTypes(declaredEventTypes, declaredSignupDailyTotals),
      projectedSpend: declaredProjectedSpend,
      revenueProviders: revenueProviderIds,
      spendProviders: spendProviderIds,
      windows: { kind: "month", complete: true, current: { start: "2026-10-01", end: "2026-10-31" }, previous: { start: "2026-09-01", end: "2026-09-30" } },
    }).spend;
    expect(october).toMatchObject({ included: ["GitHub"], unavailable: [], comparisonGap: null });
    expect(october.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 3_100,
      comparison: { status: "change", direction: "up", previous: 3_000 },
    });
    // The unusual day checks read Actions' 31st from its daily amount too.
    expect(
      checkedRows(snapshots, githubAdapter.projectedSpend ?? [], githubAdapter.dailyTotals ?? [])
        .filter((row) => row.snapshot_date === "2026-10-31" && row.kind === "verified_spend")
        .map((row) => row.metric_key)
        .sort(),
    ).toEqual(["github.spend.actions", "github.spend.copilot"]);
  });

  it("decides the past days against the day the month to date was read when the sync crosses 00:00 UTC (boundary: midnight)", async () => {
    let clock = new Date("2026-10-31T23:59:59Z");
    const from = backfillFrom(clock);
    const read = usageByMonth(datesUntil(from, "2026-11-01").map((date) => usageItem("Actions", date, 1)));
    const { ctx } = harness({
      [summaryRoute]: summaryOf(["Actions", 31]),
      // October's `/usage` is read after its summary, once the clock has passed midnight.
      [usageRoute]: (call) => {
        if (call.url.searchParams.get("month") === "10") clock = new Date("2026-11-01T00:00:01Z");
        return read(call);
      },
    });
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: from }, { ...ctx, now: () => clock });

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: from })).toEqual([]);
    expect(Object.keys(pastDays(result.metrics, "github.spend.actions")).at(-1)).toBe("2026-10-30");
    // October's summary is read before 00:00 and its AI credit report after, so Copilot is stated as a finished month on its last day.
    expect(result.metrics.filter((entry) => entry.metricKey === "github.spend.copilot").map((entry) => [entry.forDate, entry.timeframe])).toEqual([
      ["2026-10-31", october],
    ]);
  });

  // A sync that begins on October's last day and reads October's summary after 00:00 UTC: October
  // has ended by then, and the summary answers for November from the 1st.
  const crossingMonthEnd = (items: readonly Readonly<{ date: string }>[]) => {
    let clock = new Date("2026-10-31T23:59:59Z");
    const { ctx, callsTo } = harness({
      [summaryRoute]: (call) => {
        if (call.url.searchParams.get("month") !== "10") return summaryOf()(call);
        clock = new Date("2026-11-01T00:00:01Z");
        return summaryOf(["Actions", 31])(call);
      },
      [usageRoute]: usageByMonth(items),
    });
    return { ctx: { ...ctx, now: () => clock }, callsTo };
  };

  it("reads the new month too when the month to date is read after its month ended (boundary: month end)", async () => {
    const from = backfillFrom(new Date("2026-10-31T23:59:59Z"));
    const { ctx, callsTo } = crossingMonthEnd(datesUntil(from, "2026-11-01").map((date) => usageItem("Actions", date, 1)));
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: from }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: from })).toEqual([]);
    // October is read as a finished month and November as this month, as a sync begun after 00:00 reads them.
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/usage/summary`)))).toEqual(["2026-10", "2026-11"]);
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/usage`)))).toEqual(["2026-8", "2026-9", "2026-10", "2026-11"]);
    expect(monthsRead(callsTo("GET", api(`${orgBilling}/ai_credit/usage`)))).toEqual(["2026-10", "2026-11"]);
    // Every day to October's last belongs to November's month to date, which has billed nothing yet.
    expect(Object.keys(pastDays(result.metrics, "github.spend.actions"))).toEqual(datesUntil(from, "2026-11-01"));
    expect(liveOf(result.metrics, "github.spend.actions")).toEqual([expect.objectContaining({ amountMinor: 0, timeframe: november })]);
    // October's per SKU and Copilot readings are its final ones, stated on its last day.
    expect(pastDays(result.metrics, "github.spend.actions.actions_sku")).toEqual({ "2026-10-31": 3_100 });
    expect(result.metrics.filter((entry) => entry.metricKey === "github.spend.copilot").map((entry) => [entry.forDate, entry.timeframe])).toEqual([
      ["2026-10-31", october],
      [undefined, november],
    ]);
  });

  it("states the month read after it ended as a finished month on a later sync too (boundary: month end, later sync)", async () => {
    const { ctx } = crossingMonthEnd([]);
    const result = await githubAdapter.sync(syncInput(), ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result)).toEqual([]);
    // October's total replaces the row its last live reading stored on the 31st; November's starts on the 1st.
    expect(pastDays(result.metrics, "github.spend.actions")).toEqual({ "2026-10-31": 3_100 });
    expect(liveOf(result.metrics, "github.spend.actions")).toEqual([]);
  });

  it("states the other months' days when GitHub refuses an earlier month, without a partial error (boundary: refused month)", async () => {
    const read = usageByMonth(datesUntil(BACKFILL_FROM, "2026-11-01").map((date) => usageItem("Actions", date, date === "2026-10-31" ? 2 : 1)));
    const { ctx, warnings } = harness({
      [usageRoute]: (call) => (call.url.searchParams.get("month") === "9" ? json({ message: "Not Found" }, { status: 404 })(call) : read(call)),
      [summaryRoute]: octoberSummary,
      ...noCopilot,
    });
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(result.partialErrors).toBeUndefined();
    expect(warnings).toContain("github.billing.past_month_unavailable");
    // GitHub did not answer for September, so none of its days is stated, not even as 0.
    expect(Object.keys(pastDays(result.metrics, "github.spend.actions"))).toEqual([
      ...datesUntil(BACKFILL_FROM, "2026-09-01"),
      ...datesUntil("2026-10-01", "2026-10-31"),
    ]);
  });

  it("reads a month of more line items than a call can take as arguments (boundary: large organization)", async () => {
    // 150,000 line items in October, 5,000 a day of one cent each: more than `push(...items)` survives.
    const items = datesUntil("2026-10-01", "2026-10-31").flatMap((date) => Array.from({ length: 5_000 }, () => ({ date, product: "Actions", netAmount: 0.01 })));
    const template = usageItem("Actions", "2026-10-01", 0.01);
    const { ctx } = harness({
      [usageRoute]: (call) =>
        Response.json({
          usageItems:
            call.url.searchParams.get("month") === "10" ? items.map((item) => ({ ...template, ...item, grossAmount: item.netAmount })) : [],
        }),
      [summaryRoute]: summaryOf(["Actions", 1_500]),
      ...noCopilot,
    });
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    const actionsDays = pastDays(result.metrics, "github.spend.actions");
    expect(Object.keys(actionsDays)).toHaveLength(62);
    expect(actionsDays["2026-10-30"]).toBe(5_000);
  });

  it("names a spike on a backfilled day once, not again from the same day's daily spend (boundary: two series, one day)", async () => {
    // A 20 dollar day on the 20th among one dollar days.
    const items = datesUntil(BACKFILL_FROM, "2026-11-01").map((date) => usageItem("Actions", date, date === "2026-10-20" ? 20 : 1));
    const result = await githubAdapter.sync(
      { ...syncInput(), backfillFrom: BACKFILL_FROM },
      harness({ [usageRoute]: usageByMonth(items), [summaryRoute]: summaryOf(["Actions", 50]), ...noCopilot }).ctx,
    );
    const validated = validateAdapterMetrics("github", result.metrics, { backfillFrom: BACKFILL_FROM });
    if (!validated.ok) throw new Error(JSON.stringify(validated.issues));
    const store = new MemoryJobStore(() => NOW);
    await ingestSyncResult({
      store,
      provider: "github",
      connection: { id: "conn-1", workspace_id: "ws-1" },
      account: { id: "acct-row-1", external_id: ACCOUNT_ID, display_name: "example-org", sync_cursor: null, first_synced_at: null, events_covered_from: null, last_error_code: null },
      metrics: validated.items,
      events: [],
      cursor: undefined,
      syncedAt: NOW,
    });
    const rows = await store.listAnomalySnapshots("ws-1", "2026-09-01", "2026-10-31");
    // Both series hold the 20th: the daily amount stored on it, and the daily spend stored on the 21st.
    expect(rows.filter((row) => row.snapshot_date === "2026-10-21").map((row) => row.metric_key).sort()).toEqual(["github.daily_spend.actions", "github.spend.actions"]);
    const flagged = (date: string) =>
      findAnomalies({
        date,
        rows,
        connections: [{ id: "conn-1", provider: "github" }],
        mutes: [],
        projectedSpend: githubAdapter.projectedSpend ?? [],
        dailyTotals: githubAdapter.dailyTotals ?? [],
      }).map((anomaly) => [anomaly.date, anomaly.metricKey]);
    // The summary for the 20th checks the month to date's day; the next day's would check the daily
    // spend's 20th, which the daily amount already holds.
    expect([...flagged("2026-10-20"), ...flagged("2026-10-21")]).toEqual([["2026-10-20", "github.spend.actions"]]);
  });

  /** The headline strip's spend card after a first sync of `items`, with the AI credit and premium request answers in `copilot`. */
  async function headlineSpendAfter(items: readonly Readonly<{ date: string }>[], copilot: Routes, kind: HeadlineWindowKind, summary: Handler = octoberSummary) {
    const connection: ConnectionInput = {
      id: "c-github",
      provider: "github",
      display_name: "GitHub",
      status: "active",
      last_synced_at: NOW.toISOString(),
      last_sync_requested_at: null,
      poll_interval_seconds: githubAdapter.pollIntervalSeconds,
      granted_scopes: [...githubAdapter.oauth.scopes],
    };
    const routes = { [usageRoute]: usageByMonth(items), [summaryRoute]: summary, ...copilot };
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, harness(routes).ctx);
    return buildHeadline({
      snapshots: result.metrics.map((entry) => toSnapshotRow(entry, { id: connection.id, workspace_id: "w1" }, { id: ACCOUNT_ID })),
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
  }
  const actionsDaily = datesUntil(BACKFILL_FROM, "2026-11-01").map((date) => usageItem("Actions", date, date === "2026-10-31" ? 2 : 1));

  it("compares spend on the week and month views on the day the account connects", async () => {
    // Saturday: Monday 2026-10-26 to today against 2026-10-19 to 2026-10-24.
    const week = await headlineSpendAfter(actionsDaily, noCopilot, "week");
    expect(week.comparisonGap).toBeNull();
    expect(week.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 700,
      comparison: { status: "change", direction: "up", previous: 600 },
    });
    // October so far against the whole of September.
    const month = await headlineSpendAfter(actionsDaily, noCopilot, "month");
    expect(month.comparisonGap).toBeNull();
    expect(month.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 3_200,
      comparison: { status: "change", direction: "up", previous: 3_000 },
    });
  });

  it("compares spend on the day the account connects when products bill on some days only (boundary: quiet days)", async () => {
    // Actions on weekdays only, 3.00 on Friday 2026-10-30, and Packages on one September day.
    const weekday = (date: string) => ![0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
    const items = [
      ...datesUntil(BACKFILL_FROM, "2026-11-01")
        .filter(weekday)
        .map((date) => usageItem("Actions", date, date === "2026-10-30" ? 3 : 1)),
      usageItem("Packages", "2026-09-10", 0.5),
    ];
    // October's 22 weekdays: 21 at 1.00 and the 30th at 3.00.
    const summary = summaryOf(["Actions", 24]);
    // Monday 2026-10-26 to today against 2026-10-19 to 2026-10-24: five weekdays each.
    const week = await headlineSpendAfter(items, noCopilot, "week", summary);
    expect(week.comparisonGap).toBeNull();
    expect(week.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 700,
      comparison: { status: "change", direction: "up", previous: 500 },
    });
    // October so far against September's 22 weekdays and its Packages day.
    const month = await headlineSpendAfter(items, noCopilot, "month", summary);
    expect(month.comparisonGap).toBeNull();
    expect(month.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 2_400,
      comparison: { status: "change", direction: "up", previous: 2_250 },
    });
  });

  it("states every product's days when Copilot billed only this month, and the week waits for Copilot's own days (boundary: Copilot this month)", async () => {
    // The AI credit report's 1.00 for October, and no Copilot line item before it.
    const { ctx } = harness({ [usageRoute]: usageByMonth(actionsDaily), [summaryRoute]: octoberSummary });
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, ctx);
    expect(Object.keys(pastDays(result.metrics, "github.spend.actions"))).toHaveLength(62);

    // Copilot's month to date spans every day since the 1st, so the week cannot be told until
    // Copilot has a reading of its own on the week's days.
    expect(await headlineSpendAfter(actionsDaily, {}, "week")).toMatchObject({ unavailable: ["GitHub"], lines: null });
    // The month holds Copilot's whole span, and September billed no Copilot.
    const month = await headlineSpendAfter(actionsDaily, {}, "month");
    expect(month.comparisonGap).toBeNull();
    expect(month.lines?.find((line) => line.currency === "USD")?.verified).toMatchObject({
      value: 3_300,
      comparison: { status: "change", direction: "up", previous: 3_000 },
    });
  });

  it("states no past day when Copilot billed before this month, so no earlier day leaves Copilot out (boundary: Copilot before this month)", async () => {
    const items = [...actionsDaily, usageItem("Copilot", "2026-09-15", 3)];
    const { ctx, warnings } = harness({ [usageRoute]: usageByMonth(items), [summaryRoute]: octoberSummary, ...noCopilot });
    const result = await githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: BACKFILL_FROM })).toEqual([]);
    expect(result.metrics.filter((entry) => entry.forDate !== undefined && entry.metricKey.startsWith("github.spend."))).toEqual([]);
    expect(warnings).toContain("github.billing.past_days_skipped_for_copilot");
    // As before past days: September has no reading, so the month compares from December.
    expect(await headlineSpendAfter(items, noCopilot, "month")).toMatchObject({ comparisonGap: { reason: "too_new" } });
  });
});

describe("sync: timeline activity", () => {
  const recorded = {
    [`GET ${api(`${repoPath}/pulls`)}`]: json(pulls),
    [`GET ${api(`${repoPath}/issues`)}`]: json(issues),
    [`GET ${api(`${repoPath}/events`)}`]: feedPages(repositoryEvents),
  };
  const activityKeys = (events: SyncResult["events"]) =>
    events.filter((event) => !event.typeId.startsWith("github.stars.") && !event.typeId.startsWith("github.forks.")).map((event) => event.dedupeKey);
  // The fixture's release v1.2.0 event, written out so each boundary case can bend one field of it.
  const releaseEvent = {
    type: "ReleaseEvent",
    actor: { id: 8300001, login: "maintainer-a" },
    created_at: "2026-10-31T08:00:01Z",
    payload: {
      action: "published",
      release: { id: 6000002, tag_name: "v1.2.0", draft: false, published_at: "2026-10-31T08:00:00Z", html_url: "https://github.com/example-org/example-repo/releases/tag/v1.2.0" },
    },
  };
  // A repository's star and fork state from an earlier sync, without its activity read times.
  const repoState: Cursor["repos"][string] = { day: "2026-10-31", dayCount: 95, milestone: 0, forksSeenAt: null, forkIdsAtSeenAt: [] };
  const allReadAt = (at: string) => ({ pullRequests: at, issues: at, releases: at });
  function withActivity(cursor: Cursor, repoId: string, activity: ReturnType<typeof allReadAt>): Cursor {
    const state = cursor.repos[repoId];
    if (state === undefined) throw new Error(`expected repository ${repoId} in the cursor`);
    return { ...cursor, repos: { ...cursor.repos, [repoId]: { ...state, activity } } };
  }

  describe("release titles stay inside the event model's 200 characters", () => {
    // GitHub's longest full name: a 39 character owner, a slash, and a 100 character name.
    const longest = { id: 5000001, full_name: `${"o".repeat(39)}/${"r".repeat(100)}`, html_url: "https://github.com/o/r" };
    const release = (tag_name: string) => ({ id: 6000002, tag_name, draft: false, published_at: "2026-10-31T08:00:00Z", html_url: "" });

    it.each([
      { name: "one under TAG_MAX", tag: "t".repeat(TAG_MAX - 1), shortened: false },
      { name: "at TAG_MAX", tag: "t".repeat(TAG_MAX), shortened: false },
      { name: "one over TAG_MAX", tag: "t".repeat(TAG_MAX + 1), shortened: true },
    ])("keeps a tag $name on the longest repository name valid (boundary)", ({ tag, shortened }) => {
      const event = releasePublishedEvent(longest, release(tag), ACCOUNT_ID);
      expect(validateAdapterEvents(githubAdapter.eventTypes, [event]).ok).toBe(true);
      expect(event?.title.length).toBeLessThanOrEqual(200);
      expect(event?.title.includes("…")).toBe(shortened);
    });

    it.each([
      // 36 units, then a two-unit emoji that would make 38: it is left out whole.
      { name: "an emoji across the cut", tag: `${"t".repeat(TAG_MAX - 1)}🚀🚀`, kept: "t".repeat(TAG_MAX - 1) },
      // 30 emoji are 60 units: 18 of them (36 units) fit, the 19th would not.
      { name: "a tag of emoji", tag: "🚀".repeat(30), kept: "🚀".repeat(18) },
    ])("cuts $name between code points and inside 200 UTF-16 units (boundary: astral characters)", ({ tag, kept }) => {
      const event = releasePublishedEvent(longest, release(tag), ACCOUNT_ID);
      expect(event?.title).toBe(`Release ${kept}… published in ${longest.full_name}`);
      expect(validateAdapterEvents(githubAdapter.eventTypes, [event]).ok).toBe(true);
    });
  });

  it("backfills a week of merges, opened issues, and published releases on the first sync (happy path)", async () => {
    const { ctx, callsTo } = harness(recorded);
    const result = await githubAdapter.sync(syncInput(), ctx);

    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result)).toEqual([]);
    expect(result.partialErrors).toBeUndefined();
    // Pull request 41 was closed unmerged, 40 merged before the week, issue 42 is pull request 42,
    // issue 39 was opened before the week, release v1.1.0 was published before the week, and the
    // watch and push events in the feed are not releases.
    expect(activityKeys(result.events)).toEqual([
      "github.pull_request.merged:5000001:42",
      "github.issue.opened:5000001:43",
      "github.release.published:5000001:6000002",
    ]);
    expect(result.events.filter((event) => event.typeId.startsWith("github.pull_") || event.typeId.startsWith("github.issue") || event.typeId.startsWith("github.release"))).toEqual([
      {
        typeId: "github.pull_request.merged",
        occurredAt: new Date("2026-10-31T10:00:00Z"),
        severity: "success",
        title: "Pull request #42 merged in example-org/example-repo",
        externalAccountId: ACCOUNT_ID,
        dedupeKey: "github.pull_request.merged:5000001:42",
        url: "https://github.com/example-org/example-repo/pull/42",
      },
      {
        typeId: "github.issue.opened",
        occurredAt: new Date("2026-10-31T11:00:00Z"),
        severity: "info",
        title: "Issue #43 opened in example-org/example-repo",
        externalAccountId: ACCOUNT_ID,
        dedupeKey: "github.issue.opened:5000001:43",
        url: "https://github.com/example-org/example-repo/issues/43",
      },
      {
        typeId: "github.release.published",
        occurredAt: new Date("2026-10-31T08:00:00Z"),
        severity: "success",
        title: "Release v1.2.0 published in example-org/example-repo",
        externalAccountId: ACCOUNT_ID,
        dedupeKey: "github.release.published:5000001:6000002",
        url: "https://github.com/example-org/example-repo/releases/tag/v1.2.0",
      },
    ]);
    // Titles, notes, and people (authors, the feed's actors) are never read.
    for (const text of ["Synthetic", "contributor-a", "reporter-a", "maintainer-a", "stargazer-a"]) expect(JSON.stringify(result.events)).not.toContain(text);

    const query = (path: string) => Object.fromEntries(callsTo("GET", api(`${repoPath}${path}`))[0]?.url.searchParams ?? []);
    expect(query("/pulls")).toEqual({ state: "closed", sort: "updated", direction: "desc", per_page: "30" });
    expect(query("/issues")).toEqual({ state: "all", sort: "created", direction: "desc", since: "2026-10-24T12:00:00.000Z", per_page: "100" });
    expect(query("/events")).toEqual({ per_page: "100", page: "1" });
    // No Contents read: the release list is never called.
    expect(callsTo("GET", api(`${repoPath}/releases`))).toEqual([]);
    const at = NOW.toISOString();
    expect((JSON.parse(result.cursor ?? "{}") as Cursor).repos["5000001"]?.activity).toEqual({ pullRequests: at, issues: at, releases: at });
  });

  it("reads back to the previous sync less one poll interval, and the events feed six hours further, so the overlap is the same keys (boundary: chained syncs)", async () => {
    const first = await githubAdapter.sync(syncInput(), harness(recorded).ctx);
    // Half an hour later: the lists read from 11:00 less an hour, so only issue 43 (11:00) is in
    // them. The events feed reads from 04:00, GitHub's documented 6 hour latency earlier, so release
    // v1.2.0 (08:00) is read again; its key is the one already stored.
    const later = new Date("2026-10-31T12:30:00Z");
    const previous = withActivity(JSON.parse(first.cursor ?? "{}") as Cursor, "5000001", allReadAt("2026-10-31T11:00:00.000Z"));
    const next = await githubAdapter.sync(syncInput(JSON.stringify(previous)), harness(recorded, { now: later }).ctx);
    expect(activityKeys(next.events)).toEqual(["github.issue.opened:5000001:43", "github.release.published:5000001:6000002"]);
    expect(activityKeys(first.events)).toEqual(expect.arrayContaining(activityKeys(next.events)));
  });

  it.each([
    { name: "published inside the latency allowance", publishedAt: "2026-10-31T04:00:01Z", read: true },
    { name: "published exactly at the allowance's start", publishedAt: "2026-10-31T04:00:00Z", read: false },
  ])("reads a release that reached the feed late (boundary: $name)", async ({ publishedAt, read }) => {
    // The previous sync ran at 11:00, so the lists read from 10:00 and the feed from 04:00.
    const late = { ...releaseEvent, payload: { ...releaseEvent.payload, release: { ...releaseEvent.payload.release, published_at: publishedAt } } };
    const previous: Cursor = { v: 1, repos: { "5000001": { ...repoState, activity: allReadAt("2026-10-31T11:00:00.000Z") } } };
    const { ctx } = harness({ ...recorded, [`GET ${api(`${repoPath}/events`)}`]: feedPages([late]) });
    const result = await githubAdapter.sync(syncInput(JSON.stringify(previous)), ctx);
    expect(activityKeys(result.events).includes("github.release.published:5000001:6000002")).toBe(read);
  });

  it("reads further pages of the feed until it reaches back past the window, at most three (boundary: busy repository)", async () => {
    const watch = repositoryEvents[0];
    if (watch === undefined) throw new Error("expected the watch event fixture");
    const busy = Array.from({ length: 100 }, () => ({ ...watch, created_at: "2026-10-31T11:00:00Z" }));
    const pages: Record<string, unknown[]> = { "1": busy, "2": [...busy.slice(0, 99), releaseEvent], "3": busy };
    const { ctx, callsTo, warnings } = harness({
      ...recorded,
      [`GET ${api(`${repoPath}/events`)}`]: (call) => Response.json(pages[call.url.searchParams.get("page") ?? ""] ?? []),
    });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(activityKeys(result.events)).toContain("github.release.published:5000001:6000002");
    // Page 2 ends with an event inside the window, so page 3 is read, and it is still full and inside: logged, and no page 4.
    expect(callsTo("GET", api(`${repoPath}/events`)).map((call) => call.url.searchParams.get("page"))).toEqual(["1", "2", "3"]);
    expect(warnings).toContain("github.sync.activity_truncated");
  });

  it("ends the feed on an empty page, never a short one (boundary: a short page with more behind it)", async () => {
    const { ctx, callsTo, warnings } = harness(recorded);
    await githubAdapter.sync(syncInput(), ctx);
    // The fixture's four events are all inside the week, so the empty second page ends the read.
    expect(
      callsTo("GET", api(`${repoPath}/events`)).map((call) =>
        call.url.searchParams.get("page"),
      ),
    ).toEqual(["1", "2"]);
    expect(warnings).not.toContain("github.sync.activity_truncated");
  });

  it("reads a release on the page after a short first page, as GitHub answers busy feeds (boundary: 98 events then more)", async () => {
    const watch = repositoryEvents[0];
    if (watch === undefined)
      throw new Error("expected the watch event fixture");
    const short = Array.from({ length: 98 }, () => ({
      ...watch,
      created_at: "2026-10-31T11:00:00Z",
    }));
    const { ctx, callsTo } = harness({
      ...recorded,
      [`GET ${api(`${repoPath}/events`)}`]: feedPages(short, [releaseEvent]),
    });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(activityKeys(result.events)).toContain(
      "github.release.published:5000001:6000002",
    );
    expect(
      callsTo("GET", api(`${repoPath}/events`)).map((call) =>
        call.url.searchParams.get("page"),
      ),
    ).toEqual(["1", "2", "3"]);
  });

  it("keeps reading past a full page whose last event is one stray old one (boundary: feed not strictly newest first)", async () => {
    const watch = repositoryEvents[0];
    if (watch === undefined)
      throw new Error("expected the watch event fixture");
    const recent = Array.from({ length: 99 }, () => ({
      ...watch,
      created_at: "2026-10-31T11:00:00Z",
    }));
    const stray = { ...watch, created_at: "2026-10-01T08:00:00Z" };
    const { ctx, callsTo } = harness({
      ...recorded,
      [`GET ${api(`${repoPath}/events`)}`]: feedPages(
        [...recent, stray],
        [releaseEvent],
      ),
    });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(activityKeys(result.events)).toContain(
      "github.release.published:5000001:6000002",
    );
    expect(
      callsTo("GET", api(`${repoPath}/events`)).map((call) =>
        call.url.searchParams.get("page"),
      ),
    ).toEqual(["1", "2", "3"]);
  });

  it("stops at a page whose last events all reach back past the window (boundary: reached back)", async () => {
    const watch = repositoryEvents[0];
    if (watch === undefined)
      throw new Error("expected the watch event fixture");
    const old = Array.from({ length: 100 }, () => ({
      ...watch,
      created_at: "2026-10-01T08:00:00Z",
    }));
    const { ctx, callsTo } = harness({
      ...recorded,
      [`GET ${api(`${repoPath}/events`)}`]: feedPages(old, old, old),
    });
    await githubAdapter.sync(syncInput(), ctx);
    expect(callsTo("GET", api(`${repoPath}/events`)).length).toBe(1);
  });

  it.each([
    {
      name: "three full pages reach back to the previous read",
      oldest: "2026-10-31T10:30:00Z",
      logged: false,
    },
    {
      name: "three full pages stop short of the previous read",
      oldest: "2026-10-31T11:10:00Z",
      logged: true,
    },
  ])(
    "logs the feed as cut short only when it missed events between two reads (boundary: $name)",
    async ({ oldest, logged }) => {
      const watch = repositoryEvents[0];
      if (watch === undefined)
        throw new Error("expected the watch event fixture");
      // The previous read was at 11:00, so the feed's window (with its 6 hour allowance) starts at 04:00.
      const page = (at: string) =>
        Array.from({ length: 100 }, () => ({ ...watch, created_at: at }));
      const previous: Cursor = {
        v: 1,
        repos: {
          "5000001": {
            ...repoState,
            activity: allReadAt("2026-10-31T11:00:00.000Z"),
          },
        },
      };
      const { ctx, warnings } = harness({
        ...recorded,
        [`GET ${api(`${repoPath}/events`)}`]: feedPages(
          page("2026-10-31T11:50:00Z"),
          page("2026-10-31T11:30:00Z"),
          page(oldest),
        ),
      });
      await githubAdapter.sync(syncInput(JSON.stringify(previous)), ctx);
      expect(warnings.includes("github.sync.activity_truncated")).toBe(logged);
    },
  );

  it("fails the sync on a release event that lost its id or publish time, naming the template (boundary: feed payload drift)", async () => {
    const { id: _dropped, ...withoutId } = releaseEvent.payload.release;
    const drifted = { ...releaseEvent, payload: { ...releaseEvent.payload, release: withoutId } };
    const { ctx } = harness({ ...recorded, [`GET ${api(`${repoPath}/events`)}`]: feedPages([drifted]) });
    const error = await githubAdapter.sync(syncInput(), ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidResponseError);
    expect(error instanceof InvalidResponseError ? error.endpoint : undefined).toBe("https://api.github.com/repos/{owner}/{repo}/events");
  });

  it.each([
    { name: "first sync", previous: undefined, since: "2026-10-24T12:00:00.000Z" },
    { name: "previous sync an hour ago", previous: "2026-10-31T11:00:00.000Z", since: "2026-10-31T10:00:00.000Z" },
    { name: "previous sync more than a week ago", previous: "2026-10-01T00:00:00.000Z", since: "2026-10-24T12:00:00.000Z" },
    { name: "previous sync in the future (clock moved back)", previous: "2026-11-02T00:00:00.000Z", since: "2026-10-31T11:00:00.000Z" },
  ])("starts the activity read at the right time (boundary: $name)", ({ previous, since }) => {
    expect(activitySince(previous, NOW).toISOString()).toBe(since);
  });

  it("reports each activity permission an older installation lacks once, and still syncs stars and billing (boundary: permissions not accepted)", async () => {
    const repositories = [0, 1].map((index) => ({ ...installationRepositories.repositories[0], id: 5000001 + index }));
    const { ctx, calls, callsTo } = harness({
      ...recorded,
      [`GET ${api(`/app/installations/${INSTALLATION_ID}`)}`]: json({ ...installation, permissions: { metadata: "read", organization_administration: "read" } }),
      [`GET ${api("/installation/repositories")}`]: json({ total_count: 2, repositories }),
    });
    const result = await githubAdapter.sync(syncInput(), ctx);

    // Releases need only Metadata read, so they are still read.
    expect(result.partialErrors?.map((error) => error.missingScopes)).toEqual([["pull_requests:read"], ["issues:read"]]);
    expect(calls.some((call) => /\/(pulls|issues)$/.test(call.url.pathname))).toBe(false);
    expect(activityKeys(result.events)).toEqual(["github.release.published:5000001:6000002", "github.release.published:5000002:6000002"]);
    expect(metric(result.metrics, "github.stars.total")).toMatchObject({ value: 190 });
    expect(metric(result.metrics, "github.spend.actions")).toBeDefined();
    // The token asks only for what the installation holds: GitHub cannot grant more.
    const [mint] = callsTo("POST", api(`/app/installations/${INSTALLATION_ID}/access_tokens`));
    expect(JSON.parse(mint?.body ?? "{}")).toEqual({ permissions: { metadata: "read", organization_administration: "read" } });
  });

  it("backfills a week for a list whose permission is granted after the first sync, and keeps the read time of a list not read (boundary: permissions accepted later)", async () => {
    const withoutActivityPermissions = json({ ...installation, permissions: { metadata: "read", organization_administration: "read" } });
    const first = await githubAdapter.sync(syncInput(), harness({ ...recorded, [`GET ${api(`/app/installations/${INSTALLATION_ID}`)}`]: withoutActivityPermissions }).ctx);
    // Only the events feed was read: the two lists without a permission keep no read time.
    expect((JSON.parse(first.cursor ?? "{}") as Cursor).repos["5000001"]?.activity).toEqual({ releases: NOW.toISOString() });

    // The owner accepted the permissions; the next sync, an hour later, reads both lists a week back.
    const later = new Date("2026-10-31T13:00:00Z");
    const { ctx, callsTo } = harness(recorded, { now: later });
    await githubAdapter.sync(syncInput(first.cursor), ctx);
    const query = (path: string) => Object.fromEntries(callsTo("GET", api(`${repoPath}${path}`))[0]?.url.searchParams ?? []);
    expect(query("/issues")["since"]).toBe("2026-10-24T13:00:00.000Z");
  });

  it("keeps a refused list's read time, so its window starts where the last good read left it (boundary: 403 after a read)", async () => {
    const previous: Cursor = { v: 1, repos: { "5000001": { ...repoState, activity: allReadAt("2026-10-31T09:00:00.000Z") } } };
    const { ctx } = harness({ ...recorded, [`GET ${api(`${repoPath}/issues`)}`]: json({ message: "Resource not accessible by integration" }, { status: 403 }) });
    const result = await githubAdapter.sync(syncInput(JSON.stringify(previous)), ctx);
    expect((JSON.parse(result.cursor ?? "{}") as Cursor).repos["5000001"]?.activity).toEqual({
      pullRequests: NOW.toISOString(),
      issues: "2026-10-31T09:00:00.000Z",
      releases: NOW.toISOString(),
    });
  });

  it("stops starting activity reads once the budget is spent, and reads the repositories left over first next time (boundary: slow sync)", async () => {
    const names = ["repo-a", "repo-b", "repo-c"];
    const repositories = names.map((name, index) => ({ ...installationRepositories.repositories[0], id: 5100001 + index, name, full_name: `example-org/${name}` }));
    const routes: Routes = { [`GET ${api("/installation/repositories")}`]: json({ total_count: names.length, repositories }) };
    for (const name of names) {
      for (const list of ["forks", "pulls", "issues", "events"]) routes[`GET ${api(`/repos/example-org/${name}/${list}`)}`] = json([]);
    }
    // repo-c was never attempted, repo-b longest ago, repo-a most recently: c, then b, then a.
    const previous: Cursor = {
      v: 1,
      repos: {
        "5100001": { ...repoState, activity: allReadAt("2026-10-31T11:00:00.000Z"), activityAttemptedAt: "2026-10-31T11:00:00.000Z" },
        "5100002": { ...repoState, activity: allReadAt("2026-10-31T10:00:00.000Z"), activityAttemptedAt: "2026-10-31T10:00:00.000Z" },
      },
    };
    const { ctx, calls, callsTo, warnings } = harness(routes);
    // Each repository's pull requests take 25 seconds, and every other read none, so the star and
    // fork reads finish at once and the second repository's activity reads would start 25 seconds
    // into them, past the 20 second budget.
    const slow = { ...ctx, now: () => new Date(NOW.getTime() + 25_000 * calls.filter((call) => call.url.pathname.endsWith("/pulls")).length) };
    const result = await githubAdapter.sync(syncInput(JSON.stringify(previous)), slow);

    expect(names.map((name) => callsTo("GET", api(`/repos/example-org/${name}/pulls`)).length)).toEqual([0, 0, 1]);
    expect(warnings).toContain("github.sync.activity_deferred");
    const repos = (JSON.parse(result.cursor ?? "{}") as Cursor).repos;
    expect(repos["5100001"]?.activity).toEqual(allReadAt("2026-10-31T11:00:00.000Z"));
    expect(repos["5100002"]?.activity).toEqual(allReadAt("2026-10-31T10:00:00.000Z"));
    expect(Object.keys(repos["5100003"]?.activity ?? {})).toEqual(["pullRequests", "issues", "releases"]);

    // A sync with time to spare reads all three, so nothing is deferred.
    const { ctx: fast, warnings: fastWarnings } = harness(routes);
    await githubAdapter.sync(syncInput(JSON.stringify(previous)), fast);
    expect(fastWarnings).not.toContain("github.sync.activity_deferred");
  });

  it("rotates the budget through every repository when two lists are never read (boundary: permissions not accepted, slow sync)", async () => {
    const names = ["repo-a", "repo-b", "repo-c"];
    const repositories = names.map((name, index) => ({
      ...installationRepositories.repositories[0],
      id: 5100001 + index,
      name,
      full_name: `example-org/${name}`,
    }));
    const routes: Routes = {
      [`GET ${api(`/app/installations/${INSTALLATION_ID}`)}`]: json({
        ...installation,
        permissions: { metadata: "read", organization_administration: "read" },
      }),
      [`GET ${api("/installation/repositories")}`]: json({
        total_count: names.length,
        repositories,
      }),
    };
    for (const name of names) {
      for (const list of ["forks", "events"]) {
        routes[`GET ${api(`/repos/example-org/${name}/${list}`)}`] = json([]);
      }
    }
    // Each repository's events feed takes 25 seconds, and every other read none, so each sync's
    // activity budget is spent after one repository.
    const slowSync = async (cursor: string | undefined, start: Date) => {
      const { ctx, calls, callsTo } = harness(routes, { now: start });
      const result = await githubAdapter.sync(syncInput(cursor), {
        ...ctx,
        now: () => new Date(start.getTime() + 25_000 * calls.filter((call) => call.url.pathname.endsWith("/events")).length),
      });
      return {
        cursor: result.cursor,
        feedRead: names.filter(
          (name) =>
            callsTo("GET", api(`/repos/example-org/${name}/events`)).length > 0,
        ),
      };
    };
    const first = await slowSync(undefined, NOW);
    const second = await slowSync(
      first.cursor,
      new Date("2026-10-31T13:00:00Z"),
    );
    const third = await slowSync(
      second.cursor,
      new Date("2026-10-31T14:00:00Z"),
    );
    // Pull requests and issues never get a read time, yet each sync reaches the next repository.
    expect([first.feedRead, second.feedRead, third.feedRead]).toEqual([
      ["repo-a"],
      ["repo-b"],
      ["repo-c"],
    ]);
  });

  it("reports a refused list as a partial error naming its permission and keeps the others (boundary: 403)", async () => {
    const { ctx } = harness({ ...recorded, [`GET ${api(`${repoPath}/issues`)}`]: json({ message: "Resource not accessible by integration" }, { status: 403 }) });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(result.partialErrors).toHaveLength(1);
    const [refused] = result.partialErrors ?? [];
    expect(refused).toBeInstanceOf(PermissionMissingError);
    expect(refused?.missingScopes).toEqual(["issues:read"]);
    expect(refused?.endpoint).toBe("/repos/{owner}/{repo}/issues");
    expect(activityKeys(result.events)).toEqual(["github.pull_request.merged:5000001:42", "github.release.published:5000001:6000002"]);
  });

  it.each([404, 410])("skips a list that is gone or turned off for a repository without failing the sync (boundary: %d)", async (status) => {
    const { ctx, warnings } = harness({ ...recorded, [`GET ${api(`${repoPath}/issues`)}`]: json({ message: "Gone" }, { status }) });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(result.partialErrors).toBeUndefined();
    expect(activityKeys(result.events)).toEqual(["github.pull_request.merged:5000001:42", "github.release.published:5000001:6000002"]);
    expect(warnings).toContain("github.sync.activity_unavailable");
  });

  it("fails on an outage naming the path template, never the repository, which can be private (boundary: 5xx)", async () => {
    const { ctx } = harness({ ...recorded, [`GET ${api(`${repoPath}/pulls`)}`]: json({ message: "boom" }, { status: 502 }) });
    const error = await githubAdapter.sync(syncInput(), ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    const failure = error instanceof ProviderUnavailableError ? error : undefined;
    expect(failure?.endpoint).toBe("https://api.github.com/repos/{owner}/{repo}/pulls");
    expect(failure?.message).toBe("https://api.github.com/repos/{owner}/{repo}/pulls is unavailable (502)");
    expect(failure?.status).toBe(502);
  });

  it("names the template when a fork read fails too (boundary: private repository in an error)", async () => {
    const { ctx } = harness({ [`GET ${api(`${repoPath}/forks`)}`]: json({ message: "Not Found" }, { status: 404 }) });
    const error = await githubAdapter.sync(syncInput(), ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidResponseError);
    expect(JSON.stringify({ message: error instanceof Error ? error.message : "", endpoint: error instanceof InvalidResponseError ? error.endpoint : "" })).not.toContain("example-repo");
  });

  it("logs a full page of merges that still reaches into the read window, a page being 30 (boundary: page cap)", async () => {
    const full = Array.from({ length: 30 }, (_, index) => ({
      ...pulls[0],
      number: 1000 + index,
      merged_at: "2026-10-31T11:00:00Z",
      updated_at: "2026-10-31T11:00:00Z",
    }));
    const { ctx, warnings } = harness({ ...recorded, [`GET ${api(`${repoPath}/pulls`)}`]: json(full) });
    const result = await githubAdapter.sync(syncInput(), ctx);
    expect(result.events.filter((event) => event.typeId === "github.pull_request.merged")).toHaveLength(30);
    expect(warnings).toContain("github.sync.activity_truncated");

    const { ctx: shortCtx, warnings: shortWarnings } = harness({ ...recorded, [`GET ${api(`${repoPath}/pulls`)}`]: json(full.slice(0, 29)) });
    await githubAdapter.sync(syncInput(), shortCtx);
    expect(shortWarnings).not.toContain("github.sync.activity_truncated");
  });

  it("keeps an event and drops a link that is not https (boundary: non-https html_url)", async () => {
    const { ctx } = harness({ ...recorded, [`GET ${api(`${repoPath}/pulls`)}`]: json([{ ...pulls[0], html_url: "http://github.example/pull/42" }]) });
    const result = await githubAdapter.sync(syncInput(), ctx);
    const merged = result.events.find((event) => event.typeId === "github.pull_request.merged");
    expect(merged?.dedupeKey).toBe("github.pull_request.merged:5000001:42");
    expect(merged?.url).toBeUndefined();
  });
});

describe("sync: new stars over one UTC day", () => {
  const GAINED = starMetricNames.gainedDaily.metricKey;
  const YESTERDAY = "2026-10-30";
  // The first sync of 2026-10-31, ten minutes after 2026-10-30 ended, so it closes that day.
  const CLOSED_AT = new Date("2026-10-31T00:10:00Z");

  type StarRepo = Readonly<{ id: number; name: string; count: number }>;

  function baseline(day: string, dayCount: number): Cursor["repos"][string] {
    return { day, dayCount, milestone: 0, forksSeenAt: null, forkIdsAtSeenAt: [] };
  }

  /** One sync over `repos` from the cursor `previous` at `now`. */
  async function syncStars(repos: readonly StarRepo[], previous: Cursor["repos"], now: Date): Promise<SyncResult> {
    const repositories = repos.map((repo) => ({
      ...installationRepositories.repositories[0],
      id: repo.id,
      name: repo.name,
      full_name: `example-org/${repo.name}`,
      html_url: `https://github.com/example-org/${repo.name}`,
      stargazers_count: repo.count,
    }));
    const routes: Routes = { [`GET ${api("/installation/repositories")}`]: json({ total_count: repos.length, repositories }) };
    for (const repo of repos) {
      routes[`GET ${api(`/repos/example-org/${repo.name}/forks`)}`] = json([]);
      for (const list of ["pulls", "issues", "events"]) routes[`GET ${api(`/repos/example-org/${repo.name}/${list}`)}`] = json([]);
    }
    const cursor: Cursor = { v: 1, repos: previous };
    const result = await githubAdapter.sync(syncInput(JSON.stringify(cursor)), harness(routes, { now }).ctx);
    // The sync runner's gates, including that a new stars reading covers one whole UTC day.
    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result)).toEqual([]);
    return result;
  }

  /** The new stars readings of the sync at `CLOSED_AT`. */
  async function gained(repos: readonly StarRepo[], previous: Cursor["repos"]): Promise<AdapterMetric[]> {
    return (await syncStars(repos, previous, CLOSED_AT)).metrics.filter((item) => item.metricKey === GAINED);
  }

  it("adds the repositories' new stars into one reading of the closed day, which earns Trending on that day", async () => {
    const readings = await gained(
      [
        { id: 5000001, name: "api", count: 96 },
        { id: 5000002, name: "web", count: 44 },
      ],
      { "5000001": baseline(YESTERDAY, 90), "5000002": baseline(YESTERDAY, 40) },
    );
    expect(readings).toEqual([
      {
        kind: "usage",
        metricKey: "github.stars.gained.daily",
        label: "New stars over one UTC day",
        value: 10,
        unit: "stars",
        timeframe: { type: "period", start: new Date("2026-10-30T00:00:00Z"), end: new Date("2026-10-31T00:00:00Z") },
        externalAccountId: ACCOUNT_ID,
        retrievedAt: CLOSED_AT,
        provenance: { source: "provider_api", endpoint: "/installation/repositories" },
      },
    ]);

    // Stored in today's row and read back the way `loadReadings` does, it is dated to the day it counts.
    const [reading] = readings;
    if (reading === undefined) throw new Error("expected a reading");
    const row = toSnapshotRow(reading, { id: "connection-1", workspace_id: "workspace-1" }, { id: "account-1" });
    expect(row).toMatchObject({ snapshot_date: "2026-10-31", period_start: "2026-10-30T00:00:00.000Z", point_at: null });
    const earned = evaluateAchievements({
      achievements: (githubAdapter.achievements ?? []).filter((achievement) => achievement.id === "github.stars.hot_day"),
      earnedIds: new Set(),
      events: [],
      readings: storedReadings([reading]),
    });
    expect(earned).toMatchObject([{ achievementId: "github.stars.hot_day", earnedAt: new Date("2026-10-30T00:00:00Z"), earnedPrecision: "day" }]);
  });

  it("counts nothing for a repository newly added to the installation, however many stars it has (boundary: no baseline)", async () => {
    const newRepo = { id: 5000002, name: "popular", count: 5000 };
    // Beside a repository that closed the day with no new stars: a stored 0, not the new stars.
    expect(await gained([{ id: 5000001, name: "api", count: 90 }, newRepo], { "5000001": baseline(YESTERDAY, 90) })).toMatchObject([
      { value: 0 },
    ]);
    // On its own: no repository closed a day, so nothing is reported.
    expect(await gained([newRepo], {})).toEqual([]);
  });

  it("adds 0 for a repository that lost stars, so it does not cancel another's gain (boundary: unstars)", async () => {
    const readings = await gained(
      [
        { id: 5000001, name: "api", count: 80 },
        { id: 5000002, name: "web", count: 52 },
      ],
      { "5000001": baseline(YESTERDAY, 90), "5000002": baseline(YESTERDAY, 40) },
    );
    expect(readings).toMatchObject([{ value: 12 }]);
  });

  it("adds nothing for a repository whose baseline is older than yesterday, because its change spans several days (boundary: missed syncs)", async () => {
    const stale = { id: 5000001, name: "api", count: 80 };
    const readings = await gained([stale, { id: 5000002, name: "web", count: 43 }], {
      "5000001": baseline("2026-10-28", 50),
      "5000002": baseline(YESTERDAY, 40),
    });
    expect(readings).toMatchObject([{ value: 3 }]);
    // On its own it closes no single day, so nothing is reported rather than a 0 or a 30.
    expect(await gained([stale], { "5000001": baseline("2026-10-28", 50) })).toEqual([]);
  });

  it.each<{ closedAt: string; counted: boolean }>([
    { closedAt: "2026-10-31T01:59:00Z", counted: true },
    { closedAt: "2026-10-31T02:00:00Z", counted: true },
    { closedAt: "2026-10-31T02:01:00Z", counted: false },
    { closedAt: "2026-10-31T23:50:00Z", counted: false },
  ])(
    "closes a day at $closedAt only within two poll intervals of its end: $counted (boundary: late first sync)",
    async ({ closedAt, counted }) => {
      const now = new Date(closedAt);
      const repos = [
        { id: 5000001, name: "api", count: 96 },
        { id: 5000002, name: "web", count: 44 },
      ];
      const previous = { "5000001": baseline(YESTERDAY, 90), "5000002": baseline(YESTERDAY, 40) };
      const result = await syncStars(repos, previous, now);
      // A late close would take in the next day's stars too, so it reports neither a total nor the
      // per-repository day events, which Weekend stargazers and Steady glow read, rather than up to
      // ~48 hours as one day.
      expect(result.metrics.filter((item) => item.metricKey === GAINED)).toEqual(
        counted ? [expect.objectContaining({ value: 10, retrievedAt: now })] : [],
      );
      expect(result.events.map((event) => event.dedupeKey)).toEqual(
        counted ? ["github.stars.daily:5000001:2026-10-30", "github.stars.daily:5000002:2026-10-30"] : [],
      );
    },
  );

  it("reports nothing on a later sync the same day, so the first sync's total stands (boundary: hourly polls)", async () => {
    expect(await gained([{ id: 5000001, name: "api", count: 120 }], { "5000001": baseline("2026-10-31", 90) })).toEqual([]);
  });
});

describe("sync: fork read budget", () => {
  // A job starts at most TICK_BUDGET_MS into a tick and holds its claim for TICK_LEASE_SECONDS.
  const CLAIM_MS = TICK_LEASE_SECONDS * 1000 - TICK_BUDGET_MS;
  const YESTERDAY = "2026-10-30";
  const seenFork = { ...forks[0], id: 7100001, created_at: "2026-10-30T09:00:00Z" };
  const newFork = { ...forks[0], id: 7100002, created_at: "2026-10-31T00:30:00Z" };

  type BudgetRepo = Readonly<{ id: number; name: string; count: number; forks?: readonly Readonly<{ id: number; created_at: string }>[] }>;

  function routesFor(repos: readonly BudgetRepo[]): Routes {
    const repositories = repos.map((repo) => ({
      ...installationRepositories.repositories[0],
      id: repo.id,
      name: repo.name,
      full_name: `example-org/${repo.name}`,
      html_url: `https://github.com/example-org/${repo.name}`,
      stargazers_count: repo.count,
    }));
    const routes: Routes = { [`GET ${api("/installation/repositories")}`]: json({ total_count: repos.length, repositories }) };
    for (const repo of repos) {
      routes[`GET ${api(`/repos/example-org/${repo.name}/forks`)}`] = json(repo.forks ?? []);
      for (const list of ["pulls", "issues", "events"]) routes[`GET ${api(`/repos/example-org/${repo.name}/${list}`)}`] = json([]);
    }
    return routes;
  }

  /**
   * One sync from `start` whose clock moves on by what each request it has made so far cost, so a
   * budget is spent by the reads the sync makes rather than by how often it looks at the clock.
   */
  async function timedSync(routes: Routes, cursor: Cursor | undefined, start: Date, costMs: (path: string) => number) {
    const { ctx, calls, callsTo, warnings } = harness(routes, { now: start });
    const elapsedMs = () => calls.reduce((sum, call) => sum + costMs(call.url.pathname), 0);
    const result = await githubAdapter.sync(syncInput(cursor === undefined ? undefined : JSON.stringify(cursor)), {
      ...ctx,
      now: () => new Date(start.getTime() + elapsedMs()),
    });
    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result)).toEqual([]);
    return { result, cursor: CursorSchema.parse(JSON.parse(result.cursor ?? "")), elapsedMs: elapsedMs(), callsTo, warnings };
  }
  const forksCost = (forksMs: number) => (path: string) => (path.endsWith("/forks") ? forksMs : 0);
  const forksRead = (cursor: Cursor) =>
    Object.entries(cursor.repos)
      .filter(([, state]) => state.forksReadAt !== undefined)
      .map(([id]) => id)
      .sort();
  const keys = (result: SyncResult) => result.events.map((event) => event.dedupeKey);

  it("finishes a sync of 100 busy repositories inside the claim it holds, with every star count, and the next sync reads the forks left over (boundary: 100 busy repositories)", async () => {
    const repos = Array.from({ length: 100 }, (_, index) => ({ id: 5200001 + index, name: `busy-${index}`, count: 1000 }));
    // Measured on #62 against busy public repositories: a first page of forks up to 5.83 s, pull
    // requests 1.3 s, issues 0.8 s, and the events feed 6.6 s. Every other request is given 1 s.
    const measured = (path: string) => {
      if (path.endsWith("/forks")) return 5_830;
      if (path.endsWith("/pulls")) return 1_300;
      if (path.endsWith("/issues")) return 800;
      if (path.endsWith("/events")) return 6_600;
      return 1_000;
    };
    const first = await timedSync(routesFor(repos), undefined, NOW, measured);
    expect(first.elapsedMs).toBeLessThanOrEqual(CLAIM_MS);
    expect(first.warnings).toContain("github.sync.forks_deferred");
    // A fork read starts at 0, 5.83, 11.66, and 17.49 seconds; the fifth would start past 20.
    expect(forksRead(first.cursor)).toEqual(["5200001", "5200002", "5200003", "5200004"]);
    // Every repository's star count and baseline, whether or not its forks were read.
    expect(Object.keys(first.cursor.repos)).toHaveLength(100);
    expect(first.result.metrics.filter((item) => item.metricKey.startsWith("github.stars.repo_"))).toHaveLength(100);
    expect(metric(first.result.metrics, "github.stars.total")).toMatchObject({ value: 100 * 1000 });

    const second = await timedSync(routesFor(repos), first.cursor, new Date(NOW.getTime() + 3_600_000), measured);
    expect(second.elapsedMs).toBeLessThanOrEqual(CLAIM_MS);
    // Never read goes first.
    expect(forksRead(second.cursor)).toEqual(["5200001", "5200002", "5200003", "5200004", "5200005", "5200006", "5200007", "5200008"]);
  });

  it.each([
    { forksMs: 19_999, deferred: false },
    { forksMs: 20_000, deferred: true },
  ])("starts the next repository's fork read $forksMs ms in only while under 20 seconds: deferred $deferred (boundary: slow clock)", async ({ forksMs, deferred }) => {
    const repos = [
      { id: 5000001, name: "api", count: 96 },
      { id: 5000002, name: "web", count: 44 },
    ];
    // web's forks were read longest ago, so they are read first.
    const apiBefore = { day: "2026-10-31", dayCount: 90, milestone: 0, forksSeenAt: null, forkIdsAtSeenAt: [], forksReadAt: "2026-10-31T11:00:00.000Z" };
    const webBefore = { day: "2026-10-31", dayCount: 40, milestone: 0, forksSeenAt: null, forkIdsAtSeenAt: [], forksReadAt: "2026-10-31T10:00:00.000Z" };
    const previous: Cursor = { v: 1, repos: { "5000001": apiBefore, "5000002": webBefore } };
    const { result, cursor, callsTo, warnings } = await timedSync(routesFor(repos), previous, NOW, forksCost(forksMs));

    expect(callsTo("GET", api("/repos/example-org/web/forks"))).toHaveLength(1);
    expect(callsTo("GET", api("/repos/example-org/api/forks"))).toHaveLength(deferred ? 0 : 1);
    expect(warnings.includes("github.sync.forks_deferred")).toBe(deferred);
    // Deferred, api keeps its fork baseline and read time; its star count is read either way.
    expect(cursor.repos["5000001"]).toMatchObject({ forksSeenAt: null, forkIdsAtSeenAt: [], forksReadAt: deferred ? apiBefore.forksReadAt : NOW.toISOString() });
    expect(metric(result.metrics, "github.stars.repo_5000001")).toMatchObject({ value: 96 });
    expect(metric(result.metrics, "github.stars.total")).toMatchObject({ value: 96 + 44 });
  });

  it("reports a fork made between a new repository's first sync and its first fork read, and none from before (boundary: forks not reached on the first sync)", async () => {
    const forkSince = { ...forks[0], id: 7100003, created_at: "2026-10-31T12:30:00Z" };
    const repos = (webForks: NonNullable<BudgetRepo["forks"]>) => [
      { id: 5000001, name: "api", count: 96 },
      { id: 5000002, name: "web", count: 44, forks: webForks },
    ];
    // 12:00, first sync: api's forks are read, web's are not reached, so web's fork baseline is now.
    const first = await timedSync(routesFor(repos([seenFork])), undefined, NOW, forksCost(20_000));
    expect(first.callsTo("GET", api("/repos/example-org/web/forks"))).toHaveLength(0);
    expect(first.cursor.repos["5000002"]).toMatchObject({ day: "2026-10-31", dayCount: 44, forksSeenAt: NOW.toISOString(), forkIdsAtSeenAt: [] });

    // 13:00: web's forks are read first. The fork made at 12:30 is new; the one from before StackDash
    // listed web is not.
    const second = await timedSync(routesFor(repos([forkSince, seenFork])), first.cursor, new Date(NOW.getTime() + 3_600_000), forksCost(20_000));
    expect(second.callsTo("GET", api("/repos/example-org/web/forks"))).toHaveLength(1);
    expect(keys(second.result)).toEqual(["github.forks.new:5000002:7100003"]);
    expect(second.cursor.repos["5000002"]).toMatchObject({ forksSeenAt: "2026-10-31T12:30:00.000Z", forkIdsAtSeenAt: [7100003] });

    // 14:00, with time for both: reported once.
    const third = await timedSync(routesFor(repos([forkSince, seenFork])), second.cursor, new Date(NOW.getTime() + 7_200_000), () => 0);
    expect(keys(third.result)).toEqual([]);
  });

  it("closes every repository's day on time and reports a deferred repository's new fork once, on the sync that reads it (boundary: deferred, then read)", async () => {
    const baseline = (dayCount: number, forksReadAt: string): Cursor["repos"][string] => ({
      day: YESTERDAY,
      dayCount,
      milestone: 0,
      forksSeenAt: seenFork.created_at,
      forkIdsAtSeenAt: [seenFork.id],
      forksReadAt,
    });
    const repos = [
      { id: 5000001, name: "api", count: 96, forks: [seenFork] },
      { id: 5000002, name: "web", count: 44, forks: [newFork, seenFork] },
    ];
    const webBefore = baseline(40, "2026-10-30T23:10:00.000Z");
    const previous: Cursor = { v: 1, repos: { "5000001": baseline(90, "2026-10-30T22:10:00.000Z"), "5000002": webBefore } };
    const gained = (result: SyncResult) => result.metrics.filter((item) => item.metricKey === starMetricNames.gainedDaily.metricKey);

    // 00:10, the day's first sync: both repositories close 2026-10-30 from their listed counts, and
    // web's forks, not reached, keep their baseline.
    const first = await timedSync(routesFor(repos), previous, new Date("2026-10-31T00:10:00Z"), forksCost(20_000));
    expect(keys(first.result)).toEqual(["github.stars.daily:5000001:2026-10-30", "github.stars.daily:5000002:2026-10-30"]);
    expect(gained(first.result)).toMatchObject([{ value: 6 + 4 }]);
    expect(first.callsTo("GET", api("/repos/example-org/web/forks"))).toHaveLength(0);
    expect(first.cursor.repos["5000002"]).toMatchObject({ forksSeenAt: webBefore.forksSeenAt, forkIdsAtSeenAt: webBefore.forkIdsAtSeenAt, forksReadAt: webBefore.forksReadAt });

    // 01:10: web's forks are read first now, and the fork after its baseline is new.
    const second = await timedSync(routesFor(repos), first.cursor, new Date("2026-10-31T01:10:00Z"), forksCost(20_000));
    expect(second.callsTo("GET", api("/repos/example-org/api/forks"))).toHaveLength(0);
    expect(keys(second.result)).toEqual(["github.forks.new:5000002:7100002"]);
    expect(gained(second.result)).toEqual([]);

    // 02:10, with time for both: nothing is reported twice.
    const third = await timedSync(routesFor(repos), second.cursor, new Date("2026-10-31T02:10:00Z"), () => 0);
    expect(third.callsTo("GET", api("/repos/example-org/api/forks"))).toHaveLength(1);
    expect(keys(third.result)).toEqual([]);
  });
});

describe("sync: a first sync's star history", () => {
  // NOW, Saturday 2026-10-31T12:00Z, falls in the week that starts on Sunday 2026-10-25. The first
  // sync states counts for 2026-08-30 to 2026-10-30, new stars from 2026-08-29, events from 2026-10-24.
  const BACKFILL_FROM = backfillFrom(NOW);
  const DAY_MS = 86_400_000;
  const GAINED = starMetricNames.gainedDaily.metricKey;
  const HISTORY_ENDPOINT = "/repos/{owner}/{repo}/stargazers/history";
  // A job starts at most TICK_BUDGET_MS into a tick and holds its claim for TICK_LEASE_SECONDS.
  const CLAIM_MS = TICK_LEASE_SECONDS * 1000 - TICK_BUDGET_MS;

  type StarsOn = (date: string) => number;
  type HistoryRepo = Readonly<{ id: number; name: string; count: number; history?: Handler }>;

  /** Every UTC date from `from` up to, not including, `to`. */
  const datesUntil = (from: string, to: string) => {
    const dates: string[] = [];
    for (let date = from; date < to; date = addUtcDays(date, 1)) dates.push(date);
    return dates;
  };
  const pastValues = (metrics: readonly AdapterMetric[], metricKey: string) =>
    Object.fromEntries(metrics.flatMap((item) => (item.metricKey === metricKey && item.forDate !== undefined && "value" in item ? [[item.forDate, item.value]] : [])));
  // Today's star counts, as [key, value]: every repository's and the total.
  const liveStars = (metrics: readonly AdapterMetric[]) =>
    metrics.flatMap((item) => (item.forDate === undefined && item.metricKey.startsWith("github.stars.") && item.metricKey !== GAINED && "value" in item ? [[item.metricKey, item.value]] : []));

  /**
   * A star history in the documented shape (stargazers-history.json): `weeks` weeks, newest first,
   * from the one starting on Sunday `newest`, each day's stars from `starsOn`, Sunday first. `shiftMs`
   * moves every week's start, as a history kept in another time zone would.
   */
  function historyOf(starsOn: StarsOn, options: Readonly<{ newest?: string; weeks?: number; shiftMs?: number }> = {}) {
    const newestMs = Date.parse(`${options.newest ?? "2026-10-25"}T00:00:00Z`);
    return Array.from({ length: options.weeks ?? 10 }, (_, index) => {
      const weekMs = newestMs - index * 7 * DAY_MS;
      const days = Array.from({ length: 7 }, (_, day) => starsOn(new Date(weekMs + day * DAY_MS).toISOString().slice(0, 10)));
      return { ...starHistory[0], week: (weekMs + (options.shiftMs ?? 0)) / 1000, total: days.reduce((sum, stars) => sum + stars, 0), days };
    });
  }

  // Two stars every day on api; three on web on 2026-10-27 and one on 2026-09-15; none ever on empty.
  const apiStars: StarsOn = () => 2;
  const webStars: StarsOn = (date) => (date === "2026-10-27" ? 3 : date === "2026-09-15" ? 1 : 0);
  const apiRepo: HistoryRepo = { id: 5000001, name: "api", count: 200, history: json(historyOf(apiStars)) };
  const webRepo: HistoryRepo = { id: 5000002, name: "web", count: 30, history: json(historyOf(webStars)) };
  // No history route: reading it would answer 418 and fail the sync.
  const emptyRepo: HistoryRepo = { id: 5000003, name: "empty", count: 0 };

  function routesFor(repos: readonly HistoryRepo[]): Routes {
    const repositories = repos.map((repo) => ({
      ...installationRepositories.repositories[0],
      id: repo.id,
      name: repo.name,
      full_name: `example-org/${repo.name}`,
      html_url: `https://github.com/example-org/${repo.name}`,
      stargazers_count: repo.count,
    }));
    const routes: Routes = { [`GET ${api("/installation/repositories")}`]: json({ total_count: repos.length, repositories }) };
    for (const repo of repos) {
      for (const list of ["forks", "pulls", "issues", "events"]) routes[`GET ${api(`/repos/example-org/${repo.name}/${list}`)}`] = json([]);
      if (repo.history !== undefined) routes[`GET ${api(`/repos/example-org/${repo.name}/stargazers/history`)}`] = repo.history;
    }
    return routes;
  }

  /**
   * An account's first sync of `repos` from `start`, whose clock moves on by what each request made
   * so far cost, checked by the sync runner's gates.
   */
  async function firstSync(
    repos: readonly HistoryRepo[],
    options: Readonly<{ start?: Date; costMs?: (path: string) => number; routes?: Routes; stalledPath?: string }> = {},
  ) {
    const start = options.start ?? NOW;
    const { ctx, calls, callsTo } = harness({ ...routesFor(repos), ...options.routes }, { now: start });
    const logged: { event: string; fields: unknown }[] = [];
    const elapsedMs = () => calls.reduce((sum, call) => sum + (options.costMs?.(call.url.pathname) ?? 0), 0);
    // GitHub never answers `stalledPath`, so its read times out, here after 20 ms.
    const fetch: FetchLike = (input, init) => {
      const signal = init?.signal;
      if (new URL(input).pathname !== options.stalledPath) return ctx.fetch(input, init);
      if (!signal) throw new Error("fetchJson must pass a signal");
      const { promise, reject } = Promise.withResolvers<Response>();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      return promise;
    };
    const from = backfillFrom(start);
    const result = await githubAdapter.sync(
      { ...syncInput(), backfillFrom: from },
      {
        ...ctx,
        fetch,
        timeoutMs: options.stalledPath === undefined ? ctx.timeoutMs : 20,
        now: () => new Date(start.getTime() + elapsedMs()),
        logger: { ...ctx.logger, warn: (event, fields) => logged.push({ event, fields }) },
      },
    );
    expect(checkSyncResult(githubAdapter, ACCOUNT_ID, result, { backfillFrom: from })).toEqual([]);
    return { result, callsTo, logged, elapsedMs: elapsedMs() };
  }

  it("states each repository's count on each of the 62 days before today, their total, each day's new stars, and the last 7 days' star events", async () => {
    const { result, callsTo } = await firstSync([apiRepo, webRepo, emptyRepo]);

    // One page of 30 weeks for each repository with stars, read in place of its forks.
    expect(callsTo("GET", api("/repos/example-org/api/stargazers/history")).map((call) => call.url.searchParams.get("per_page"))).toEqual(["30"]);
    expect(callsTo("GET", api("/repos/example-org/web/stargazers/history"))).toHaveLength(1);
    expect(callsTo("GET", api("/repos/example-org/empty/stargazers/history"))).toHaveLength(0);
    expect(callsTo("GET", api("/repos/example-org/api/forks"))).toHaveLength(0);

    const days = datesUntil(BACKFILL_FROM, "2026-10-31");
    expect(days).toHaveLength(62);
    // Today's count less the stars created after the day.
    const apiOn = (date: string) => 200 - (2 * (Date.parse("2026-10-31") - Date.parse(date))) / DAY_MS;
    const webOn = (date: string) => 30 - (date < "2026-10-27" ? 3 : 0) - (date < "2026-09-15" ? 1 : 0);
    expect(pastValues(result.metrics, "github.stars.repo_5000001")).toEqual(Object.fromEntries(days.map((date) => [date, apiOn(date)])));
    expect(pastValues(result.metrics, "github.stars.repo_5000002")).toEqual(Object.fromEntries(days.map((date) => [date, webOn(date)])));
    expect(pastValues(result.metrics, "github.stars.repo_5000003")).toEqual(Object.fromEntries(days.map((date) => [date, 0])));
    expect(pastValues(result.metrics, "github.stars.total")).toEqual(Object.fromEntries(days.map((date) => [date, apiOn(date) + webOn(date)])));
    expect(result.metrics.find((item) => item.metricKey === "github.stars.total" && item.forDate === BACKFILL_FROM)).toEqual({
      kind: "usage",
      metricKey: "github.stars.total",
      label: "Stars across connected repositories",
      value: 76 + 26,
      unit: "stars",
      timeframe: { type: "point", at: new Date("2026-08-30T23:59:59.999Z") },
      forDate: "2026-08-30",
      externalAccountId: ACCOUNT_ID,
      retrievedAt: NOW,
      provenance: { source: "provider_api", endpoint: HISTORY_ENDPOINT },
    });
    // Today's live readings stay the current values.
    expect(result.metrics.filter((item) => item.metricKey === "github.stars.total" && item.forDate === undefined)).toMatchObject([{ value: 230, retrievedAt: NOW }]);

    // Each day's new stars from the day before BACKFILL_FROM, stored on the day after it; yesterday's
    // is today's live reading, as a day close would have stored it.
    const gained = result.metrics
      .filter((item) => item.metricKey === GAINED)
      .map((item) => [item.timeframe.type === "period" ? item.timeframe.start.toISOString().slice(0, 10) : "", item.forDate, "value" in item ? item.value : null] as const)
      .toSorted(([a], [b]) => a.localeCompare(b));
    expect(gained).toEqual(datesUntil("2026-08-29", "2026-10-31").map((date) => [date, date === "2026-10-30" ? undefined : addUtcDays(date, 1), 2 + webStars(date)]));

    // One event per repository and day with new stars, over the last 7 days only.
    expect(result.events.map((event) => event.dedupeKey).toSorted()).toEqual(
      [...datesUntil("2026-10-24", "2026-10-31").map((date) => `github.stars.daily:5000001:${date}`), "github.stars.daily:5000002:2026-10-27"].toSorted(),
    );
    expect(result.events.find((event) => event.dedupeKey === "github.stars.daily:5000002:2026-10-27")).toEqual({
      typeId: "github.stars.daily",
      occurredAt: new Date("2026-10-28T00:00:00Z"),
      severity: "info",
      title: "example-org/web gained 3 stars on 2026-10-27",
      externalAccountId: ACCOUNT_ID,
      dedupeKey: "github.stars.daily:5000002:2026-10-27",
      url: "https://github.com/example-org/web",
    });
  });

  it("gives a day's event the dedupe key, date, and title a day close gives it, so the day is stored once", async () => {
    const { result } = await firstSync([apiRepo]);
    // The first sync of 2026-10-31 closing 2026-10-30 from a baseline of 196: two new stars, as the history says.
    const baseline: Cursor = { v: 1, repos: { "5000001": { day: "2026-10-30", dayCount: 196, milestone: 100, forksSeenAt: null, forkIdsAtSeenAt: [] } } };
    const closed = await githubAdapter.sync(syncInput(JSON.stringify(baseline)), harness(routesFor([{ ...apiRepo, count: 198 }]), { now: new Date("2026-10-31T00:10:00Z") }).ctx);
    expect(closed.events).toEqual(result.events.filter((event) => event.dedupeKey === "github.stars.daily:5000001:2026-10-30"));
  });

  it("states no past day for a repository whose weeks are not UTC weeks, and so no total or new stars per day (boundary: another time zone)", async () => {
    // Weeks that start at 07:00 UTC: midnight in San Francisco in summer.
    const pacific = { ...webRepo, history: json(historyOf(webStars, { shiftMs: 7 * 3_600_000 })) };
    const { result, logged } = await firstSync([apiRepo, pacific]);

    expect(logged).toContainEqual({ event: "github.sync.star_history_unusable", fields: { problem: "week_not_utc", endpoint: HISTORY_ENDPOINT } });
    expect(Object.keys(pastValues(result.metrics, "github.stars.repo_5000001"))).toHaveLength(62);
    expect(pastValues(result.metrics, "github.stars.repo_5000002")).toEqual({});
    // A sum without web would understate every day.
    expect(pastValues(result.metrics, "github.stars.total")).toEqual({});
    expect(result.metrics.filter((item) => item.metricKey === GAINED)).toEqual([]);
    expect(result.events.map((event) => event.dedupeKey).filter((key) => key.includes(":5000002:"))).toEqual([]);
  });

  it.each<{ problem: string; history: unknown; start?: Date }>([
    // The documented sample is from 2025.
    { problem: "not_current", history: starHistory },
    { problem: "not_current", history: [] },
    { problem: "weeks_not_consecutive", history: historyOf(webStars).filter((_, index) => index !== 3) },
    { problem: "days_not_total", history: historyOf(webStars).map((week, index) => (index === 0 ? { ...week, total: week.total + 1 } : week)) },
    // Read on Saturday 2026-10-31, a history whose newest week starts on Sunday 2026-11-01.
    { problem: "ahead_of_today", history: historyOf(webStars, { newest: "2026-11-01", weeks: 11 }) },
    // Read on Wednesday 2026-10-28, a star on Friday 2026-10-30 of the current week.
    { problem: "ahead_of_today", history: historyOf((date) => (date === "2026-10-30" ? 1 : webStars(date))), start: new Date("2026-10-28T12:00:00Z") },
    // 62 stars since BACKFILL_FROM on a repository with 30.
    { problem: "more_stars_than_count", history: historyOf(() => 1) },
  ])("states no past day for a repository whose history is $problem", async ({ problem, history, start = NOW }) => {
    // api's two stars a day, up to the day the sync runs.
    const today = start.toISOString().slice(0, 10);
    const api = { ...apiRepo, history: json(historyOf((date) => (date <= today ? 2 : 0))) };
    const { result, logged } = await firstSync([api, { ...webRepo, history: json(history) }], { start });

    expect(logged).toContainEqual({ event: "github.sync.star_history_unusable", fields: { problem, endpoint: HISTORY_ENDPOINT } });
    expect(pastValues(result.metrics, "github.stars.repo_5000002")).toEqual({});
    expect(pastValues(result.metrics, "github.stars.total")).toEqual({});
    expect(Object.keys(pastValues(result.metrics, "github.stars.repo_5000001"))).toHaveLength(62);
  });

  it("states no past day for a repository whose history GitHub answers 200 to in another shape, and still syncs (boundary: 6 days in a week)", async () => {
    const sixDays = historyOf(webStars).map((week, index) => (index === 0 ? { ...week, days: week.days.slice(0, 6) } : week));
    const { result, logged } = await firstSync([apiRepo, { ...webRepo, history: json(sixDays) }]);

    expect(logged).toContainEqual({ event: "github.sync.star_history_unusable", fields: { problem: "unexpected_shape", endpoint: HISTORY_ENDPOINT } });
    expect(pastValues(result.metrics, "github.stars.repo_5000002")).toEqual({});
    expect(pastValues(result.metrics, "github.stars.total")).toEqual({});
    // The live counts are stored as on any sync.
    expect(liveStars(result.metrics)).toEqual([
      ["github.stars.repo_5000001", 200],
      ["github.stars.repo_5000002", 30],
      ["github.stars.total", 230],
    ]);
  });

  it("states no past day for a repository whose history read times out, and still syncs", async () => {
    const { result, logged } = await firstSync([apiRepo, webRepo], { stalledPath: "/repos/example-org/web/stargazers/history" });

    expect(logged).toContainEqual({ event: "github.sync.star_history_unavailable", fields: { timeoutMs: 20, endpoint: HISTORY_ENDPOINT } });
    expect(pastValues(result.metrics, "github.stars.repo_5000002")).toEqual({});
    expect(pastValues(result.metrics, "github.stars.total")).toEqual({});
    expect(Object.keys(pastValues(result.metrics, "github.stars.repo_5000001"))).toHaveLength(62);
    expect(liveStars(result.metrics)).toEqual([
      ["github.stars.repo_5000001", 200],
      ["github.stars.repo_5000002", 30],
      ["github.stars.total", 230],
    ]);
  });

  it.each([403, 404, 410, 422])("states no past day for a repository whose history GitHub answers %i to, and still syncs", async (status) => {
    const { result, logged } = await firstSync([apiRepo, { ...webRepo, history: json({ message: "Validation Failed" }, { status }) }]);

    expect(logged).toContainEqual({ event: "github.sync.star_history_unavailable", fields: { status, endpoint: HISTORY_ENDPOINT } });
    expect(pastValues(result.metrics, "github.stars.repo_5000002")).toEqual({});
    expect(pastValues(result.metrics, "github.stars.total")).toEqual({});
  });

  it("fails the sync when GitHub fails a history read, which a retried first sync can read again (boundary: 500)", async () => {
    const { ctx } = harness(routesFor([{ ...webRepo, history: json({ message: "Server Error" }, { status: 500 }) }]));
    await expect(githubAdapter.sync({ ...syncInput(), backfillFrom: BACKFILL_FROM }, ctx)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("reads no history on a later sync, which reads forks as before", async () => {
    const { ctx, callsTo } = harness(routesFor([apiRepo]));
    const result = await githubAdapter.sync(syncInput(), ctx);

    expect(callsTo("GET", api("/repos/example-org/api/stargazers/history"))).toHaveLength(0);
    expect(callsTo("GET", api("/repos/example-org/api/forks"))).toHaveLength(1);
    expect(result.metrics.filter((item) => item.forDate !== undefined && item.metricKey.startsWith("github.stars."))).toEqual([]);
  });

  it("reads the most starred repositories' histories within 20 seconds, states no total for the rest, and finishes inside its claim (boundary: 100 busy repositories)", async () => {
    const repos = Array.from({ length: 100 }, (_, index) => ({ id: 5200001 + index, name: `busy-${index}`, count: 1000 + index, history: json(historyOf(() => 1)) }));
    // A history read is not measured. It is given the slowest fork read measured on #62 (5.83 s),
    // and the activity reads their measured times, as in "sync: fork read budget".
    const measured = (path: string) => {
      if (path.endsWith("/stargazers/history")) return 5_830;
      if (path.endsWith("/pulls")) return 1_300;
      if (path.endsWith("/issues")) return 800;
      if (path.endsWith("/events")) return 6_600;
      return 1_000;
    };
    const { result, callsTo, logged, elapsedMs } = await firstSync(repos, { costMs: measured });

    expect(elapsedMs).toBeLessThanOrEqual(CLAIM_MS);
    // A read starts at 0, 5.83, 11.66, and 17.49 seconds; the fifth would start past 20.
    expect(logged).toContainEqual({ event: "github.sync.star_history_deferred", fields: { deferred: 96, read: 4 } });
    const read = repos.filter((repo) => callsTo("GET", api(`/repos/example-org/${repo.name}/stargazers/history`)).length > 0).map((repo) => repo.name);
    expect(read).toEqual(["busy-96", "busy-97", "busy-98", "busy-99"]);
    expect(result.metrics.filter((item) => item.forDate !== undefined && item.metricKey.startsWith("github.stars.repo_"))).toHaveLength(4 * 62);
    expect(pastValues(result.metrics, "github.stars.total")).toEqual({});
    expect(result.metrics.filter((item) => item.metricKey === GAINED)).toEqual([]);
    expect(repos.filter((repo) => callsTo("GET", api(`/repos/example-org/${repo.name}/forks`)).length > 0)).toEqual([]);
  });

  it("states past days against the day the counts were listed on when the sync crosses 00:00 UTC (boundary: midnight)", async () => {
    // Listed at 23:59:59 on Saturday 2026-10-31 (three requests in), the history is read after
    // midnight and already holds Sunday's week, with five stars on it.
    const history = historyOf((date) => (date === "2026-11-01" ? 5 : webStars(date)), { newest: "2026-11-01", weeks: 11 });
    // Billing is read after midnight too, so in a month's first days it reads October as well:
    // `/usage` answers each month with that month's items, as GitHub's reference describes.
    const usageByMonth: Handler = (call) => json(call.url.searchParams.get("month") === "10" ? billingUsage : { usageItems: [] })(call);
    const { result } = await firstSync([{ ...webRepo, history: json(history) }], {
      start: new Date("2026-10-31T23:59:56Z"),
      costMs: () => 1_000,
      routes: { [`GET ${api(`${orgBilling}/usage`)}`]: usageByMonth },
    });

    const days = pastValues(result.metrics, "github.stars.repo_5000002");
    expect(Object.keys(days).toSorted().at(-1)).toBe("2026-10-30");
    // Sunday's stars came after the count was listed, so none is taken off an earlier day.
    expect(days["2026-10-30"]).toBe(30);
  });

  it("earns star achievements on the days the history proves, a threshold dated to its day, never to a time (boundary: achievements on the connect day)", async () => {
    // api has 1,000 stars, two a day; web gets ten on 2026-10-27.
    const trendingWeb = { ...webRepo, history: json(historyOf((date) => (date === "2026-10-27" ? 10 : date === "2026-09-15" ? 1 : 0))) };
    const { result } = await firstSync([{ ...apiRepo, count: 1000 }, trendingWeb]);
    const earned = evaluateAchievements({
      achievements: githubAdapter.achievements ?? [],
      earnedIds: new Set(),
      events: result.events.map((event) => ({ typeId: event.typeId, occurredAt: event.occurredAt })).toSorted((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()),
      readings: storedReadings(result.metrics),
    });

    const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
    expect(earned.map(({ achievementId, earnedAt, earnedPrecision, evidence, threshold }) => ({ achievementId, earnedAt, earnedPrecision, evidence, threshold }))).toEqual([
      // 895 stars at the end of the first past day, so StackDash did not see these crossings.
      { achievementId: "github.stars.10", earnedAt: day(BACKFILL_FROM), earnedPrecision: "day", evidence: "at_least", threshold: 10 },
      { achievementId: "github.stars.100", earnedAt: day(BACKFILL_FROM), earnedPrecision: "day", evidence: "at_least", threshold: 100 },
      // 998 at the end of 2026-10-20 and 1,000 at the end of 2026-10-21. A past count is a lower
      // bound (a star removed later is missing from it), so 998 does not show the count was below
      // 1,000: StackDash records at least 1,000 on 2026-10-21, not a crossing.
      { achievementId: "github.stars.1000", earnedAt: day("2026-10-21"), earnedPrecision: "day", evidence: "at_least", threshold: 1000 },
      { achievementId: "github.stars.777", earnedAt: day(BACKFILL_FROM), earnedPrecision: "day", evidence: "at_least", threshold: 777 },
      // 1,022 at the end of 2026-10-27 and 1,024 at the end of 2026-10-28.
      { achievementId: "github.stars.1024", earnedAt: day("2026-10-28"), earnedPrecision: "day", evidence: "at_least", threshold: 1024 },
      // Twelve new stars on 2026-10-27.
      { achievementId: "github.stars.hot_day", earnedAt: day("2026-10-27"), earnedPrecision: "day", evidence: "crossed", threshold: null },
      // Seven days of events, 2026-10-24 to 2026-10-30, each dated to the end of its day.
      { achievementId: "github.stars.steady_glow", earnedAt: day("2026-10-31"), earnedPrecision: "instant", evidence: "crossed", threshold: null },
      // Saturday's and Sunday's stars, dated Sunday 2026-10-25 and Monday 2026-10-26.
      { achievementId: "github.stars.weekend", earnedAt: day("2026-10-26"), earnedPrecision: "instant", evidence: "crossed", threshold: null },
    ]);
  });
});

describe("webhooks", () => {
  // Made up, and built from parts so CI's secret scan (gitleaks) does not read it as a credential.
  const WEBHOOK_SECRET = new Secret(["github", "webhook", "value"].join("-"));
  const DELIVERY_ID = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

  function descriptor(): WebhookDescriptor {
    const { webhooks } = githubAdapter;
    if (webhooks === undefined) throw new Error("the GitHub adapter declares no webhook");
    return webhooks;
  }

  type Delivery = Partial<{ secret: Secret; signedBody: string; signature: string | null; deliveryId: string | null }>;

  // A delivery as GitHub sends it; each option bends one part of it for a boundary test.
  function delivery(event: string | null, body: unknown, options: Delivery = {}): WebhookRequest {
    const rawBody = typeof body === "string" ? body : JSON.stringify(body);
    const headers = new Headers({ "content-type": "application/json" });
    if (event !== null) headers.set("x-github-event", event);
    const deliveryId = options.deliveryId === undefined ? DELIVERY_ID : options.deliveryId;
    if (deliveryId !== null) headers.set("x-github-delivery", deliveryId);
    const signature = options.signature === undefined ? githubWebhookSignature(options.secret ?? WEBHOOK_SECRET, options.signedBody ?? rawBody) : options.signature;
    if (signature !== null) headers.set("x-hub-signature-256", signature);
    return { headers, rawBody: new TextEncoder().encode(rawBody) };
  }

  /** Verifies, then parses, as the route does. */
  function received(event: string | null, body: unknown, now: Date = NOW) {
    const request = delivery(event, body);
    expect(descriptor().verify(request, WEBHOOK_SECRET, now)).toEqual({ ok: true, deliveryId: DELIVERY_ID });
    const { ctx, warnings } = harness({}, { now });
    const outcome = descriptor().parse(request, ctx);
    // Parsing is synchronous and network free, and logs nothing: a body never reaches a log.
    expect(warnings).toEqual([]);
    return outcome;
  }

  it("is an app registration whose secret is GITHUB_APP_WEBHOOK_SECRET, subscribed to the timeline and app events", () => {
    expect(descriptor().registration).toEqual({ kind: "app", secretEnv: "GITHUB_APP_WEBHOOK_SECRET" });
    // No `release`: it needs Contents read, so releases are polled from the events feed.
    expect(descriptor().subscriptions).toEqual(["pull_request", "issues", "star", "installation", "github_app_authorization"]);
    expect(checkAdapterDeclaration(githubAdapter)).toEqual([]);
  });

  it("signs like GitHub's documented test vector", () => {
    // docs.github.com, "Validating webhook deliveries", "Testing the webhook payload validation".
    expect(githubWebhookSignature(new Secret("It's a Secret to Everybody"), "Hello, World!")).toBe(
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    );
  });

  it("verifies the raw bytes before anything parses them, whatever they hold", () => {
    expect(descriptor().verify(delivery("ping", "not json at all"), WEBHOOK_SECRET, NOW)).toEqual({ ok: true, deliveryId: DELIVERY_ID });
  });

  it.each<[string, Delivery, string]>([
    ["no signature", { signature: null }, "missing_signature"],
    ["an empty signature", { signature: "" }, "missing_signature"],
    ["a signature made with another secret", { secret: new Secret("another-webhook-value") }, "bad_signature"],
    ["a tampered body", { signedBody: JSON.stringify(pullRequestClosedDelivery).replace("9000001", "9000003") }, "bad_signature"],
    ["the legacy SHA-1 header format", { signature: "sha1=7d38cdd689735b008b3c702edd92eea23791c5f6" }, "bad_signature"],
    ["the hex digest without its sha256= prefix", { signature: githubWebhookSignature(new Secret(["github", "webhook", "value"].join("-")), JSON.stringify(pullRequestClosedDelivery)).slice("sha256=".length) }, "bad_signature"],
    ["no delivery id", { deliveryId: null }, "malformed"],
    ["a blank delivery id", { deliveryId: "   " }, "malformed"],
    ["a delivery id over 200 characters", { deliveryId: "d".repeat(201) }, "malformed"],
  ])("rejects a delivery with %s (boundary)", (_case, options, reason) => {
    expect(descriptor().verify(delivery("pull_request", pullRequestClosedDelivery, options), WEBHOOK_SECRET, NOW)).toEqual({ ok: false, reason });
  });

  it("maps a merge and an opened issue to the events the sync stores for them", async () => {
    const { ctx } = harness({
      [`GET ${api(`${repoPath}/pulls`)}`]: json(pulls),
      [`GET ${api(`${repoPath}/issues`)}`]: json(issues),
    });
    const polled = (await githubAdapter.sync(syncInput(), ctx)).events;

    for (const [event, body, dedupeKey] of [
      ["pull_request", pullRequestClosedDelivery, "github.pull_request.merged:5000001:42"],
      ["issues", issueOpenedDelivery, "github.issue.opened:5000001:43"],
    ] as const) {
      const outcome = received(event, body);
      expect(checkWebhookOutcome(githubAdapter, outcome), event).toEqual([]);
      // One dedupe key and one event whichever path brings it, so the timeline stores it once.
      const same = polled.find((candidate) => candidate.dedupeKey === dedupeKey);
      expect(same, event).toBeDefined();
      expect(outcome, event).toEqual({ kind: "events", externalAccountId: ACCOUNT_ID, events: [same] });
      // The repository owner is the installation account, so the delivery lands where the sync does.
      // Titles, notes, and people (the sender, the author) never reach the event.
      for (const text of ["Synthetic", "contributor-a", "reporter-a", "maintainer-a"]) expect(JSON.stringify(outcome), event).not.toContain(text);
    }
  });

  it("puts a new star on the timeline at once, without the stargazer", () => {
    const outcome = received("star", starCreatedDelivery);
    expect(checkWebhookOutcome(githubAdapter, outcome)).toEqual([]);
    expect(outcome).toEqual({
      kind: "events",
      externalAccountId: ACCOUNT_ID,
      events: [
        {
          typeId: "github.stars.new",
          occurredAt: new Date("2026-10-31T11:30:00Z"),
          severity: "info",
          title: "New star on example-org/example-repo",
          externalAccountId: ACCOUNT_ID,
          dedupeKey: "github.stars.new:5000001:2026-10-31T11:30:00.000Z",
          url: "https://github.com/example-org/example-repo",
        },
      ],
    });
    expect(JSON.stringify(outcome)).not.toContain("stargazer-a");
    // A redelivery, or a replay under a new delivery id, is the same star.
    expect(received("star", starCreatedDelivery)).toEqual(outcome);
  });

  it("marks the account's connections as needing a reconnect when the app is uninstalled, at the time it arrives", () => {
    const outcome = received("installation", installationDeleted);
    // GitHub gives no removal time (the installation's own `updated_at` predates it).
    expect(outcome).toEqual({ kind: "uninstalled", externalAccountId: ACCOUNT_ID, occurredAt: NOW });
    expect(checkWebhookOutcome(githubAdapter, outcome)).toEqual([]);
  });

  it("marks them when the installation is suspended, at the signed suspension time", () => {
    const outcome = received("installation", installationSuspend);
    expect(outcome).toEqual({ kind: "uninstalled", externalAccountId: ACCOUNT_ID, occurredAt: new Date("2026-10-31T11:45:00Z") });
  });

  it("falls back to the arrival time for a suspension without its time (boundary: suspended_at null)", () => {
    const body = { ...installationSuspend, installation: { ...installationSuspend.installation, suspended_at: null } };
    expect(received("installation", body)).toEqual({ kind: "uninstalled", externalAccountId: ACCOUNT_ID, occurredAt: NOW });
  });

  it("marks the revoking user's own account when they revoke the app's authorization (personal account connection)", () => {
    // Only a personal account connection holds a user token, and its account id is the user's.
    const outcome = received("github_app_authorization", appAuthorizationRevoked);
    // Never the organization (ACCOUNT_ID): its connection syncs with installation tokens a revoked
    // authorization does not touch.
    expect(outcome).toEqual({ kind: "uninstalled", externalAccountId: "9000002", occurredAt: NOW });
    expect(checkWebhookOutcome(githubAdapter, outcome)).toEqual([]);
  });

  it.each<[string, string | null, unknown]>([
    ["a pull request closed without merging", "pull_request", { ...pullRequestClosedDelivery, pull_request: { ...pullRequestClosedDelivery.pull_request, merged: false, merged_at: null } }],
    ["a pull request opened", "pull_request", { ...pullRequestClosedDelivery, action: "opened" }],
    ["an issue edited", "issues", { ...issueOpenedDelivery, action: "edited" }],
    // Not subscribed (it needs Contents read): a delivery that arrives anyway is ignored, and the
    // events feed brings the release.
    ["a release, which the app does not subscribe to", "release", { action: "published", repository: pullRequestClosedDelivery.repository, release: { id: 6000002, tag_name: "v1.2.0", draft: false, published_at: "2026-10-31T08:00:00Z", html_url: "https://github.com/example-org/example-repo/releases/tag/v1.2.0" } }],
    ["an unstar, which the daily net counts", "star", { ...starCreatedDelivery, action: "deleted", starred_at: null }],
    ["a star without its time", "star", { ...starCreatedDelivery, starred_at: null }],
    ["an installation unsuspended", "installation", { ...installationSuspend, action: "unsuspend" }],
    ["an installation created", "installation", { ...installationDeleted, action: "created" }],
    ["new permissions accepted", "installation", { ...installationDeleted, action: "new_permissions_accepted" }],
    ["an event StackDash does not subscribe to", "push", pullRequestClosedDelivery],
    ["GitHub's ping", "ping", { zen: "Keep it logically awesome.", hook_id: 1 }],
    ["no event name", null, pullRequestClosedDelivery],
    // The event header is not signed: a signed issue body sent as a pull request matches no schema.
    ["a signed body under another event's name", "pull_request", issueOpenedDelivery],
    ["a revoked authorization with no sender", "github_app_authorization", { action: "revoked" }],
    ["a body that is not JSON (a form-encoded registration)", "pull_request", "payload=%7B%7D"],
  ])("ignores %s (boundary)", (_case, event, body) => {
    expect(received(event, body)).toMatchObject({ kind: "ignored" });
  });

  it("keeps the event and drops a link that is not https (boundary: non-https html_url)", () => {
    const body = { ...issueOpenedDelivery, issue: { ...issueOpenedDelivery.issue, html_url: "http://github.example/issues/43" } };
    const outcome = received("issues", body);
    expect(outcome.kind === "events" ? outcome.events[0]?.url : "not events").toBeUndefined();
  });
});
