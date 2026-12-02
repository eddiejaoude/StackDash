import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Logger } from "@/lib/log/logger";
import { AuthRevokedError, InvalidResponseError, PermissionMissingError, ProviderUnavailableError, RateLimitedError } from "../errors";
import { backfillFrom } from "../backfill";
import { validateAdapterEvents } from "../events";
import { checkSyncResult } from "../harness";
import { validateAdapterMetrics, type AdapterMetric } from "../metrics";
import {
  Secret,
  type FetchLike,
  type OAuthContext,
  type OAuthCredential,
  type PerSourceWebhookSetup,
  type SyncResult,
  type WebhookConnection,
  type WebhookOutcome,
} from "../types";
import {
  deploymentEvent,
  GITLAB_TOKEN_HEADER,
  gitlabAdapter,
  MAX_ACTIVITY_PROJECTS,
  metricKeys,
  pipelineEvent,
  projectMinutesKey,
  PRICING_SOURCE,
} from "./index";

// Fixtures follow the sample responses in the official API reference, checked 2026-11-05, trimmed,
// with synthetic names, emails, and tokens (docs/providers/gitlab.md, "Sample responses"):
import deployments from "./fixtures/deployments.json"; // https://docs.gitlab.com/api/deployments/ (statuses and dates changed)
import mergeRequests from "./fixtures/merge-requests.json"; // https://docs.gitlab.com/api/merge_requests/
import namespaceGroup from "./fixtures/namespace-group.json"; // https://docs.gitlab.com/api/namespaces/ (plan set to free)
import namespaces from "./fixtures/namespaces.json"; // https://docs.gitlab.com/api/namespaces/
import pipelines from "./fixtures/pipelines.json"; // https://docs.gitlab.com/api/pipelines/ (statuses and dates changed)
import projects from "./fixtures/projects.json"; // https://docs.gitlab.com/api/groups/ (list a group's projects)
import releases from "./fixtures/releases.json"; // https://docs.gitlab.com/api/releases/ (an upcoming and an old release added)
import tokenRefreshed from "./fixtures/token-refreshed.json"; // https://docs.gitlab.com/api/oauth2/ (refresh example)
import token from "./fixtures/token.json"; // https://docs.gitlab.com/api/oauth2/
import usage from "./fixtures/usage.json"; // fields from https://docs.gitlab.com/api/graphql/reference/ (no sample there; values synthetic)
import user from "./fixtures/user.json"; // https://docs.gitlab.com/api/users/ (retrieve the current user)
// Webhook deliveries follow the payload examples in
// https://docs.gitlab.com/user/project/integrations/webhook_events/ (checked 2026-11-16), trimmed,
// with synthetic names, emails, and ids matching the fixtures above, so a delivery and a poll of
// the same pipeline, deployment, merge, or release can be compared:
import webhookDeployment from "./fixtures/webhook-deployment.json"; // "Deployment events"
import webhookMergeRequestMerged from "./fixtures/webhook-merge-request-merged.json"; // "Merge request events" (action merge)
import webhookPipeline from "./fixtures/webhook-pipeline.json"; // "Pipeline events" (status failed)
import webhookRelease from "./fixtures/webhook-release.json"; // "Release events"

const NOW = new Date("2026-11-05T12:00:00Z");
// Where a sync with no cursor reads activity from: 00:00 UTC on 2026-09-04, 62 days back (#724).
const EVENTS_FROM = backfillFrom(NOW);
const EVENTS_SINCE = `${EVENTS_FROM}T00:00:00.000Z`;
const NAMESPACE_ID = "2";
const PROJECT_ID = 9;
const REDIRECT_URI = "https://stackdash.example.com/api/connections/gitlab/callback";

type Recorded = Readonly<{ method: string; url: URL; body: string | undefined }>;
type Handler = (request: Recorded) => Response;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const projectPath = `/api/v4/projects/${PROJECT_ID}`;

const defaults: Readonly<Record<string, Handler>> = {
  "POST /oauth/token": () => json(token),
  "POST /oauth/revoke": () => json({}),
  "GET /api/v4/user": () => json(user),
  "GET /api/v4/namespaces": () => json(namespaces),
  [`GET /api/v4/namespaces/${NAMESPACE_ID}`]: () => json(namespaceGroup),
  "POST /api/graphql": () => json(usage),
  [`GET /api/v4/groups/${NAMESPACE_ID}/projects`]: () => json(projects),
  [`GET ${projectPath}/pipelines`]: () => json(pipelines),
  [`GET ${projectPath}/deployments`]: () => json(deployments),
  [`GET ${projectPath}/merge_requests`]: () => json(mergeRequests),
  [`GET ${projectPath}/releases`]: () => json(releases),
};

function harness(overrides: Readonly<Record<string, Handler>> = {}, now: Date = NOW) {
  const handlers = { ...defaults, ...overrides };
  const calls: Recorded[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    expect(url.origin).toBe("https://gitlab.com");
    const request = { method: init?.method ?? "GET", url, body: init?.body === undefined ? undefined : String(init.body) };
    calls.push(request);
    const handler = handlers[`${request.method} ${url.pathname}`];
    if (handler === undefined) throw new Error(`unexpected request ${request.method} ${url.pathname}`);
    return handler(request);
  };
  const logger: Logger = {
    info: (event) => {
      infos.push(event);
    },
    warn: (event) => {
      warnings.push(event);
    },
    error: () => undefined,
  };
  const ctx: OAuthContext = {
    fetch,
    now: () => now,
    timeoutMs: 1000,
    logger,
    client: { clientId: "synthetic-app-id", clientSecret: new Secret("synthetic-app-secret"), extra: {} },
  };
  const callsTo = (method: string, path: string) => calls.filter((call) => call.method === method && call.url.pathname === path);
  return { ctx, calls, callsTo, warnings, infos };
}

const credential: OAuthCredential = {
  accessToken: new Secret("synthetic-gitlab-access-token"),
  refreshToken: new Secret("synthetic-gitlab-refresh-token"),
  expiresAt: new Date(NOW.getTime() + 7200 * 1000),
  scopes: ["read_api", "read_user"],
  tokenType: "bearer",
  metadata: { userId: "1", username: "example_user", redirectUri: REDIRECT_URI },
};

function expectValid(result: SyncResult): void {
  const metrics = validateAdapterMetrics("gitlab", result.metrics);
  expect(metrics.ok ? [] : metrics.issues).toEqual([]);
  const events = validateAdapterEvents(gitlabAdapter.eventTypes, result.events);
  expect(events.ok ? [] : events.issues).toEqual([]);
}

function metric(result: SyncResult, key: string): AdapterMetric | undefined {
  return result.metrics.find((candidate) => candidate.metricKey === key);
}

function value(result: SyncResult, key: string): number | undefined {
  const found = metric(result, key);
  return found !== undefined && "value" in found ? found.value : undefined;
}

describe("gitlabAdapter declaration", () => {
  it("requests only read_api and read_user, never api, with PKCE, and polls hourly", () => {
    expect(gitlabAdapter.oauth.scopes).toEqual(["read_api", "read_user"]);
    expect(gitlabAdapter.oauth.scopes).not.toContain("api");
    expect(gitlabAdapter.oauth.pkce).toBe(true);
    expect(gitlabAdapter.oauth.clientIdEnv).toBe("GITLAB_CLIENT_ID");
    expect(gitlabAdapter.oauth.clientSecretEnv).toBe("GITLAB_CLIENT_SECRET");
    expect(gitlabAdapter.pollIntervalSeconds).toBe(3600);
    expect(gitlabAdapter.permissions.map((permission) => [permission.scope, permission.access])).toEqual([
      ["read_api", "read"],
      ["read_user", "read"],
    ]);
    expect(gitlabAdapter.capabilities.spending).toBe(false);
  });

  it("declares per-project webhooks with StackDash's secret, and asks for api only for automatic setup", () => {
    const registration = gitlabAdapter.webhooks?.registration;
    expect(registration?.kind).toBe("connection");
    if (registration?.kind !== "connection") return;
    const { setup } = registration;
    expect(setup.secretSource).toBe("stackdash");
    expect(setup.sourceNoun).toEqual({ one: "project", many: "projects" });
    expect(setup.automatic?.per).toBe("source");
    expect(setup.automatic?.extraPermissions.map((permission) => [permission.scope, permission.access])).toEqual([["api", "full"]]);
    expect(gitlabAdapter.webhooks?.subscriptions).toEqual(["Pipeline Hook", "Deployment Hook", "Release Hook", "Merge Request Hook"]);
    // The webhooks a disconnect left are StackDash's, in the projects the page lists below the steps.
    const leftSteps = setup.automatic?.per === "source" ? setup.automatic.removalSteps : [];
    expect(leftSteps.join(" ")).toMatch(/each project listed below/);
    expect(leftSteps.join(" ")).not.toMatch(/you added/);
    // Plain words for the panel: no dashes.
    expect([...setup.manualSteps, ...setup.removalSteps, ...leftSteps].join(" ")).not.toMatch(/[\u2013\u2014]/);
  });
});

describe("buildAuthorizeUrl", () => {
  it("asks for both read scopes explicitly with an S256 challenge", () => {
    const url = gitlabAdapter.buildAuthorizeUrl({
      client: { clientId: "synthetic-app-id", clientSecret: new Secret("s"), extra: {} },
      state: "synthetic-state",
      redirectUri: REDIRECT_URI,
      codeChallenge: "synthetic-challenge",
    });
    expect(`${url.origin}${url.pathname}`).toBe("https://gitlab.com/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "synthetic-app-id",
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      state: "synthetic-state",
      scope: "read_api read_user",
      code_challenge: "synthetic-challenge",
      code_challenge_method: "S256",
    });
  });

  it("adds api only when automatic webhook setup asks for it", () => {
    const url = gitlabAdapter.buildAuthorizeUrl({
      client: { clientId: "synthetic-app-id", clientSecret: new Secret("s"), extra: {} },
      state: "synthetic-state",
      redirectUri: REDIRECT_URI,
      codeChallenge: "synthetic-challenge",
      extraScopes: ["api"],
    });
    expect(url.searchParams.get("scope")).toBe("read_api read_user api");
  });

  it("refuses to build a URL without a PKCE challenge", () => {
    expect(() =>
      gitlabAdapter.buildAuthorizeUrl({
        client: { clientId: "id", clientSecret: new Secret("s"), extra: {} },
        state: "s",
        redirectUri: REDIRECT_URI,
      }),
    ).toThrow(TypeError);
  });
});

describe("exchangeCode", () => {
  it("posts the code and verifier with client credentials in the body, then reads the user", async () => {
    const { ctx, callsTo } = harness();
    const result = await gitlabAdapter.exchangeCode(
      { code: "synthetic-code", redirectUri: REDIRECT_URI, codeVerifier: "synthetic-verifier", callbackParams: {} },
      ctx,
    );

    const [tokenCall] = callsTo("POST", "/oauth/token");
    expect(Object.fromEntries(new URLSearchParams(tokenCall?.body))).toEqual({
      client_id: "synthetic-app-id",
      client_secret: "synthetic-app-secret",
      grant_type: "authorization_code",
      code: "synthetic-code",
      redirect_uri: REDIRECT_URI,
      code_verifier: "synthetic-verifier",
    });
    expect(callsTo("GET", "/api/v4/user")).toHaveLength(1);

    expect(result.accessToken.reveal()).toBe(token.access_token);
    expect(result.refreshToken?.reveal()).toBe(token.refresh_token);
    // Two hours from the response, which the sync runner refreshes before.
    expect(result.expiresAt).toEqual(new Date(NOW.getTime() + 7200 * 1000));
    // The documented token response has no `scope`, so the requested scopes stand in.
    expect(result.scopes).toEqual(["read_api", "read_user"]);
    expect(result.metadata).toEqual({ userId: "1", username: "example_user", redirectUri: REDIRECT_URI });
    expect(JSON.stringify(result)).not.toContain(token.access_token);
  });

  it("keeps the scopes GitLab reports, so a narrowed grant shows what is missing", async () => {
    const { ctx } = harness({ "POST /oauth/token": () => json({ ...token, scope: "read_user" }) });
    const result = await gitlabAdapter.exchangeCode(
      { code: "c", redirectUri: REDIRECT_URI, codeVerifier: "v", callbackParams: {} },
      ctx,
    );
    expect(result.scopes).toEqual(["read_user"]);
    expect(gitlabAdapter.detectMissingPermissions(result)).toEqual(["read_api"]);
  });

  it("refuses to exchange without a PKCE verifier and sends nothing", async () => {
    const { ctx, calls } = harness();
    await expect(
      gitlabAdapter.exchangeCode({ code: "c", redirectUri: REDIRECT_URI, callbackParams: {} }, ctx),
    ).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("reports a spent or unknown code (invalid_grant) as revoked", async () => {
    const { ctx } = harness({ "POST /oauth/token": () => json({ error: "invalid_grant" }, 400) });
    await expect(
      gitlabAdapter.exchangeCode({ code: "c", redirectUri: REDIRECT_URI, codeVerifier: "v", callbackParams: {} }, ctx),
    ).rejects.toBeInstanceOf(AuthRevokedError);
  });
});

describe("refreshTokens", () => {
  it("sends the refresh token and redirect URI and returns the new pair, keeping the metadata", async () => {
    const { ctx, callsTo } = harness({ "POST /oauth/token": () => json(tokenRefreshed) });
    const refreshed = await gitlabAdapter.refreshTokens?.(credential, ctx);
    if (refreshed === undefined) throw new Error("gitlab must refresh tokens");

    expect(Object.fromEntries(new URLSearchParams(callsTo("POST", "/oauth/token")[0]?.body))).toEqual({
      client_id: "synthetic-app-id",
      client_secret: "synthetic-app-secret",
      grant_type: "refresh_token",
      refresh_token: "synthetic-gitlab-refresh-token",
      redirect_uri: REDIRECT_URI,
    });
    expect(refreshed.accessToken.reveal()).toBe(tokenRefreshed.access_token);
    expect(refreshed.refreshToken?.reveal()).toBe(tokenRefreshed.refresh_token);
    expect(refreshed.expiresAt).toEqual(new Date(NOW.getTime() + 7200 * 1000));
    expect(refreshed.scopes).toEqual(credential.scopes);
    expect(refreshed.metadata).toEqual(credential.metadata);
  });

  it("reports a refresh token GitLab already invalidated (invalid_grant) as revoked", async () => {
    const { ctx } = harness({ "POST /oauth/token": () => json({ error: "invalid_grant" }, 400) });
    await expect(gitlabAdapter.refreshTokens?.(credential, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("keeps other 400 token errors as invalid_response, not revoked", async () => {
    const { ctx } = harness({ "POST /oauth/token": () => json({ error: "invalid_request" }, 400) });
    await expect(gitlabAdapter.refreshTokens?.(credential, ctx)).rejects.toBeInstanceOf(InvalidResponseError);
  });

  it("rejects a refresh answer without a new refresh token, since the old one is already spent", async () => {
    const { refresh_token: _dropped, ...withoutRefresh } = tokenRefreshed;
    const { ctx } = harness({ "POST /oauth/token": () => json(withoutRefresh) });
    await expect(gitlabAdapter.refreshTokens?.(credential, ctx)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("refuses to refresh a credential without a refresh token and sends nothing", async () => {
    const { ctx, calls } = harness();
    const { refreshToken: _omitted, ...accessOnly } = credential;
    await expect(gitlabAdapter.refreshTokens?.(accessOnly, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
    expect(calls).toHaveLength(0);
  });
});

describe("revoke", () => {
  it("revokes the grant through the refresh token with client credentials", async () => {
    const { ctx, callsTo } = harness();
    await gitlabAdapter.revoke?.(credential, ctx);
    expect(Object.fromEntries(new URLSearchParams(callsTo("POST", "/oauth/revoke")[0]?.body))).toEqual({
      client_id: "synthetic-app-id",
      client_secret: "synthetic-app-secret",
      token: "synthetic-gitlab-refresh-token",
    });
  });

  it("falls back to the access token when no refresh token is stored", async () => {
    const { ctx, callsTo } = harness();
    const { refreshToken: _omitted, ...accessOnly } = credential;
    await gitlabAdapter.revoke?.(accessOnly, ctx);
    expect(new URLSearchParams(callsTo("POST", "/oauth/revoke")[0]?.body).get("token")).toBe("synthetic-gitlab-access-token");
  });
});

describe("listAccounts", () => {
  it("lists owned top-level namespaces only, a group and the personal namespace", async () => {
    const { ctx, callsTo } = harness();
    const accounts = await gitlabAdapter.listAccounts(credential, ctx);
    expect(accounts).toEqual([
      { externalId: "1", displayName: "example_user", kind: "user" },
      { externalId: "2", displayName: "group1", kind: "group" },
    ]);
    const [call] = callsTo("GET", "/api/v4/namespaces");
    expect(call?.url.searchParams.get("owned_only")).toBe("true");
    expect(call?.url.searchParams.get("top_level_only")).toBe("true");
    expect(call?.url.searchParams.get("page")).toBe("1");
  });

  it("stops after five full pages and warns that the list was cut", async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => ({ ...namespaces[1], id: index + 100, full_path: `group${index}` }));
    const { ctx, callsTo, warnings } = harness({ "GET /api/v4/namespaces": () => json(fullPage) });
    const accounts = await gitlabAdapter.listAccounts(credential, ctx);
    expect(callsTo("GET", "/api/v4/namespaces")).toHaveLength(5);
    expect(accounts).toHaveLength(500);
    expect(warnings).toContain("gitlab.namespaces_truncated");
  });
});

describe("sync", () => {
  it("reports compute minutes, the estimated quota, storage, and activity, all valid", async () => {
    const { ctx, callsTo } = harness();
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expectValid(result);

    expect(value(result, metricKeys.minutesUsed)).toBe(312);
    expect(metric(result, metricKeys.minutesUsed)).toMatchObject({
      kind: "usage",
      unit: "minutes",
      timeframe: { type: "period", start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z") },
      resetsAt: new Date("2026-12-01T00:00:00Z"),
      provenance: { source: "provider_api" },
    });
    expect(metric(result, metricKeys.minutesIncluded)).toMatchObject({
      kind: "included_allowance",
      value: 400,
      label: "Monthly compute minutes on the Free plan (estimated)",
      provenance: { source: "derived", pricingSource: PRICING_SOURCE },
    });
    expect(value(result, metricKeys.minutesRemaining)).toBe(88);
    expect(value(result, projectMinutesKey(9))).toBe(250);
    expect(value(result, projectMinutesKey(10))).toBe(62);
    expect(metric(result, metricKeys.storageUsed)).toMatchObject({ value: 3, unit: "GiB", timeframe: { type: "point", at: NOW } });
    expect(metric(result, metricKeys.storageLimit)).toMatchObject({ kind: "included_allowance", value: 10, unit: "GiB" });
    expect(result.partialErrors).toBeUndefined();

    const [graphql] = callsTo("POST", "/api/graphql");
    expect(JSON.parse(graphql?.body ?? "{}").variables).toEqual({
      fullPath: "group1",
      namespaceId: "gid://gitlab/Namespace/2",
      month: "2026-11-01",
      projects: 20,
    });

    expect(result.events.map((event) => [event.typeId, event.severity, event.title])).toEqual([
      ["gitlab.pipeline.failed", "critical", "Pipeline #12 failed on main in group1/html5-boilerplate"],
      ["gitlab.pipeline.succeeded", "success", "Pipeline #13 succeeded on new-pipeline in group1/html5-boilerplate"],
      ["gitlab.deployment.succeeded", "success", "Deployment to production succeeded in group1/html5-boilerplate"],
      ["gitlab.deployment.failed", "warning", "Deployment to staging failed in group1/html5-boilerplate"],
      ["gitlab.merge_request.merged", "success", "Merge request !1 merged in group1/html5-boilerplate"],
      ["gitlab.release.published", "success", "Release v0.2 published in group1/html5-boilerplate"],
    ]);
    // Merge request titles and every author field stay at GitLab.
    expect(JSON.stringify(result.events)).not.toMatch(/test1|Example User|example_user|user@example\.com/);
    expect(result.cursor).toBe(JSON.stringify({ v: 1, since: NOW.toISOString() }));
  });

  it("reads back to 00:00 UTC 62 days before on the first sync and ten minutes before the cursor after that", async () => {
    const first = harness();
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, first.ctx);
    expect(first.callsTo("GET", `${projectPath}/pipelines`)[0]?.url.searchParams.get("updated_after")).toBe(EVENTS_SINCE);
    // No page was full, so every list reached the start (#724).
    expect(result.eventsCoveredFrom).toBe(EVENTS_FROM);
    expect(JSON.parse(result.cursor ?? "")).toEqual({ v: 1, since: NOW.toISOString() });

    const next = harness();
    const cursor = JSON.stringify({ v: 1, since: "2026-11-05T11:00:00.000Z" });
    await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, cursor }, next.ctx);
    const params = (path: string) => next.callsTo("GET", `${projectPath}/${path}`)[0]?.url.searchParams;
    expect(Object.fromEntries(params("pipelines") ?? [])).toMatchObject({
      scope: "finished",
      updated_after: "2026-11-05T10:50:00.000Z",
      order_by: "updated_at",
    });
    // Deployments reject `updated_after` without `order_by=updated_at`.
    expect(Object.fromEntries(params("deployments") ?? [])).toMatchObject({
      updated_after: "2026-11-05T10:50:00.000Z",
      order_by: "updated_at",
    });
    expect(Object.fromEntries(params("merge_requests") ?? [])).toMatchObject({
      state: "merged",
      merged_after: "2026-11-05T10:50:00.000Z",
      order_by: "merged_at",
    });
  });

  it("drops releases older than the window and upcoming ones", async () => {
    const { ctx } = harness();
    const cursor = JSON.stringify({ v: 1, since: "2026-11-05T11:00:00.000Z" });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, cursor }, ctx);
    // v0.2 was released at 01:56, before the window; v0.3 is upcoming; v0.1 is years old.
    expect(result.events.filter((event) => event.typeId === "gitlab.release.published")).toEqual([]);
  });

  it("reads back to the backfill start again with a warning when the cursor is unreadable", async () => {
    const { ctx, callsTo, warnings } = harness();
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, cursor: "not json" }, ctx);
    expect(warnings).toContain("gitlab.sync.cursor_reset");
    expect(callsTo("GET", `${projectPath}/pipelines`)[0]?.url.searchParams.get("updated_after")).toBe(EVENTS_SINCE);
    expect(result.eventsCoveredFrom).toBe(EVENTS_FROM);
  });

  describe("activity from the backfill start (#724)", () => {
    const HOUR_MS = 3_600_000;
    const iso = (at: number) => new Date(at).toISOString();
    // 150 successful pipelines an hour apart: one page of 100 holds the newest 100.
    const times = Array.from({ length: 150 }, (_, index) => NOW.getTime() - (index + 1) * HOUR_MS);
    const oldestRead = iso(NOW.getTime() - 100 * HOUR_MS);

    /** GET /projects/:id/pipelines over `times`, newest first, after `updated_after` and before `updated_before`. */
    const pipelineHistory: Handler = (request) => {
      const after = Date.parse(request.url.searchParams.get("updated_after") ?? "");
      const before = request.url.searchParams.get("updated_before");
      const matching = times.filter((at) => at > after && (before === null || at < Date.parse(before))).sort((a, b) => b - a);
      return json(
        matching.slice(0, Number(request.url.searchParams.get("per_page"))).map((at) => ({
          id: at / 1000,
          iid: at / 1000,
          status: "success",
          ref: "main",
          web_url: `https://gitlab.com/group1/html5-boilerplate/-/pipelines/${at / 1000}`,
          updated_at: iso(at),
        })),
      );
    };
    const pipelineKeys = (result: SyncResult) => result.events.filter((event) => event.typeId === "gitlab.pipeline.succeeded").map((event) => event.dedupeKey);

    async function firstSync() {
      const { ctx } = harness({ [`GET ${projectPath}/pipelines`]: pipelineHistory });
      return gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, backfillFrom: EVENTS_FROM }, ctx);
    }

    it("keeps a full list's place uncovered, then is covered once a later sync reads it back to the start", async () => {
      const first = await firstSync();
      expect(first.eventsCoveredFrom).toBeUndefined();
      expect(JSON.parse(first.cursor ?? "")).toEqual({
        v: 1,
        since: NOW.toISOString(),
        backfill: { from: EVENTS_FROM, projects: { [String(PROJECT_ID)]: { pipelines: oldestRead } } },
      });

      const later = new Date(NOW.getTime() + HOUR_MS);
      const next = harness({ [`GET ${projectPath}/pipelines`]: pipelineHistory }, later);
      const second = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) }, next.ctx);
      // The newer page, then one page of the pipelines still to read, up to a second past the oldest read.
      expect(next.callsTo("GET", `${projectPath}/pipelines`).map((call) => [call.url.searchParams.get("updated_after"), call.url.searchParams.get("updated_before")])).toEqual([
        ["2026-11-05T11:50:00.000Z", null],
        [EVENTS_SINCE, iso(Date.parse(oldestRead) + 1000)],
      ]);
      // The other lists were read back to the start already: one newer page each.
      expect(next.callsTo("GET", `${projectPath}/deployments`)).toHaveLength(1);
      expect(second.eventsCoveredFrom).toBe(EVENTS_FROM);
      expect(JSON.parse(second.cursor ?? "")).toEqual({ v: 1, since: later.toISOString() });
      expect(checkSyncResult(gitlabAdapter, NAMESPACE_ID, second, { now: later })).toEqual([]);
      expect(new Set([...pipelineKeys(first), ...pipelineKeys(second)]).size).toBe(150);
    });

    it("reads a project no longer among the most recently active by its id (boundary)", async () => {
      const first = await firstSync();
      const next = harness({
        [`GET ${projectPath}/pipelines`]: pipelineHistory,
        [`GET /api/v4/groups/${NAMESPACE_ID}/projects`]: () => json([]),
        [`GET ${projectPath}`]: () => json(projects[0]),
      });
      const second = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) }, next.ctx);
      expect(next.callsTo("GET", `${projectPath}/pipelines`).map((call) => call.url.searchParams.get("updated_before"))).toEqual([iso(Date.parse(oldestRead) + 1000)]);
      expect(second.eventsCoveredFrom).toBe(EVENTS_FROM);
    });

    it("drops the backfill of a project that is gone, and is covered without it (boundary: 404)", async () => {
      const first = await firstSync();
      const next = harness({
        [`GET /api/v4/groups/${NAMESPACE_ID}/projects`]: () => json([]),
        [`GET ${projectPath}`]: () => json({ message: "404 Project Not Found" }, 404),
      });
      const second = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) }, next.ctx);
      expect(second.eventsCoveredFrom).toBe(EVENTS_FROM);
    });

    it("goes on to the next releases page when a full one is all after the start", async () => {
      const release = (index: number) => ({ tag_name: `v1.${index}`, released_at: iso(NOW.getTime() - (index + 1) * HOUR_MS) });
      const releasePages: Handler = (request) =>
        json(request.url.searchParams.get("page") === "2" ? [release(20)] : Array.from({ length: 20 }, (_, index) => release(index)));
      const { ctx } = harness({ [`GET ${projectPath}/releases`]: releasePages });
      const first = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
      expect(JSON.parse(first.cursor ?? "").backfill).toEqual({ from: EVENTS_FROM, projects: { [String(PROJECT_ID)]: { releases: 2 } } });

      const next = harness({ [`GET ${projectPath}/releases`]: releasePages }, new Date(NOW.getTime() + HOUR_MS));
      const second = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) }, next.ctx);
      expect(next.callsTo("GET", `${projectPath}/releases`).map((call) => call.url.searchParams.get("page"))).toEqual([null, "2"]);
      expect(second.events.some((event) => event.title.includes("v1.20"))).toBe(true);
      expect(second.eventsCoveredFrom).toBe(EVENTS_FROM);
    });
  });

  it("keeps the estimated quota but reports a partial error when GitLab hides usage from a non-owner", async () => {
    const { ctx } = harness({
      "POST /api/graphql": () => json({ data: { namespace: null, ciMinutesUsage: null, ciMinutesProjectMonthlyUsage: null } }),
    });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expectValid(result);
    expect(metric(result, metricKeys.minutesUsed)).toBeUndefined();
    expect(metric(result, metricKeys.minutesRemaining)).toBeUndefined();
    expect(metric(result, metricKeys.storageUsed)).toBeUndefined();
    expect(value(result, metricKeys.minutesIncluded)).toBe(400);
    expect(result.partialErrors).toHaveLength(1);
    expect(result.partialErrors?.[0]).toBeInstanceOf(PermissionMissingError);
    expect(result.partialErrors?.[0]?.missingScopes).toEqual(["read_api"]);
    // Activity still arrives.
    expect(result.events.length).toBeGreaterThan(0);
  });

  it("leaves out storage without a partial error when storage statistics are absent but minutes are present", async () => {
    const { ctx, infos } = harness({
      "POST /api/graphql": () =>
        json({ data: { ...usage.data, namespace: { actualSizeLimit: 10737418240, rootStorageStatistics: null } } }),
    });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expectValid(result);
    expect(result.partialErrors).toBeUndefined();
    expect(infos).toContain("gitlab.usage.storage_unavailable");
    expect(metric(result, metricKeys.storageUsed)).toBeUndefined();
    expect(metric(result, metricKeys.storageLimit)).toBeUndefined();
    expect(metric(result, metricKeys.minutesUsed)).toBeDefined();
  });

  it("fails the sync on a request-level GraphQL error and logs it by count only", async () => {
    const { ctx, warnings } = harness({
      "POST /api/graphql": () =>
        json({ data: null, errors: [{ message: "The resource that you are attempting to access does not exist" }] }),
    });
    await expect(gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx)).rejects.toBeInstanceOf(
      InvalidResponseError,
    );
    expect(warnings).toContain("gitlab.usage.graphql_errors");
  });

  it("fails the sync when one field errors beside data instead of reporting a missing scope", async () => {
    const { ctx, warnings } = harness({
      "POST /api/graphql": () =>
        json({ data: { ...usage.data, ciMinutesUsage: null }, errors: [{ message: "Internal server error" }] }),
    });
    await expect(gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx)).rejects.toBeInstanceOf(
      InvalidResponseError,
    );
    expect(warnings).toContain("gitlab.usage.graphql_errors");
  });

  it("counts a month with no usage row yet as zero minutes used", async () => {
    const { ctx } = harness({
      "POST /api/graphql": () =>
        json({ data: { ...usage.data, ciMinutesUsage: { nodes: [] }, ciMinutesProjectMonthlyUsage: { nodes: [] } } }),
    });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expect(value(result, metricKeys.minutesUsed)).toBe(0);
    expect(value(result, metricKeys.minutesRemaining)).toBe(400);
  });

  it.each([
    ["a trial plan", "ultimate_trial"],
    ["no plan", null],
  ])("gives no estimated quota for %s", async (_title, plan) => {
    const { ctx } = harness({ [`GET /api/v4/namespaces/${NAMESPACE_ID}`]: () => json({ ...namespaceGroup, plan }) });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expectValid(result);
    expect(metric(result, metricKeys.minutesIncluded)).toBeUndefined();
    expect(metric(result, metricKeys.minutesRemaining)).toBeUndefined();
    expect(value(result, metricKeys.minutesUsed)).toBe(312);
  });

  it("never goes below zero minutes left once purchased minutes are in use", async () => {
    const { ctx } = harness({
      "POST /api/graphql": () =>
        json({ data: { ...usage.data, ciMinutesUsage: { nodes: [{ monthIso8601: "2026-11-01", minutes: 455 }] } } }),
    });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expect(value(result, metricKeys.minutesRemaining)).toBe(0);
  });

  it("shows no storage limit when GitLab reports none", async () => {
    const { ctx } = harness({
      "POST /api/graphql": () =>
        json({ data: { ...usage.data, namespace: { actualSizeLimit: 0, rootStorageStatistics: { storageSize: 0 } } } }),
    });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expect(metric(result, metricKeys.storageLimit)).toBeUndefined();
    expect(value(result, metricKeys.storageUsed)).toBe(0);
  });

  it("rejects a project id that is not a GitLab global id", async () => {
    const { ctx } = harness({
      "POST /api/graphql": () =>
        json({
          data: {
            ...usage.data,
            ciMinutesProjectMonthlyUsage: { nodes: [{ minutes: 1, project: { id: "42", fullPath: "group1/x" } }] },
          },
        }),
    });
    await expect(gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx)).rejects.toBeInstanceOf(
      InvalidResponseError,
    );
  });

  it("reads a personal namespace's projects through the user's projects", async () => {
    const personal = { ...namespaces[0] };
    const { ctx, callsTo } = harness({
      "GET /api/v4/namespaces/1": () => json(personal),
      "GET /api/v4/users/example_user/projects": () => json([]),
    });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: "1" }, ctx);
    expect(callsTo("GET", "/api/v4/users/example_user/projects")[0]?.url.searchParams.get("per_page")).toBe(
      String(MAX_ACTIVITY_PROJECTS),
    );
    expect(result.events).toEqual([]);
  });

  it("asks for subgroup projects of a group, excluding shared and archived ones", async () => {
    const { ctx, callsTo } = harness();
    await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expect(Object.fromEntries(callsTo("GET", `/api/v4/groups/${NAMESPACE_ID}/projects`)[0]?.url.searchParams ?? [])).toEqual({
      archived: "false",
      simple: "true",
      order_by: "last_activity_at",
      sort: "desc",
      per_page: String(MAX_ACTIVITY_PROJECTS),
      include_subgroups: "true",
      with_shared: "false",
    });
  });

  it.each([
    ["403, CI/CD disabled", 403],
    ["404, feature off", 404],
  ])("skips one project endpoint on %s and keeps the rest", async (_title, status) => {
    const { ctx } = harness({ [`GET ${projectPath}/pipelines`]: () => json({ message: "403 Forbidden" }, status) });
    const result = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expect(result.events.some((event) => event.typeId.startsWith("gitlab.pipeline."))).toBe(false);
    expect(result.events.some((event) => event.typeId.startsWith("gitlab.deployment."))).toBe(true);
    expect(result.partialErrors).toBeUndefined();
  });

  it("fails the sync as revoked when the token is rejected", async () => {
    const { ctx } = harness({ [`GET /api/v4/namespaces/${NAMESPACE_ID}`]: () => json({ message: "401 Unauthorized" }, 401) });
    await expect(gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx)).rejects.toBeInstanceOf(AuthRevokedError);
  });

  it("passes a 429 on with GitLab's Retry-After", async () => {
    const { ctx } = harness({ [`GET ${projectPath}/releases`]: () => json({}, 429, { "Retry-After": "30" }) });
    await expect(gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx)).rejects.toMatchObject({
      constructor: RateLimitedError,
      retryAfterMs: 30_000,
    });
  });

  it("warns when a project page is full, because older items were not read", async () => {
    const full = Array.from({ length: 100 }, (_, index) => ({ ...pipelines[1], id: 1000 + index, iid: 1000 + index }));
    const { ctx, warnings } = harness({ [`GET ${projectPath}/pipelines`]: () => json(full) });
    await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, ctx);
    expect(warnings).toContain("gitlab.activity.page_full");
  });

  it("refuses an external account that is not a namespace id before any request", async () => {
    const { ctx, calls } = harness();
    await expect(gitlabAdapter.sync({ credential, externalAccountId: "../user" }, ctx)).rejects.toBeInstanceOf(InvalidResponseError);
    expect(calls).toHaveLength(0);
  });
});

describe("event builders", () => {
  const project = { id: 9, path_with_namespace: "group1/app", default_branch: "main" };

  it("marks a failed production deployment critical and a review app failure a warning", () => {
    const base = { id: 1, iid: 1, ref: "main", updated_at: NOW };
    const production = deploymentEvent(project, { ...base, status: "failed", environment: { id: 1, name: "production" } }, "2");
    const review = deploymentEvent(project, { ...base, status: "failed", environment: { id: 2, name: "review/fix-login" } }, "2");
    expect(production?.severity).toBe("critical");
    expect(review?.severity).toBe("warning");
    expect(deploymentEvent(project, { ...base, status: "running", environment: { id: 1, name: "production" } }, "2")).toBeUndefined();
  });

  it("warns, not alarms, on a failed pipeline off the default branch", () => {
    const failed = pipelineEvent(project, { id: 1, iid: 1, status: "failed", ref: "feature/x", web_url: "", updated_at: NOW }, "2");
    expect(failed?.severity).toBe("warning");
    // A missing or non-https link is left out rather than stored.
    expect(failed?.url).toBeUndefined();
  });

  it("shortens very long project paths and refs with an ellipsis so titles stay valid", () => {
    const long = { ...project, path_with_namespace: `group/${"a".repeat(300)}` };
    const event = pipelineEvent(long, { id: 1, iid: 1, status: "success", ref: "b".repeat(300), web_url: "", updated_at: NOW }, "2");
    expect(event?.title.length).toBeLessThanOrEqual(200);
    expect(event?.title).toContain("…");
    const events = validateAdapterEvents(gitlabAdapter.eventTypes, [event]);
    expect(events.ok).toBe(true);
  });
});

describe("webhooks", () => {
  const descriptor = gitlabAdapter.webhooks;
  if (descriptor === undefined) throw new Error("GitLab declares webhooks");
  // A secret shaped like the ones StackDash makes (`newWebhookSecret`: 32 random bytes, base64url).
  const SECRET_KEY = Buffer.from("synthetic-gitlab-webhook-key-32b");
  const SECRET = new Secret(SECRET_KEY.toString("base64url"));
  // The `signing_token` automatic setup sends: `whsec_` and the standard base64 of the 32 bytes.
  const SIGNING_TOKEN = `whsec_${SECRET_KEY.toString("base64")}`;
  const DELIVERY_ID = "f5e5f430-f57b-4e6e-9fac-d9128cd7232f";
  const connection: WebhookConnection = { accounts: [{ externalId: NAMESPACE_ID, displayName: "group1" }] };
  const encoder = new TextEncoder();

  const delivery = (body: unknown, headers: Record<string, string> = { [GITLAB_TOKEN_HEADER]: SECRET.reveal(), "webhook-id": DELIVERY_ID }) => ({
    headers: new Headers(headers),
    rawBody: encoder.encode(typeof body === "string" ? body : JSON.stringify(body)),
  });
  // `null`: a delivery with no connection, as to an app-level URL.
  const parse = (body: unknown, accounts: WebhookConnection | null = connection) => {
    const { ctx, warnings } = harness();
    return { outcome: descriptor.parse(delivery(body), ctx, accounts ?? undefined), warnings };
  };
  const events = (outcome: WebhookOutcome) => (outcome.kind === "events" ? outcome.events : []);

  describe("verify", () => {
    it("accepts the secret token and takes webhook-id as the delivery id", () => {
      expect(descriptor.verify(delivery(webhookPipeline), SECRET, NOW)).toEqual({ ok: true, deliveryId: DELIVERY_ID });
    });

    it("reads Idempotency-Key, which carries the same id, when webhook-id is absent (GitLab before 19.0)", () => {
      const request = delivery(webhookPipeline, { [GITLAB_TOKEN_HEADER]: SECRET.reveal(), "Idempotency-Key": DELIVERY_ID });
      expect(descriptor.verify(request, SECRET, NOW)).toEqual({ ok: true, deliveryId: DELIVERY_ID });
    });

    it.each([
      ["missing", {}, "missing_signature"],
      ["empty", { [GITLAB_TOKEN_HEADER]: "" }, "missing_signature"],
      ["wrong, same length", { [GITLAB_TOKEN_HEADER]: `${SECRET.reveal().slice(0, -1)}x` }, "bad_signature"],
      ["wrong, shorter", { [GITLAB_TOKEN_HEADER]: "short" }, "bad_signature"],
    ] as const)("refuses a %s token (boundary)", (_name, headers, reason) => {
      expect(descriptor.verify(delivery(webhookPipeline, { ...headers, "webhook-id": DELIVERY_ID }), SECRET, NOW)).toEqual({ ok: false, reason });
    });

    it.each([
      ["no delivery id", {}],
      ["a blank one", { "webhook-id": " " }],
      ["one over 200 characters", { "webhook-id": "a".repeat(201) }],
    ])("refuses %s as malformed, because it cannot be deduplicated (boundary)", (_name, headers) => {
      expect(descriptor.verify(delivery(webhookPipeline, { [GITLAB_TOKEN_HEADER]: SECRET.reveal(), ...headers }), SECRET, NOW)).toEqual({
        ok: false,
        reason: "malformed",
      });
    });

    // Signed the way GitLab's "Verify the signature" steps and Python example describe: strip
    // `whsec_`, base64-decode the rest, HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{body}`,
    // base64, prefixed `v1,`. Written out here rather than through the shared verifier's own
    // signer, so a drift between the two is caught.
    const gitlabSignature = (signingToken: string, id: string, timestamp: string, body: string) =>
      `v1,${createHmac("sha256", Buffer.from(signingToken.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
    const NOW_SECONDS = String(NOW.getTime() / 1000);
    const BODY = JSON.stringify(webhookPipeline);
    const signedHeaders = (overrides: Record<string, string> = {}) => ({
      "webhook-id": DELIVERY_ID,
      "webhook-timestamp": NOW_SECONDS,
      "webhook-signature": gitlabSignature(SIGNING_TOKEN, DELIVERY_ID, NOW_SECONDS, BODY),
      ...overrides,
    });

    it("accepts a delivery signed with the signing token automatic setup sends, and takes webhook-id as the delivery id", () => {
      expect(descriptor.verify(delivery(BODY, signedHeaders()), SECRET, NOW)).toEqual({ ok: true, deliveryId: DELIVERY_ID });
    });

    it("accepts one matching entry among several space-separated signatures", () => {
      const good = gitlabSignature(SIGNING_TOKEN, DELIVERY_ID, NOW_SECONDS, BODY);
      const request = delivery(BODY, signedHeaders({ "webhook-signature": `v1,${Buffer.alloc(32).toString("base64")} ${good}` }));
      expect(descriptor.verify(request, SECRET, NOW)).toEqual({ ok: true, deliveryId: DELIVERY_ID });
    });

    it.each([
      ["299 seconds old", -299],
      ["exactly 300 seconds old", -300],
      ["300 seconds ahead", 300],
    ])("accepts a timestamp %s, inside the five minute window (boundary)", (_name, offsetSeconds) => {
      const timestamp = String(Number(NOW_SECONDS) + offsetSeconds);
      const headers = signedHeaders({ "webhook-timestamp": timestamp, "webhook-signature": gitlabSignature(SIGNING_TOKEN, DELIVERY_ID, timestamp, BODY) });
      expect(descriptor.verify(delivery(BODY, headers), SECRET, NOW)).toEqual({ ok: true, deliveryId: DELIVERY_ID });
    });

    it.each([
      ["301 seconds old", -301],
      ["301 seconds ahead", 301],
    ])("refuses a correctly signed delivery whose timestamp is %s as stale (boundary)", (_name, offsetSeconds) => {
      const timestamp = String(Number(NOW_SECONDS) + offsetSeconds);
      const headers = signedHeaders({ "webhook-timestamp": timestamp, "webhook-signature": gitlabSignature(SIGNING_TOKEN, DELIVERY_ID, timestamp, BODY) });
      expect(descriptor.verify(delivery(BODY, headers), SECRET, NOW)).toEqual({ ok: false, reason: "stale" });
    });

    it.each([
      ["signed with another token", { "webhook-signature": gitlabSignature(`whsec_${Buffer.alloc(32, 1).toString("base64")}`, DELIVERY_ID, NOW_SECONDS, BODY) }, "bad_signature"],
      ["signed over another body", { "webhook-signature": gitlabSignature(SIGNING_TOKEN, DELIVERY_ID, NOW_SECONDS, `${BODY} `) }, "bad_signature"],
      ["replayed under a new delivery id", { "webhook-id": "a-new-delivery-id" }, "bad_signature"],
      ["wrongly signed, beside the right secret token", { "webhook-signature": "v1,AAAA", [GITLAB_TOKEN_HEADER]: SECRET.reveal() }, "bad_signature"],
      ["signed with an empty signature header", { "webhook-signature": "" }, "missing_signature"],
      ["signed without a timestamp", { "webhook-timestamp": "" }, "missing_signature"],
      ["signed without a webhook-id", { "webhook-id": "" }, "malformed"],
    ] as const)("refuses a delivery %s, never falling back to the token (boundary)", (_name, overrides, reason) => {
      expect(descriptor.verify(delivery(BODY, signedHeaders(overrides)), SECRET, NOW)).toEqual({ ok: false, reason });
    });
  });

  describe("parse", () => {
    it("maps each documented delivery onto the sync's event, with the same dedupe key a poll gives it", async () => {
      const pushed = [webhookPipeline, webhookDeployment, webhookMergeRequestMerged, webhookRelease].flatMap((body) => events(parse(body).outcome));
      expect(pushed.map((event) => [event.typeId, event.severity, event.title, event.dedupeKey])).toEqual([
        ["gitlab.pipeline.failed", "critical", "Pipeline #12 failed on main in group1/html5-boilerplate", "gitlab.pipeline:9:47:failed"],
        ["gitlab.deployment.succeeded", "success", "Deployment to production succeeded in group1/html5-boilerplate", "gitlab.deployment:9:41:success"],
        ["gitlab.merge_request.merged", "success", "Merge request !1 merged in group1/html5-boilerplate", "gitlab.merge_request:9:1"],
        ["gitlab.release.published", "success", "Release v0.2 published in group1/html5-boilerplate", "gitlab.release:9:v0.2"],
      ]);
      const validated = validateAdapterEvents(gitlabAdapter.eventTypes, pushed);
      expect(validated.ok ? [] : validated.issues).toEqual([]);
      expect(pushed.every((event) => event.externalAccountId === NAMESPACE_ID)).toBe(true);

      // A poll of the same project stores these under the same keys, so each shows once.
      const polled = await gitlabAdapter.sync({ credential, externalAccountId: NAMESPACE_ID }, harness().ctx);
      const polledKeys = new Set(polled.events.map((event) => event.dedupeKey));
      expect(pushed.filter((event) => !polledKeys.has(event.dedupeKey))).toEqual([]);
    });

    it("names the project it came from as the source, and keeps no names, emails, titles, or commit messages", () => {
      const { outcome } = parse(webhookMergeRequestMerged);
      expect(outcome).toMatchObject({ kind: "events", externalAccountId: NAMESPACE_ID, source: { id: "9", name: "group1/html5-boilerplate" } });
      expect(JSON.stringify(outcome)).not.toMatch(/Example User|example_user|user@example\.com|Synthetic merge request title|Synthetic description/);
    });

    it("leaves out the deployment body a poll adds, since a delivery has no iid or ref", () => {
      const [event] = events(parse(webhookDeployment).outcome);
      expect(event?.body).toBeUndefined();
      expect(event?.occurredAt).toEqual(new Date("2026-11-05T07:38:12.000Z"));
    });

    it("matches the project's top-level namespace to the connection's account whatever its case, through subgroups", () => {
      const body = { ...webhookPipeline, project: { ...webhookPipeline.project, path_with_namespace: "Group1/sub/app" } };
      expect(parse(body).outcome).toMatchObject({ kind: "events", externalAccountId: NAMESPACE_ID });
    });

    it.each([
      ["a project in a namespace the connection does not include", { ...webhookPipeline, project: { ...webhookPipeline.project, path_with_namespace: "other/app" } }, connection],
      ["a delivery with no connection to match (boundary: app-level URL)", webhookPipeline, null],
      ["a connection that includes no account (boundary: empty)", webhookPipeline, { accounts: [] }],
    ] as const)("ignores %s, without naming a source the panel would list as delivering", (_name, body, accounts) => {
      const { outcome } = parse(body, accounts);
      expect(outcome).toEqual({ kind: "ignored", reason: "project is outside the connection's namespaces" });
    });

    it.each([
      ["a running pipeline", { ...webhookPipeline, object_attributes: { ...webhookPipeline.object_attributes, status: "running", finished_at: null } }],
      ["a canceled pipeline", { ...webhookPipeline, object_attributes: { ...webhookPipeline.object_attributes, status: "canceled" } }],
      ["a deployment that started", { ...webhookDeployment, status: "running" }],
      ["an approved deployment", { ...webhookDeployment, status: "approved" }],
      ["an update to a merged merge request", { ...webhookMergeRequestMerged, object_attributes: { ...webhookMergeRequestMerged.object_attributes, action: "update" } }],
      ["a deleted release", { ...webhookRelease, action: "delete" }],
      ["an upcoming release", { ...webhookRelease, released_at: "2026-12-01T00:00:00.000Z" }],
      ["a push", { ...webhookPipeline, object_kind: "push" }],
    ])("ignores %s, which is not on the timeline", (_name, body) => {
      expect(parse(body).outcome).toMatchObject({ kind: "ignored", source: { id: "9" } });
    });

    it("ignores a body that is not JSON or names no project, without a source", () => {
      expect(parse("not json").outcome).toEqual({ kind: "ignored", reason: "not a GitLab project delivery" });
      expect(parse({ object_kind: "pipeline" }).outcome).toEqual({ kind: "ignored", reason: "not a GitLab project delivery" });
    });

    it("warns by kind only when a subscribed delivery no longer reads, because GitLab changed it", () => {
      const { outcome, warnings } = parse({ ...webhookPipeline, object_attributes: { id: "forty-seven" } });
      expect(outcome).toMatchObject({ kind: "ignored", reason: "not a delivery GitLab maps" });
      expect(warnings).toEqual(["gitlab.webhook.unreadable"]);
    });

    it("reads a time written the older Ruby way (2016-08-12 15:23:28 UTC)", () => {
      const body = { ...webhookPipeline, object_attributes: { ...webhookPipeline.object_attributes, finished_at: "2026-11-05 09:32:35 UTC" } };
      expect(events(parse(body).outcome)[0]?.occurredAt).toEqual(new Date("2026-11-05T09:32:35Z"));
    });

    it("dates a merge without merged_at (GitLab before 19.1) by its update", () => {
      const attributes = { ...webhookMergeRequestMerged.object_attributes, merged_at: null };
      const [event] = events(parse({ ...webhookMergeRequestMerged, object_attributes: attributes }).outcome);
      expect(event?.occurredAt).toEqual(new Date("2026-11-05T11:16:18.000Z"));
    });
  });

  describe("automatic setup", () => {
    const registration = descriptor.registration;
    const automatic = registration.kind === "connection" ? registration.setup.automatic : undefined;
    if (automatic?.per !== "source") throw new Error("GitLab sets up one webhook per project");
    const setup: PerSourceWebhookSetup = automatic;
    const writeCredential: OAuthCredential = { ...credential, scopes: ["read_api", "read_user", "api"] };
    const URL_ = "https://stackdash.example.com/api/webhooks/gitlab/1b0d4c3e-7f53-4a7e-9b55-2b6f0f6e9b11";

    it("lists the projects each included namespace's sync reads", async () => {
      const { ctx, callsTo } = harness();
      expect(await setup.listSources({ credential: writeCredential, externalAccountIds: [NAMESPACE_ID] }, ctx)).toEqual([
        { id: "9", name: "group1/html5-boilerplate" },
      ]);
      const [projectsCall] = callsTo("GET", `/api/v4/groups/${NAMESPACE_ID}/projects`);
      expect(projectsCall?.url.searchParams.get("per_page")).toBe(String(MAX_ACTIVITY_PROJECTS));
      expect(await setup.listSources({ credential: writeCredential, externalAccountIds: [] }, ctx)).toEqual([]);
    });

    it("refuses an account that is not a namespace id before any request", async () => {
      const { ctx, calls } = harness();
      await expect(setup.listSources({ credential: writeCredential, externalAccountIds: ["../users"] }, ctx)).rejects.toThrow(TypeError);
      expect(calls).toHaveLength(0);
    });

    it("adds a project webhook with the URL, the secret as its signing token, and the four triggers, and no push events", async () => {
      const { ctx, callsTo } = harness({ [`POST ${projectPath}/hooks`]: () => json({ id: 17, url: URL_ }, 201) });
      expect(await setup.create({ credential: writeCredential, url: URL_, secret: SECRET, sourceId: "9" }, ctx)).toEqual({ webhookId: "17" });
      const [call] = callsTo("POST", `${projectPath}/hooks`);
      const body: unknown = JSON.parse(call?.body ?? "{}");
      expect(body).toMatchObject({
        url: URL_,
        signing_token: SIGNING_TOKEN,
        enable_ssl_verification: true,
        pipeline_events: true,
        deployment_events: true,
        releases_events: true,
        merge_requests_events: true,
        push_events: false,
      });
      // No secret token: GitLab would send it in plain text beside every signed delivery.
      expect(body).not.toHaveProperty("token");
    });

    it.each([
      ["31 bytes", Buffer.alloc(31, 7).toString("base64url")],
      ["33 bytes", Buffer.alloc(33, 7).toString("base64url")],
      ["a value that is not base64", "!"],
    ])("refuses a secret of %s before any request, because GitLab takes only a 32-byte signing token (boundary)", async (_name, value) => {
      const { ctx, calls } = harness();
      await expect(setup.create({ credential: writeCredential, url: URL_, secret: new Secret(value), sourceId: "9" }, ctx)).rejects.toThrow(TypeError);
      expect(calls).toHaveLength(0);
    });

    it("reports a project where the user lacks the Maintainer role as a missing permission", async () => {
      const { ctx } = harness({ [`POST ${projectPath}/hooks`]: () => json({ message: "403 Forbidden" }, 403) });
      await expect(setup.create({ credential: writeCredential, url: URL_, secret: SECRET, sourceId: "9" }, ctx)).rejects.toThrow(PermissionMissingError);
    });

    it.each([
      ["deleted (204)", 204],
      ["already gone (404)", 404],
    ])("deletes the webhook, and treats one %s as removed", async (_name, status) => {
      const { ctx, callsTo } = harness({ [`DELETE ${projectPath}/hooks/17`]: () => new Response(null, { status }) });
      await expect(setup.remove({ credential: writeCredential, webhookId: "17", sourceId: "9" }, ctx)).resolves.toBeUndefined();
      expect(callsTo("DELETE", `${projectPath}/hooks/17`)).toHaveLength(1);
    });

    it("fails the deletion when GitLab is unavailable, so the user gets the steps by hand", async () => {
      const { ctx } = harness({ [`DELETE ${projectPath}/hooks/17`]: () => new Response(null, { status: 503 }) });
      await expect(setup.remove({ credential: writeCredential, webhookId: "17", sourceId: "9" }, ctx)).rejects.toThrow(ProviderUnavailableError);
    });

    describe("update (#617)", () => {
      const { update } = setup;
      if (update === undefined) throw new Error("GitLab updates webhooks an older build made");
      const input = { credential: writeCredential, url: URL_, secret: SECRET, sourceId: "9", webhookId: "17" };
      // The webhook as GitLab answers the update, with what it now holds (GitLab 19.0).
      const updated = (tokens: Readonly<{ token_present: boolean; signing_token_present: boolean }>) => () =>
        json({ id: 17, url: URL_, ...tokens });

      it("sends the URL it is given, the secret as the signing token, and an empty secret token", async () => {
        const { ctx, callsTo } = harness({ [`PUT ${projectPath}/hooks/17`]: updated({ token_present: false, signing_token_present: true }) });
        await expect(update(input, ctx)).resolves.toBeUndefined();
        const [call] = callsTo("PUT", `${projectPath}/hooks/17`);
        // `url` is required by the update; an empty `token` stops GitLab sending X-Gitlab-Token.
        expect(JSON.parse(call?.body ?? "{}")).toEqual({ url: URL_, signing_token: SIGNING_TOKEN, token: "" });
      });

      it.each([
        ["still holds a secret token", { token_present: true, signing_token_present: true }],
        ["holds no signing token", { token_present: false, signing_token_present: false }],
      ])("fails when GitLab answers that the webhook %s, so the mark stays (boundary)", async (_name, tokens) => {
        const { ctx } = harness({ [`PUT ${projectPath}/hooks/17`]: updated(tokens) });
        await expect(update(input, ctx)).rejects.toThrow(InvalidResponseError);
      });

      it("treats a 404 as a deleted webhook when the project is still readable, which needs nothing", async () => {
        const { ctx, callsTo } = harness({
          [`PUT ${projectPath}/hooks/17`]: () => json({ message: "404 Not found" }, 404),
          [`GET ${projectPath}`]: () => json({ id: 9 }),
        });
        await expect(update(input, ctx)).resolves.toBeUndefined();
        expect(callsTo("GET", projectPath)).toHaveLength(1);
      });

      it("fails on a 404 when the project is out of reach too, since the webhook may still send the secret (boundary)", async () => {
        const { ctx } = harness({
          [`PUT ${projectPath}/hooks/17`]: () => json({ message: "404 Project Not Found" }, 404),
          [`GET ${projectPath}`]: () => json({ message: "404 Project Not Found" }, 404),
        });
        await expect(update(input, ctx)).rejects.toThrow(InvalidResponseError);
      });

      it.each([
        ["unavailable (503)", 503, ProviderUnavailableError],
        ["refusing the role (403)", 403, PermissionMissingError],
      ])("fails when GitLab is %s, so the mark stays and the next sync tries again (boundary)", async (_name, status, error) => {
        const { ctx } = harness({ [`PUT ${projectPath}/hooks/17`]: () => json({ message: "refused" }, status) });
        await expect(update(input, ctx)).rejects.toThrow(error);
      });

      it("refuses ids that are not numbers and a secret that is not 32 bytes before any request (boundary)", async () => {
        const { ctx, calls } = harness();
        await expect(update({ ...input, webhookId: "17/../1" }, ctx)).rejects.toThrow(TypeError);
        await expect(update({ ...input, sourceId: "" }, ctx)).rejects.toThrow(TypeError);
        await expect(update({ ...input, secret: new Secret(Buffer.alloc(31, 7).toString("base64url")) }, ctx)).rejects.toThrow(TypeError);
        expect(calls).toHaveLength(0);
      });
    });

    it("refuses ids that are not numbers before any request (boundary)", async () => {
      const { ctx, calls } = harness();
      await expect(setup.create({ credential: writeCredential, url: URL_, secret: SECRET, sourceId: "9/../1" }, ctx)).rejects.toThrow(TypeError);
      await expect(setup.remove({ credential: writeCredential, webhookId: "", sourceId: "9" }, ctx)).rejects.toThrow(TypeError);
      expect(calls).toHaveLength(0);
    });
  });
});
