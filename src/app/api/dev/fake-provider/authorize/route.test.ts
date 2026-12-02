import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fakeAdapter } from "@/lib/adapters/fake";
import { SIMULATED_CODE_PREFIX, simulatedAdapters } from "@/lib/adapters/simulated";
import { SIMULATED_SCOPE, simulatedCredentialMetadata } from "@/lib/adapters/simulated/marker";
import { SIMULATED_WEBHOOK_WRITE_SCOPE } from "@/lib/adapters/simulated/webhooks";
import { Secret, type OAuthCredential } from "@/lib/adapters/types";
import { newStateToken } from "@/lib/connections/oauth-state";
import { DecryptionFailedError, UnknownEncryptionKeyError } from "@/lib/crypto/credentials";
import { loadCredential } from "@/lib/data/credentials";
import { logError } from "@/lib/log/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Database } from "@/lib/supabase/database.types";

import { GET } from "./route";

vi.mock("@/lib/supabase/admin");
vi.mock("@/lib/data/credentials", () => ({ loadCredential: vi.fn() }));
vi.mock("@/lib/log/logger", () => ({ logError: vi.fn(() => "ref-529") }));

const ORIGIN = "http://localhost:3000";
const CALLBACK = `${ORIGIN}/api/connections/fake/callback`;

function authorizeRequest(params: Record<string, string>): Request {
  const url = new URL("/api/dev/fake-provider/authorize", ORIGIN);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return new Request(url);
}

const validParams = { state: "state-123", redirect_uri: CALLBACK, scope: "usage:read admin" };

function location(response: Response): URL {
  const header = response.headers.get("location");
  if (header === null) throw new Error("expected a redirect");
  return new URL(header);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("GET /api/dev/fake-provider/authorize guard", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["0", "0"],
    ["true", "true"],
    ["padded 1", " 1"],
  ])("answers 404 when STACKDASH_ENABLE_FAKE_PROVIDER is %s", async (_title, value) => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", value);
    const response = await GET(authorizeRequest(validParams));
    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
  });
});

describe("GET /api/dev/fake-provider/authorize when enabled", () => {
  it("redirects to the fake callback with a fake code, the state, and every requested scope", async () => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const response = await GET(authorizeRequest(validParams));
    expect(response.status).toBe(302);
    const target = location(response);
    expect(`${target.origin}${target.pathname}`).toBe(CALLBACK);
    expect(target.searchParams.get("state")).toBe("state-123");
    expect(target.searchParams.get("code")).toMatch(/^fake-[0-9a-f-]{36}$/);
    expect(target.searchParams.get("granted_scope")).toBe("usage:read admin");
    expect(target.searchParams.has("mode")).toBe(false);
  });

  it("issues a different code on each approval", async () => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const first = location(await GET(authorizeRequest(validParams))).searchParams.get("code");
    const second = location(await GET(authorizeRequest(validParams))).searchParams.get("code");
    expect(first).not.toBe(second);
  });

  it("omits a declined scope from granted_scope", async () => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const target = location(await GET(authorizeRequest({ ...validParams, decline: "usage:read" })));
    expect(target.searchParams.get("granted_scope")).toBe("admin");
  });

  it("simulates cancel with error=access_denied and no code", async () => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const target = location(await GET(authorizeRequest({ ...validParams, error: "access_denied" })));
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.get("state")).toBe("state-123");
    expect(target.searchParams.has("code")).toBe(false);
  });

  it("forwards a valid mode to the callback", async () => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const target = location(await GET(authorizeRequest({ ...validParams, mode: "unavailable" })));
    expect(target.searchParams.get("mode")).toBe("unavailable");
  });

  it.each([
    ["redirect_uri missing", { state: "s", scope: "usage:read" }],
    ["redirect_uri on another origin", { ...validParams, redirect_uri: "https://evil.example/api/connections/fake/callback" }],
    ["redirect_uri on another path", { ...validParams, redirect_uri: `${ORIGIN}/api/connections/vercel/callback` }],
    ["redirect_uri with a query", { ...validParams, redirect_uri: `${CALLBACK}?next=/admin` }],
    ["redirect_uri not a URL", { ...validParams, redirect_uri: "not a url" }],
    ["state missing", { redirect_uri: CALLBACK, scope: "usage:read" }],
    ["state empty", { ...validParams, state: "" }],
    ["scope missing", { state: "s", redirect_uri: CALLBACK }],
    ["unknown scope", { ...validParams, scope: "usage:read write:all" }],
    ["unknown declined scope", { ...validParams, decline: "billing" }],
    ["unsupported error", { ...validParams, error: "server_error" }],
    ["unknown mode", { ...validParams, mode: "explode" }],
  ])("answers 400 without redirecting when %s", async (_title, params) => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const response = await GET(authorizeRequest(params));
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });
});

describe("connect round trip through the route", () => {
  it("buildAuthorizeUrl -> route -> exchangeCode yields a credential with the granted scopes", async () => {
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const authorizeUrl = fakeAdapter.buildAuthorizeUrl({
      client: { clientId: "fake-client", clientSecret: new Secret("fake-client-secret"), extra: {} },
      state: "state-xyz",
      redirectUri: CALLBACK,
    });
    authorizeUrl.searchParams.set("decline", "admin");
    authorizeUrl.searchParams.set("mode", "rate_limited");
    const target = location(await GET(new Request(authorizeUrl)));
    const callbackParams = Object.fromEntries(target.searchParams);
    const code = callbackParams.code;
    if (code === undefined) throw new Error("expected a code");

    const credential = await fakeAdapter.exchangeCode(
      { code, redirectUri: CALLBACK, callbackParams },
      {
        fetch: vi.fn(() => Promise.reject(new Error("network is not allowed"))),
        now: () => new Date("2026-10-02T15:00:00.000Z"),
        timeoutMs: 5000,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        client: { clientId: "fake-client", clientSecret: new Secret("fake-client-secret"), extra: {} },
      },
    );
    expect(credential.scopes).toEqual(["usage:read"]);
    expect(credential.metadata).toEqual({ mode: "rate_limited" });
    expect(fakeAdapter.detectMissingPermissions(credential)).toEqual([]);
  });
});

const STRIPE_CALLBACK = `${ORIGIN}/api/connections/stripe/callback`;
const GITLAB_CALLBACK = `${ORIGIN}/api/connections/gitlab/callback`;
const simulatedParams = { provider: "stripe", state: "state-sim", redirect_uri: STRIPE_CALLBACK, scope: SIMULATED_SCOPE };

describe("GET /api/dev/fake-provider/authorize?provider=<live id> guard", () => {
  it.each([
    ["unset", undefined, undefined],
    ["0", "0", undefined],
    ["true", "true", undefined],
    ["padded 1", " 1", undefined],
    ["1 on Vercel production", "1", "production"],
  ])("answers 404 when STACKDASH_SIMULATE_PROVIDERS is %s", async (_title, value, vercelEnv) => {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", value);
    vi.stubEnv("VERCEL_ENV", vercelEnv);
    // The fake provider's flag does not open the simulated screen.
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "1");
    const response = await GET(authorizeRequest(simulatedParams));
    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
  });

  it("does not open the fake provider's screen with only the simulation flag", async () => {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", "1");
    vi.stubEnv("STACKDASH_ENABLE_FAKE_PROVIDER", "");
    expect((await GET(authorizeRequest(validParams))).status).toBe(404);
  });
});

describe("GET /api/dev/fake-provider/authorize?provider=<live id> when simulating", () => {
  it("redirects to that provider's callback with a simulated code and the simulated scope", async () => {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", "1");
    vi.stubEnv("VERCEL_ENV", undefined);
    const target = location(await GET(authorizeRequest(simulatedParams)));
    expect(`${target.origin}${target.pathname}`).toBe(STRIPE_CALLBACK);
    expect(target.searchParams.get("state")).toBe("state-sim");
    expect(target.searchParams.get("code")).toMatch(/^simulated-[0-9a-f-]{36}$/);
    expect(target.searchParams.get("granted_scope")).toBe(SIMULATED_SCOPE);
  });

  it("simulates cancel with error=access_denied and no code", async () => {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", "1");
    const target = location(await GET(authorizeRequest({ ...simulatedParams, error: "access_denied" })));
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.has("code")).toBe(false);
  });

  it.each([
    ["an unknown provider", { ...simulatedParams, provider: "heroku" }],
    ["the fake provider named explicitly", { ...simulatedParams, provider: "fake" }],
    ["another provider's callback", { ...simulatedParams, redirect_uri: `${ORIGIN}/api/connections/vercel/callback` }],
    ["the callback on another origin", { ...simulatedParams, redirect_uri: "https://evil.example/api/connections/stripe/callback" }],
    ["a callback with a query", { ...simulatedParams, redirect_uri: `${STRIPE_CALLBACK}?next=/admin` }],
    ["state missing", { provider: "stripe", redirect_uri: STRIPE_CALLBACK, scope: SIMULATED_SCOPE }],
    ["a real scope", { ...simulatedParams, scope: "charge_read" }],
    ["scope missing", { provider: "stripe", state: "s", redirect_uri: STRIPE_CALLBACK }],
    ["a decline switch", { ...simulatedParams, decline: SIMULATED_SCOPE }],
    ["a mode switch", { ...simulatedParams, mode: "revoked" }],
    ["an unsupported error", { ...simulatedParams, error: "server_error" }],
    // Automatic webhook setup's write scope (#426): Stripe's twin declares none.
    ["a write scope the simulated adapter did not declare", { ...simulatedParams, scope: `${SIMULATED_SCOPE} ${SIMULATED_WEBHOOK_WRITE_SCOPE}` }],
    [
      "the write scope without the read scope",
      { ...simulatedParams, provider: "gitlab", redirect_uri: GITLAB_CALLBACK, scope: SIMULATED_WEBHOOK_WRITE_SCOPE },
    ],
    [
      "the declared write scope with another scope",
      { ...simulatedParams, provider: "gitlab", redirect_uri: GITLAB_CALLBACK, scope: `${SIMULATED_SCOPE} ${SIMULATED_WEBHOOK_WRITE_SCOPE} admin` },
    ],
  ])("answers 400 without redirecting for %s", async (_title, params) => {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", "1");
    const response = await GET(authorizeRequest(params));
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  it("grants the write scope a simulated adapter declares for automatic webhook setup (#426)", async () => {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", "1");
    const scope = `${SIMULATED_SCOPE} ${SIMULATED_WEBHOOK_WRITE_SCOPE}`;
    const target = location(await GET(authorizeRequest({ ...simulatedParams, provider: "gitlab", redirect_uri: GITLAB_CALLBACK, scope })));
    expect(target.searchParams.get("granted_scope")).toBe(scope);
  });

  it("round trips buildAuthorizeUrl -> route -> exchangeCode -> listAccounts for every live provider", async () => {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", "1");
    const client = { clientId: "simulated", clientSecret: new Secret("simulated"), extra: {} };
    for (const adapter of Object.values(simulatedAdapters)) {
      const redirectUri = `${ORIGIN}/api/connections/${adapter.id}/callback`;
      const authorizeUrl = adapter.buildAuthorizeUrl({ client, state: "state-rt", redirectUri });
      const callbackParams = Object.fromEntries(location(await GET(new Request(authorizeUrl))).searchParams);
      const code = callbackParams.code;
      if (code === undefined) throw new Error(`expected a code for ${adapter.id}`);
      const ctx = {
        fetch: vi.fn(() => Promise.reject(new Error("network is not allowed"))),
        now: () => new Date("2026-11-04T21:00:00.000Z"),
        timeoutMs: 5000,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        client,
      };
      const credential = await adapter.exchangeCode({ code, redirectUri, callbackParams }, ctx);
      expect(adapter.detectMissingPermissions(credential), adapter.id).toEqual([]);
      expect((await adapter.listAccounts(credential, ctx)).length, adapter.id).toBeGreaterThan(0);
      expect(ctx.fetch).not.toHaveBeenCalled();
    }
  });
});

describe("GET /api/dev/fake-provider/authorize?provider=<live id> on a reconnect (#529)", () => {
  const POLAR_CALLBACK = `${ORIGIN}/api/connections/polar/callback`;
  const WORKSPACE_ID = "52900000-0000-4000-8000-000000000001";
  const CONNECTION_ID = "52900000-0000-4000-8000-000000000002";
  const SEED = "5290abcd";
  const client = { clientId: "simulated", clientSecret: new Secret("simulated"), extra: {} };
  const ctx = {
    fetch: vi.fn(() => Promise.reject(new Error("network is not allowed"))),
    now: () => new Date("2026-12-02T09:00:00.000Z"),
    timeoutMs: 5000,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    client,
  };
  const simulatedCredential: OAuthCredential = {
    accessToken: new Secret("simulated-at-earlier"),
    scopes: [SIMULATED_SCOPE],
    tokenType: "bearer",
    metadata: simulatedCredentialMetadata(SEED),
  };
  const reconnectRow = { workspace_id: WORKSPACE_ID, provider: "polar", reconnect_connection_id: CONNECTION_ID };
  const organization = { external_id: `sim-org-${SEED}`, display_name: "Example organization" };
  type Rows = readonly Readonly<Record<string, string | null>>[];

  /**
   * An admin client whose oauth_states lookup answers `states` for `state`, and whose
   * external_accounts lookup answers `accounts` for the reconnected connection (none for any other
   * filter), recording each table read.
   */
  function adminClient(state: string, states: Rows | "error", accounts: Rows | "error" = [organization]) {
    const lookups: string[] = [];
    const db = createClient<Database>("http://postgrest.test", "test-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (init?.method !== undefined && init.method !== "GET") throw new Error(`unexpected ${init.method}: the route only reads`);
          const table = url.pathname.split("/").at(-1) ?? "";
          lookups.push(table);
          const rows = table === "oauth_states" ? states : accounts;
          if (rows === "error") return Response.json({ code: "42501", message: "permission denied" }, { status: 401 });
          const matches =
            table === "oauth_states"
              ? url.searchParams.get("state") === `eq.${state}`
              : url.searchParams.get("workspace_id") === `eq.${WORKSPACE_ID}` && url.searchParams.get("connection_id") === `eq.${CONNECTION_ID}`;
          return Response.json(matches ? rows : []);
        },
      },
    });
    vi.mocked(createAdminClient).mockReturnValue(db);
    return lookups;
  }

  function consentResponse(state: string): Promise<Response> {
    vi.stubEnv("STACKDASH_SIMULATE_PROVIDERS", "1");
    const authorizeUrl = simulatedAdapters.polar.buildAuthorizeUrl({ client, state, redirectUri: POLAR_CALLBACK });
    return GET(new Request(authorizeUrl));
  }

  async function consent(state: string): Promise<Record<string, string>> {
    return Object.fromEntries(location(await consentResponse(state)).searchParams);
  }

  async function accountsOf(callbackParams: Record<string, string>): Promise<string[]> {
    const code = callbackParams.code ?? "";
    const credential = await simulatedAdapters.polar.exchangeCode({ code, redirectUri: POLAR_CALLBACK, callbackParams }, ctx);
    return (await simulatedAdapters.polar.listAccounts(credential, ctx)).map((account) => account.externalId);
  }

  it("names the replaced grant's seed in the code, so the reconnected connection keeps its organization", async () => {
    const state = newStateToken();
    const lookups = adminClient(state, [reconnectRow]);
    vi.mocked(loadCredential).mockResolvedValue(simulatedCredential);
    const callbackParams = await consent(state);
    expect(lookups).toEqual(["oauth_states"]);
    expect(loadCredential).toHaveBeenCalledWith({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID });
    expect(callbackParams.state).toBe(state);
    expect(callbackParams.code).toMatch(new RegExp(`^${SIMULATED_CODE_PREFIX}${SEED}\\.[0-9a-f-]{36}$`));
    expect(await accountsOf(callbackParams)).toEqual([`sim-org-${SEED}`]);
  });

  it.each([
    ["Disconnect deleted", () => vi.mocked(loadCredential).mockResolvedValue(null)],
    ["a key no longer configured sealed", () => vi.mocked(loadCredential).mockRejectedValue(new UnknownEncryptionKeyError("k-old"))],
    ["a damaged row holds", () => vi.mocked(loadCredential).mockRejectedValue(new DecryptionFailedError("k-1"))],
  ])("keeps the organization of a connection whose credential %s, from the seed in its stored accounts", async (_title, arrange) => {
    const state = newStateToken();
    // An account of an earlier grant's seed would decode too; the first that round-trips wins.
    const lookups = adminClient(state, [reconnectRow], [{ external_id: "org_real", display_name: "Acme" }, organization]);
    arrange();
    const callbackParams = await consent(state);
    expect(lookups).toEqual(["oauth_states", "external_accounts"]);
    expect(callbackParams.code).toMatch(new RegExp(`^${SIMULATED_CODE_PREFIX}${SEED}\\.[0-9a-f-]{36}$`));
    expect(await accountsOf(callbackParams)).toEqual([`sim-org-${SEED}`]);
  });

  it.each([
    ["a first connect", [{ ...reconnectRow, reconnect_connection_id: null }], simulatedCredential, [organization]],
    ["an unknown or used state", [], simulatedCredential, [organization]],
    ["a state started for another provider", [{ ...reconnectRow, provider: "stripe" }], simulatedCredential, [organization]],
    ["a connection with no credential and no accounts", [reconnectRow], null, []],
    [
      "a connection with no credential whose accounts no simulated grant listed",
      [reconnectRow],
      null,
      [
        { external_id: "org_real", display_name: "Acme" },
        { external_id: `sim-org-${SEED}`, display_name: "Acme" },
      ],
    ],
    [
      "a connection whose credential the simulator did not mint",
      [reconnectRow],
      { ...simulatedCredential, metadata: { seed: SEED } },
      [organization],
    ],
  ] as const)("mints a fresh seed for %s (boundary)", async (_title, rows, credential, accounts) => {
    const state = newStateToken();
    adminClient(state, rows, accounts);
    vi.mocked(loadCredential).mockResolvedValue(credential);
    const callbackParams = await consent(state);
    expect(callbackParams.code).toMatch(new RegExp(`^${SIMULATED_CODE_PREFIX}[0-9a-f-]{36}$`));
    expect(await accountsOf(callbackParams)).not.toEqual([`sim-org-${SEED}`]);
  });

  it("never reads the database for a state this server could not have made (boundary)", async () => {
    const lookups = adminClient("state-sim", [reconnectRow]);
    const callbackParams = await consent("state-sim");
    expect(lookups).toEqual([]);
    expect(loadCredential).not.toHaveBeenCalled();
    expect(callbackParams.code).toMatch(new RegExp(`^${SIMULATED_CODE_PREFIX}[0-9a-f-]{36}$`));
  });

  it.each([
    ["the state cannot be read", "error", null, [organization]],
    ["the credential cannot be selected", [reconnectRow], new Error("connection_credentials select failed (code 42501)."), [organization]],
    ["the accounts cannot be read", [reconnectRow], null, "error"],
  ] as const)("fails with a reference rather than minting a fresh seed when %s", async (_title, rows, loaded, accounts) => {
    const state = newStateToken();
    adminClient(state, rows, accounts);
    if (loaded === null) vi.mocked(loadCredential).mockResolvedValue(null);
    else vi.mocked(loadCredential).mockRejectedValue(loaded);
    const response = await consentResponse(state);
    expect(response.status).toBe(500);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe(
      "The simulated consent screen could not read this connect flow. Go back to Connections and connect again. Reference ref-529.",
    );
    expect(logError).toHaveBeenCalledWith("dev.simulated_consent_failed", expect.any(Error), { provider: "polar" });
  });
});
