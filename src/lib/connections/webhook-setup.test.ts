import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthRevokedError } from "@/lib/adapters/errors";
import { getAdapter, loadOAuthClient } from "@/lib/adapters/registry";
import { simulatedAdapters } from "@/lib/adapters/simulated";
import {
  Secret,
  type ConnectionWebhookSetup,
  type OAuthCredential,
  type PerSourceWebhookSetup,
  type ProviderAdapter,
  type WebhookSource,
} from "@/lib/adapters/types";
import {
  acquireCredentialRefreshLock,
  loadCredential,
  releaseCredentialRefreshLock,
  saveCredential,
} from "@/lib/data/credentials";
import type * as EndpointsModule from "@/lib/data/webhook-endpoints";
import {
  countWorkspaceWebhookEndpoints,
  deleteWebhookEndpoint,
  forgetSourceWebhooks,
  getConnectionWebhook,
  getWebhookEndpointSetup,
  insertWebhookEndpoint,
  listKeptSourceWebhooks,
  listWebhookSources,
  loadWebhookEndpoint,
  markSourceWebhookCurrent,
  noteSourcesWithoutWebhook,
  saveCreatedWebhookSource,
  WEBHOOK_SOURCES_PER_ENDPOINT,
  WebhookEndpointExistsError,
  WebhookEndpointLimitError,
  WebhookSourceLimitError,
  type ConnectionWebhook,
  type SourceWebhook,
} from "@/lib/data/webhook-endpoints";
import { log, logError } from "@/lib/log/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { fakeSupabase } from "@/lib/supabase/fake-postgrest";

import { TOKEN_REFRESH_SKEW_MS } from "./credential-refresh";
import { WEBHOOK_ENDPOINTS_PER_WORKSPACE } from "./webhook-copy";
import {
  addMissingSourceWebhooks,
  removeConnectionWebhook,
  setUpWebhookAutomatically,
  setUpWebhookByHand,
  setupRefusal,
  webhookRemovalMessage,
  webhookUrl,
  webhookWritePermissions,
} from "./webhook-setup";

/*
 * Webhook setup and removal (#426, #428) against GitLab's and Resend's simulated declarations, with
 * the endpoint repository, the credential store, and the registry replaced: what is asked of the
 * provider, what is stored, and in which order. `withSpies` turns a declaration into one webhook per
 * connection (as Resend's is), `withSourceSpies` keeps GitLab's one webhook per project. The OAuth
 * context runs on a fake clock that only `takesTimeout` moves, so the time budget of per-project
 * work (#534) is tested without waiting.
 */

const fakeClock = vi.hoisted(() => ({ ms: 0, timeoutMs: 15_000 }));

vi.mock("@/lib/data/webhook-endpoints", async (importOriginal) => {
  const actual = await importOriginal<typeof EndpointsModule>();
  return {
    ...actual,
    countWorkspaceWebhookEndpoints: vi.fn(),
    deleteWebhookEndpoint: vi.fn(),
    forgetSourceWebhooks: vi.fn(),
    getConnectionWebhook: vi.fn(),
    getWebhookEndpointSetup: vi.fn(),
    insertWebhookEndpoint: vi.fn(),
    listKeptSourceWebhooks: vi.fn(),
    listWebhookSources: vi.fn(),
    loadWebhookEndpoint: vi.fn(),
    markSourceWebhookCurrent: vi.fn(),
    noteSourcesWithoutWebhook: vi.fn(),
    replaceWebhookEndpointSecret: vi.fn(),
    saveCreatedWebhookSource: vi.fn(),
  };
});
vi.mock("@/lib/data/credentials", () => ({
  loadCredential: vi.fn(),
  saveCredential: vi.fn(),
  acquireCredentialRefreshLock: vi.fn(),
  releaseCredentialRefreshLock: vi.fn(),
}));
vi.mock("@/lib/adapters/registry", () => ({
  getAdapter: vi.fn(),
  loadOAuthClient: vi.fn(),
  createOAuthContext: vi.fn(() => ({ now: () => new Date(fakeClock.ms), timeoutMs: fakeClock.timeoutMs })),
}));
vi.mock("@/lib/supabase/admin");
vi.mock("@/lib/log/logger", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logError: vi.fn(() => "ref123") }));

const WORKSPACE_ID = "42600000-0000-4000-8000-000000000001";
const CONNECTION_ID = "42600000-0000-4000-8000-000000000002";
const ORIGIN = "https://stackdash.example";
const START_MS = Date.parse("2026-12-01T12:00:00.000Z");

/**
 * A provider call that takes the whole adapter timeout on the fake clock. Calls started together
 * overlap, as the concurrent requests of one batch do, so a batch takes one timeout, not five.
 */
async function takesTimeout(): Promise<void> {
  const startedAt = fakeClock.ms;
  await Promise.resolve();
  fakeClock.ms = Math.max(fakeClock.ms, startedAt + fakeClock.timeoutMs);
}

const client = { clientId: "simulated", clientSecret: new Secret("simulated"), extra: {} };

function credential(scopes: readonly string[]): OAuthCredential {
  return { accessToken: new Secret("simulated-at"), scopes, tokenType: "bearer" };
}

const WRITE_SCOPES = ["simulated:read", "simulated:webhooks:write"];
const KEY = { workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID };

/** A credential with write access whose access token expires `ms` from now (#496). */
function expiringIn(ms: number): OAuthCredential {
  return { ...credential(WRITE_SCOPES), refreshToken: new Secret("rt-1"), expiresAt: new Date(Date.now() + ms) };
}

const REFRESHED: OAuthCredential = {
  accessToken: new Secret("refreshed-at"),
  refreshToken: new Secret("rt-2"),
  expiresAt: new Date(Date.now() + 2 * 60 * 60_000),
  scopes: WRITE_SCOPES,
  tokenType: "bearer",
};

/** `spied` with a refresh that rotates the token, as GitLab's does (#496). */
function refreshing(spied: ProviderAdapter) {
  const refreshTokens = vi.fn<(current: OAuthCredential) => Promise<OAuthCredential>>(() => Promise.resolve(REFRESHED));
  const adapter: ProviderAdapter = { ...spied, refreshTokens };
  vi.mocked(getAdapter).mockReturnValue(adapter);
  return { adapter, refreshTokens };
}

const PROVIDER_SECRET = new Secret("whsec_provider");

/** The connection's webhook as getConnectionWebhook reads it. */
const stored = (setupMode: ConnectionWebhook["setupMode"], perSource = false): ConnectionWebhook => ({
  id: "e",
  setupMode,
  perSource,
  awaitingProviderSecret: false,
  lastDeliveryAt: null,
});

/**
 * A copy of a simulated adapter whose automatic create and remove are spies, optionally declaring
 * that its webhook covers one account (Polar's `accounts: "one"`).
 */
function withSpies(adapter: ProviderAdapter, accounts?: "one") {
  const webhooks = adapter.webhooks;
  const registration = webhooks?.registration;
  if (webhooks === undefined || registration?.kind !== "connection" || registration.setup.automatic === undefined) {
    throw new Error("expected automatic setup");
  }
  const declared = registration.setup;
  const extraPermissions = declared.automatic?.extraPermissions ?? [];
  const limit = accounts === undefined ? {} : { accounts };
  // Returns the provider's secret whichever arm calls it; a StackDash-secret provider ignores it.
  const create = vi.fn(() => Promise.resolve({ webhookId: "hook_1", secret: PROVIDER_SECRET }));
  const remove = vi.fn(() => Promise.resolve());
  const setup: ConnectionWebhookSetup =
    declared.secretSource === "stackdash"
      ? { ...declared, automatic: { extraPermissions, ...limit, create, remove } }
      : { ...declared, automatic: { extraPermissions, ...limit, create, remove } };
  const spied: ProviderAdapter = { ...adapter, webhooks: { ...webhooks, registration: { kind: "connection", setup } } };
  vi.mocked(getAdapter).mockReturnValue(spied);
  return { adapter: spied, setup, create, remove };
}

/** The connection's accounts, `included` each as given. */
function accountsIncluded(...included: readonly boolean[]) {
  const { db } = fakeSupabase({
    external_accounts: included.map((isIncluded, index) => ({
      workspace_id: WORKSPACE_ID,
      connection_id: CONNECTION_ID,
      external_id: `org_${index}`,
      included: isIncluded,
    })),
  });
  vi.mocked(createAdminClient).mockReturnValue(db);
}

const target = (adapter: ProviderAdapter, setup: ConnectionWebhookSetup) => ({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, adapter, setup });

beforeEach(() => {
  fakeClock.ms = START_MS;
  vi.mocked(countWorkspaceWebhookEndpoints).mockResolvedValue(0);
  vi.mocked(getConnectionWebhook).mockResolvedValue(null);
  vi.mocked(insertWebhookEndpoint).mockResolvedValue();
  vi.mocked(saveCredential).mockResolvedValue();
  vi.mocked(acquireCredentialRefreshLock).mockResolvedValue("lock_1");
  vi.mocked(releaseCredentialRefreshLock).mockResolvedValue();
  vi.mocked(loadOAuthClient).mockReturnValue(client);
  const { db } = fakeSupabase({
    external_accounts: [
      { workspace_id: WORKSPACE_ID, connection_id: CONNECTION_ID, external_id: "acct_2", display_name: "acct-two", included: true },
      { workspace_id: WORKSPACE_ID, connection_id: CONNECTION_ID, external_id: "acct_1", display_name: "acct-one", included: false },
    ],
  });
  vi.mocked(createAdminClient).mockReturnValue(db);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("setUpWebhookByHand", () => {
  it("creates the endpoint and returns StackDash's secret once, asking the provider nothing (GitLab)", async () => {
    const { adapter, setup, create } = withSpies(simulatedAdapters.gitlab);
    const outcome = await setUpWebhookByHand(target(adapter, setup));
    expect(outcome.kind).toBe("manual");
    if (outcome.kind !== "manual") return;
    expect(outcome.secret?.reveal()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(insertWebhookEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ id: outcome.endpointId, setup: { mode: "manual", awaitingProviderSecret: false } }),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("returns no secret and waits for the provider's where the provider generates it (Resend)", async () => {
    const { adapter, setup } = withSpies(simulatedAdapters.resend);
    const outcome = await setUpWebhookByHand(target(adapter, setup));
    expect(outcome).toEqual({ kind: "manual", endpointId: expect.any(String), secret: null });
    expect(insertWebhookEndpoint).toHaveBeenCalledWith(expect.objectContaining({ setup: { mode: "manual", awaitingProviderSecret: true } }));
  });

  it.each([
    ["at the limit", WEBHOOK_ENDPOINTS_PER_WORKSPACE, undefined, "limit_reached"],
    ["one under the limit, but a concurrent setup took the last place", WEBHOOK_ENDPOINTS_PER_WORKSPACE - 1, new WebhookEndpointLimitError("full"), "limit_reached"],
    ["set up already by a second click", 0, new WebhookEndpointExistsError("exists"), "already_set_up"],
  ] as const)("refuses %s (boundary)", async (_case, count, insertError, kind) => {
    const { adapter, setup } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(countWorkspaceWebhookEndpoints).mockResolvedValue(count);
    if (insertError !== undefined) vi.mocked(insertWebhookEndpoint).mockRejectedValue(insertError);
    expect(await setUpWebhookByHand(target(adapter, setup))).toEqual({ kind });
  });
});

describe("setUpWebhookAutomatically", () => {
  it("creates the webhook at the provider with the connection's URL and included accounts, then stores it", async () => {
    const { adapter, setup, create } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read", "simulated:webhooks:write"]));

    expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "automatic" });

    const stored = vi.mocked(insertWebhookEndpoint).mock.calls[0]?.[0];
    expect(stored?.setup).toEqual({ mode: "automatic", providerWebhookId: "hook_1" });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ url: webhookUrl(ORIGIN, "gitlab", stored?.id ?? ""), externalAccountIds: ["acct_2"] }),
      expect.anything(),
    );
  });

  it("stores the provider's own signing secret where the provider generates it (Resend)", async () => {
    const { adapter, setup } = withSpies(simulatedAdapters.resend);
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read"]));
    await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN });
    expect(vi.mocked(insertWebhookEndpoint).mock.calls[0]?.[0].secret).toBe(PROVIDER_SECRET);
  });

  it("stores StackDash's own secret, the one it sent, where StackDash generates it (GitLab)", async () => {
    const { adapter, setup, create } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read", "simulated:webhooks:write"]));
    await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN });
    const stored = vi.mocked(insertWebhookEndpoint).mock.calls[0]?.[0].secret;
    expect(stored).not.toBe(PROVIDER_SECRET);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ secret: stored }), expect.anything());
  });

  it("asks the provider nothing when the grant lacks the write scope (boundary: consent not given)", async () => {
    const { adapter, setup, create } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read"]));
    expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "write_access_missing" });
    expect(create).not.toHaveBeenCalled();
  });

  it("deletes the webhook at the provider again when the endpoint cannot be stored (boundary: limit reached in a race)", async () => {
    const { adapter, setup, remove } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read", "simulated:webhooks:write"]));
    vi.mocked(insertWebhookEndpoint).mockRejectedValue(new WebhookEndpointLimitError("full"));
    expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "limit_reached" });
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ webhookId: "hook_1" }), expect.anything());
  });

  it("asks the provider nothing when the connection has a webhook already (boundary: repeat or stale tab)", async () => {
    const { adapter, setup, create, remove } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(getConnectionWebhook).mockResolvedValue(stored("automatic"));
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read", "simulated:webhooks:write"]));
    expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "already_set_up" });
    expect(create).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("refuses before any call when the provider is no longer set up on this instance (boundary)", async () => {
    const { adapter, setup, create } = withSpies(simulatedAdapters.resend);
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read"]));
    vi.mocked(loadOAuthClient).mockReturnValue(null);
    expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "not_configured" });
    expect(create).not.toHaveBeenCalled();
  });

  it("refreshes an expiring credential and saves it before creating the webhook with it (#496)", async () => {
    const spies = withSpies(simulatedAdapters.resend);
    const { adapter, refreshTokens } = refreshing(spies.adapter);
    const expiring = expiringIn(60_000);
    vi.mocked(loadCredential).mockResolvedValue(expiring);

    expect(await setUpWebhookAutomatically({ ...target(adapter, spies.setup), origin: ORIGIN })).toEqual({ kind: "automatic" });

    expect(refreshTokens).toHaveBeenCalledExactlyOnceWith(expiring, expect.anything());
    expect(saveCredential).toHaveBeenCalledWith({ ...KEY, credential: REFRESHED });
    expect(spies.create).toHaveBeenCalledWith(expect.objectContaining({ credential: REFRESHED }), expect.anything());
    expect(vi.mocked(saveCredential).mock.invocationCallOrder[0]).toBeLessThan(spies.create.mock.invocationCallOrder[0] ?? 0);
    expect(releaseCredentialRefreshLock).toHaveBeenCalledWith(KEY, "lock_1");
  });

  it("creates with an unexpired credential as it is, without the refresh lock (boundary: outside the skew)", async () => {
    const spies = withSpies(simulatedAdapters.resend);
    const { adapter, refreshTokens } = refreshing(spies.adapter);
    const fresh = expiringIn(TOKEN_REFRESH_SKEW_MS + 60_000);
    vi.mocked(loadCredential).mockResolvedValue(fresh);

    await setUpWebhookAutomatically({ ...target(adapter, spies.setup), origin: ORIGIN });

    expect(refreshTokens).not.toHaveBeenCalled();
    expect(acquireCredentialRefreshLock).not.toHaveBeenCalled();
    expect(spies.create).toHaveBeenCalledWith(expect.objectContaining({ credential: fresh }), expect.anything());
  });

  it("refuses setup, creating nothing at the provider or here, when the refresh fails (boundary: refresh refused)", async () => {
    const spies = withSpies(simulatedAdapters.resend);
    const { adapter, refreshTokens } = refreshing(spies.adapter);
    refreshTokens.mockRejectedValue(new AuthRevokedError("invalid_grant"));
    vi.mocked(loadCredential).mockResolvedValue(expiringIn(60_000));

    await expect(setUpWebhookAutomatically({ ...target(adapter, spies.setup), origin: ORIGIN })).rejects.toBeInstanceOf(AuthRevokedError);

    expect(spies.create).not.toHaveBeenCalled();
    expect(insertWebhookEndpoint).not.toHaveBeenCalled();
    expect(saveCredential).not.toHaveBeenCalled();
    expect(releaseCredentialRefreshLock).toHaveBeenCalledWith(KEY, "lock_1");
  });
});

describe("setupRefusal for a webhook that covers one account (Polar, #429)", () => {
  it.each([
    ["no account (boundary: none)", [false], { kind: "one_account_needed" }],
    ["one included account and one excluded", [true, false], null],
    ["two included accounts (boundary: many)", [true, true], { kind: "one_account_needed" }],
  ] as const)("answers a connection with %s", async (_case, included, refusal) => {
    accountsIncluded(...included);
    expect(await setupRefusal(WORKSPACE_ID, CONNECTION_ID, { accounts: "one", extraPermissions: [] })).toEqual(refusal);
  });

  it("does not count accounts where one webhook covers them all, or for setup by hand (boundary: no limit declared)", async () => {
    accountsIncluded(true, true);
    expect(await setupRefusal(WORKSPACE_ID, CONNECTION_ID, { extraPermissions: [] })).toBeNull();
    expect(await setupRefusal(WORKSPACE_ID, CONNECTION_ID, undefined)).toBeNull();
  });

  it("names an existing webhook or the workspace limit first, which no change of accounts would fix", async () => {
    accountsIncluded(true, true);
    vi.mocked(countWorkspaceWebhookEndpoints).mockResolvedValue(WEBHOOK_ENDPOINTS_PER_WORKSPACE);
    expect(await setupRefusal(WORKSPACE_ID, CONNECTION_ID, { accounts: "one", extraPermissions: [] })).toEqual({ kind: "limit_reached" });
  });

  it("asks the provider nothing when automatic setup runs for two included accounts", async () => {
    const { adapter, setup, create } = withSpies(simulatedAdapters.gitlab, "one");
    accountsIncluded(true, true);
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read", "simulated:webhooks:write"]));
    expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "one_account_needed" });
    expect(create).not.toHaveBeenCalled();
    expect(insertWebhookEndpoint).not.toHaveBeenCalled();
  });

  it("still sets up by hand for two included accounts: the user picks the one organization in the provider", async () => {
    const { adapter, setup } = withSpies(simulatedAdapters.resend, "one");
    accountsIncluded(true, true);
    expect((await setUpWebhookByHand(target(adapter, setup))).kind).toBe("manual");
  });
});

describe("removeConnectionWebhook", () => {
  it("deletes an automatic webhook at the provider with the stored credential", async () => {
    const { remove } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(deleteWebhookEndpoint).mockResolvedValue({ setupMode: "automatic", providerWebhookId: "hook_9", sourceWebhooks: [] });
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read", "simulated:webhooks:write"]));
    const removal = await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" });
    expect(removal).toEqual({ kind: "removed" });
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ webhookId: "hook_9" }), expect.anything());
    expect(webhookRemovalMessage("gitlab", removal)).toBe("StackDash deleted its webhook in GitLab.");
  });

  it("leaves a webhook added by hand to the user, with the provider's steps", async () => {
    const { remove } = withSpies(simulatedAdapters.gitlab);
    vi.mocked(deleteWebhookEndpoint).mockResolvedValue({ setupMode: "manual", providerWebhookId: null, sourceWebhooks: [] });
    const removal = await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" });
    expect(removal).toEqual({ kind: "manual" });
    expect(remove).not.toHaveBeenCalled();
    expect(webhookRemovalMessage("gitlab", removal)).toBe(
      "Remove the webhook you added in GitLab: In GitLab, open each project you added it to, then Settings, then Webhooks, and choose Delete next to the StackDash webhook.",
    );
  });

  it("says nothing when the connection had no webhook (boundary: none)", async () => {
    vi.mocked(deleteWebhookEndpoint).mockResolvedValue(null);
    const removal = await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" });
    expect(removal).toEqual({ kind: "none" });
    expect(webhookRemovalMessage("gitlab", removal)).toBeNull();
  });

  it("returns a failed deletion with its reference and the steps instead of throwing (boundary: provider fails)", async () => {
    const { remove } = withSpies(simulatedAdapters.gitlab);
    remove.mockRejectedValue(new Error("provider down"));
    vi.mocked(deleteWebhookEndpoint).mockResolvedValue({ setupMode: "automatic", providerWebhookId: "hook_9", sourceWebhooks: [] });
    vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read", "simulated:webhooks:write"]));
    const removal = await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" });
    expect(removal).toEqual({ kind: "failed", referenceId: "ref123", left: 0 });
    expect(logError).toHaveBeenCalledWith("webhook_setup.remove_failed", expect.any(Error), expect.objectContaining({ provider: "gitlab" }));
    expect(webhookRemovalMessage("gitlab", removal)).toMatch(/^StackDash could not delete its webhook in GitLab \(reference ref123\)\. In GitLab, open/);
  });

  it("refreshes an expiring credential and saves it before deleting the webhook with it (#496)", async () => {
    const spies = withSpies(simulatedAdapters.resend);
    const { refreshTokens } = refreshing(spies.adapter);
    vi.mocked(deleteWebhookEndpoint).mockResolvedValue({ setupMode: "automatic", providerWebhookId: "hook_9", sourceWebhooks: [] });
    vi.mocked(loadCredential).mockResolvedValue(expiringIn(-1));

    const removal = await removeConnectionWebhook({ ...KEY, provider: "resend" });

    expect(removal).toEqual({ kind: "removed" });
    expect(refreshTokens).toHaveBeenCalledOnce();
    expect(saveCredential).toHaveBeenCalledWith({ ...KEY, credential: REFRESHED });
    expect(spies.remove).toHaveBeenCalledWith({ credential: REFRESHED, webhookId: "hook_9" }, expect.anything());
  });

  it("gives the steps by hand, with a reference, when the refresh fails (boundary: refresh refused on disconnect)", async () => {
    const spies = withSpies(simulatedAdapters.resend);
    const { refreshTokens } = refreshing(spies.adapter);
    refreshTokens.mockRejectedValue(new AuthRevokedError("invalid_grant"));
    vi.mocked(deleteWebhookEndpoint).mockResolvedValue({ setupMode: "automatic", providerWebhookId: "hook_9", sourceWebhooks: [] });
    vi.mocked(loadCredential).mockResolvedValue(expiringIn(60_000));

    const removal = await removeConnectionWebhook({ ...KEY, provider: "resend" });

    expect(removal).toEqual({ kind: "failed", referenceId: "ref123", left: 0 });
    expect(spies.remove).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith("webhook_setup.remove_failed", expect.any(AuthRevokedError), expect.objectContaining({ provider: "resend" }));
    expect(webhookRemovalMessage("resend", removal)).toMatch(/^StackDash could not delete its webhook in Resend \(reference ref123\)\./);
  });
});

describe("webhookWritePermissions", () => {
  it("asks for the write scope when the user chose automatic setup, or the webhook is automatic already", async () => {
    const { adapter } = withSpies(simulatedAdapters.gitlab);
    const chosen = await webhookWritePermissions({ adapter, workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, chosen: true });
    expect(chosen.map((permission) => permission.scope)).toEqual(["simulated:webhooks:write"]);
    vi.mocked(getConnectionWebhook).mockResolvedValue(stored("automatic"));
    expect(await webhookWritePermissions({ adapter, workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, chosen: false })).toEqual(chosen);
  });

  it.each([
    ["a first connect", "gitlab", undefined, null],
    ["a reconnect of a webhook added by hand", "gitlab", CONNECTION_ID, "manual"],
    ["a reconnect without a webhook", "gitlab", CONNECTION_ID, null],
    ["a provider whose automatic setup needs no new scope", "resend", CONNECTION_ID, "automatic"],
  ] as const)("asks for nothing more on %s (boundary)", async (_case, id, connectionId, mode) => {
    vi.mocked(getConnectionWebhook).mockResolvedValue(mode === null ? null : stored(mode));
    expect(await webhookWritePermissions({ adapter: simulatedAdapters[id], workspaceId: WORKSPACE_ID, connectionId, chosen: false })).toEqual([]);
  });
});

describe("one webhook per source (#428)", () => {
  const WRITE = credential(["simulated:read", "simulated:webhooks:write"]);
  const SOURCES: WebhookSource[] = [
    { id: "1001", name: "example-group/web" },
    { id: "1002", name: "example-group/api" },
  ];

  /**
   * GitLab's simulated declaration, one webhook per project, with spies for the provider calls.
   * `withUpdate: false` declares no `update`, as a per-source provider other than GitLab would.
   */
  function withSourceSpies(sources: readonly WebhookSource[] = SOURCES, { withUpdate = true }: Readonly<{ withUpdate?: boolean }> = {}) {
    const adapter = simulatedAdapters.gitlab;
    const webhooks = adapter.webhooks;
    const registration = webhooks?.registration;
    if (webhooks === undefined || registration?.kind !== "connection" || registration.setup.automatic?.per !== "source") {
      throw new Error("expected GitLab's per-project setup");
    }
    const listSources = vi.fn(() => Promise.resolve([...sources]));
    const create = vi.fn((input: { sourceId: string }) => Promise.resolve({ webhookId: `hook_${input.sourceId}` }));
    const remove = vi.fn<PerSourceWebhookSetup["remove"]>(() => Promise.resolve());
    const update = vi.fn<NonNullable<PerSourceWebhookSetup["update"]>>(() => Promise.resolve());
    const automatic: PerSourceWebhookSetup = { ...registration.setup.automatic, listSources, create, remove, ...(withUpdate ? { update } : {}) };
    const setup: ConnectionWebhookSetup = { ...registration.setup, secretSource: "stackdash", automatic };
    const spied: ProviderAdapter = { ...adapter, webhooks: { ...webhooks, registration: { kind: "connection", setup } } };
    vi.mocked(getAdapter).mockReturnValue(spied);
    return { adapter: spied, setup, listSources, create, remove, update };
  }

  beforeEach(() => {
    vi.mocked(saveCreatedWebhookSource).mockResolvedValue(true);
    vi.mocked(noteSourcesWithoutWebhook).mockResolvedValue(true);
    vi.mocked(forgetSourceWebhooks).mockResolvedValue();
    vi.mocked(listWebhookSources).mockResolvedValue([]);
    vi.mocked(listKeptSourceWebhooks).mockResolvedValue([]);
    vi.mocked(markSourceWebhookCurrent).mockResolvedValue();
    vi.mocked(loadCredential).mockResolvedValue(WRITE);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("setUpWebhookAutomatically", () => {
    it("stores the endpoint first, then gives each project its webhook with the URL and secret, recording each", async () => {
      const { adapter, setup, listSources, create } = withSourceSpies();
      expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "automatic" });

      const endpoint = vi.mocked(insertWebhookEndpoint).mock.calls[0]?.[0];
      expect(endpoint?.setup).toEqual({ mode: "automatic", perSource: true });
      expect(listSources).toHaveBeenCalledWith({ credential: WRITE, externalAccountIds: ["acct_2"] }, expect.anything());
      const url = webhookUrl(ORIGIN, "gitlab", endpoint?.id ?? "");
      expect(create.mock.calls.map(([input]) => input)).toEqual([
        { credential: WRITE, url, secret: endpoint?.secret, sourceId: "1001" },
        { credential: WRITE, url, secret: endpoint?.secret, sourceId: "1002" },
      ]);
      expect(vi.mocked(saveCreatedWebhookSource).mock.calls.map(([input]) => input)).toEqual([
        { endpointId: endpoint?.id, source: SOURCES[0], providerWebhookId: "hook_1001" },
        { endpointId: endpoint?.id, source: SOURCES[1], providerWebhookId: "hook_1002" },
      ]);
    });

    it("keeps the webhooks that were created when one project fails, and lists that one without a webhook", async () => {
      const { adapter, setup, create } = withSourceSpies();
      create.mockRejectedValueOnce(new Error("403 Forbidden"));
      expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "automatic" });
      expect(saveCreatedWebhookSource).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith("webhook_setup.source_failed", expect.any(Error), expect.objectContaining({ sourceId: "1001" }));
      // Shown on the panel as having no webhook yet, and tried again after the next sync.
      expect(noteSourcesWithoutWebhook).toHaveBeenCalledExactlyOnceWith({ endpointId: expect.any(String), sources: [SOURCES[0]] });
      expect(deleteWebhookEndpoint).not.toHaveBeenCalled();
    });

    it("deletes its own webhook again where a racing setup already recorded one (boundary: the source holds a webhook)", async () => {
      const { adapter, setup, remove } = withSourceSpies([SOURCES[0] ?? { id: "1", name: "a/b" }]);
      vi.mocked(saveCreatedWebhookSource).mockResolvedValue(false);
      expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "automatic" });
      // Covered, not failed: the endpoint stays, and only the recorded webhook is left at GitLab.
      expect(remove).toHaveBeenCalledWith({ credential: WRITE, webhookId: "hook_1001", sourceId: "1001" }, expect.anything());
      expect(deleteWebhookEndpoint).not.toHaveBeenCalled();
      expect(noteSourcesWithoutWebhook).not.toHaveBeenCalled();
    });

    it("deletes the endpoint again and throws when no project got a webhook (boundary: every one fails)", async () => {
      const { adapter, setup, create } = withSourceSpies();
      create.mockRejectedValue(new Error("GitLab unavailable"));
      await expect(setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).rejects.toThrow("No gitlab webhook could be created.");
      expect(deleteWebhookEndpoint).toHaveBeenCalledWith(WORKSPACE_ID, CONNECTION_ID);
    });

    it("sets up with no webhook yet when the connection reads no project (boundary: empty)", async () => {
      const { adapter, setup, create } = withSourceSpies([]);
      expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "automatic" });
      expect(create).not.toHaveBeenCalled();
      expect(deleteWebhookEndpoint).not.toHaveBeenCalled();
    });

    it("deletes a webhook at GitLab again when it cannot be recorded, so none is left that disconnect would miss", async () => {
      const { adapter, setup, remove } = withSourceSpies([SOURCES[0] ?? { id: "1", name: "a/b" }]);
      vi.mocked(saveCreatedWebhookSource).mockRejectedValue(new WebhookSourceLimitError("full"));
      await expect(setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).rejects.toThrow();
      expect(remove).toHaveBeenCalledWith({ credential: WRITE, webhookId: "hook_1001", sourceId: "1001" }, expect.anything());
    });

    it("gives at most as many projects a webhook as an endpoint may hold (boundary: one over)", async () => {
      const many = Array.from({ length: WEBHOOK_SOURCES_PER_ENDPOINT + 1 }, (_, index) => ({ id: String(index + 1), name: `g/p${index + 1}` }));
      const { adapter, setup, create } = withSourceSpies(many);
      await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN });
      expect(create).toHaveBeenCalledTimes(WEBHOOK_SOURCES_PER_ENDPOINT);
    });

    it("starts no create once the request's time is nearly spent, and lists the projects it did not reach for the next sync (boundary: every call takes the timeout, #534)", async () => {
      const many = Array.from({ length: WEBHOOK_SOURCES_PER_ENDPOINT }, (_, index) => ({ id: String(index + 1), name: `g/p${index + 1}` }));
      const { adapter, setup, create } = withSourceSpies(many);
      create.mockImplementation(async ({ sourceId }) => {
        await takesTimeout();
        return { webhookId: `hook_${sourceId}` };
      });

      expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "automatic" });

      // The OAuth callback's maxDuration is 300 s, and its code exchange and account listing before
      // setup need up to 30 of the 60 s left.
      expect(fakeClock.ms - START_MS).toBeLessThanOrEqual(240_000);
      const reached = create.mock.calls.length;
      expect(reached).toBeGreaterThan(0);
      expect(reached).toBeLessThan(many.length);
      expect(saveCreatedWebhookSource).toHaveBeenCalledTimes(reached);
      expect(noteSourcesWithoutWebhook).toHaveBeenCalledExactlyOnceWith({ endpointId: expect.any(String), sources: many.slice(reached) });
      expect(log.warn).toHaveBeenCalledWith("webhook_setup.sources_deferred", expect.objectContaining({ step: "create", deferred: many.length - reached }));
    });

    it("asks GitLab nothing when the grant lacks the write scope (boundary: consent not given)", async () => {
      const { adapter, setup, listSources, create } = withSourceSpies();
      vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read"]));
      expect(await setUpWebhookAutomatically({ ...target(adapter, setup), origin: ORIGIN })).toEqual({ kind: "write_access_missing" });
      expect(listSources).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it("refreshes an expiring credential once, not once per project, and uses it for every call (#496)", async () => {
      const spies = withSourceSpies();
      const { adapter, refreshTokens } = refreshing(spies.adapter);
      vi.mocked(loadCredential).mockResolvedValue(expiringIn(60_000));

      expect(await setUpWebhookAutomatically({ ...target(adapter, spies.setup), origin: ORIGIN })).toEqual({ kind: "automatic" });

      expect(refreshTokens).toHaveBeenCalledOnce();
      expect(saveCredential).toHaveBeenCalledExactlyOnceWith({ ...KEY, credential: REFRESHED });
      expect(spies.listSources).toHaveBeenCalledWith(expect.objectContaining({ credential: REFRESHED }), expect.anything());
      const withRefreshed = [expect.objectContaining({ credential: REFRESHED }), expect.anything()];
      expect(spies.create.mock.calls).toEqual([withRefreshed, withRefreshed]);
    });

    it("stores no endpoint and asks GitLab nothing when the refresh fails (boundary: refresh refused)", async () => {
      const spies = withSourceSpies();
      const { adapter, refreshTokens } = refreshing(spies.adapter);
      refreshTokens.mockRejectedValue(new AuthRevokedError("invalid_grant"));
      vi.mocked(loadCredential).mockResolvedValue(expiringIn(60_000));

      await expect(setUpWebhookAutomatically({ ...target(adapter, spies.setup), origin: ORIGIN })).rejects.toBeInstanceOf(AuthRevokedError);

      expect(insertWebhookEndpoint).not.toHaveBeenCalled();
      expect(spies.listSources).not.toHaveBeenCalled();
      expect(spies.create).not.toHaveBeenCalled();
    });
  });

  describe("removeConnectionWebhook", () => {
    const ENDPOINT_ID = "42600000-0000-4000-8000-000000000003";
    const hook = (sourceId: string): SourceWebhook => ({ sourceId, name: `example-group/p${sourceId}`, providerWebhookId: `hook_${sourceId}` });
    const hooks = (count: number) => Array.from({ length: count }, (_, index) => hook(String(1001 + index)));

    /**
     * The endpoint's source webhooks as the database holds them (#534): delete_webhook_endpoint
     * returns those still recorded and deletes the endpoint only once there are none, and
     * forgetSourceWebhooks drops the rows of those deleted at GitLab.
     */
    function sourceRows(initial: readonly SourceWebhook[]) {
      const rows: { left: SourceWebhook[]; deleted: boolean } = { left: [...initial], deleted: false };
      vi.mocked(getWebhookEndpointSetup).mockResolvedValue({ id: ENDPOINT_ID, setupMode: "automatic", perSource: true });
      vi.mocked(deleteWebhookEndpoint).mockImplementation(() => {
        if (rows.deleted) return Promise.resolve(null);
        rows.deleted = rows.left.length === 0;
        return Promise.resolve({ setupMode: "automatic", providerWebhookId: null, sourceWebhooks: [...rows.left] });
      });
      vi.mocked(forgetSourceWebhooks).mockImplementation(({ endpointId, hooks: deleted }) => {
        expect(endpointId).toBe(ENDPOINT_ID);
        rows.left = rows.left.filter((row) => !deleted.some((gone) => gone.sourceId === row.sourceId));
        return Promise.resolve();
      });
      return rows;
    }

    it("deletes every project's webhook with the stored credential, then the endpoint", async () => {
      const { remove } = withSourceSpies();
      const rows = sourceRows([hook("1001"), hook("1002")]);
      const removal = await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" });
      expect(removal).toEqual({ kind: "removed" });
      expect(remove.mock.calls.map(([input]) => input)).toEqual([
        { credential: WRITE, webhookId: "hook_1001", sourceId: "1001" },
        { credential: WRITE, webhookId: "hook_1002", sourceId: "1002" },
      ]);
      expect(rows).toEqual({ left: [], deleted: true });
      expect(webhookRemovalMessage("gitlab", removal)).toBe("StackDash deleted its webhooks in GitLab.");
    });

    it("tries every project, keeps the row of the one whose webhook is still there, and counts it", async () => {
      const { remove } = withSourceSpies();
      remove.mockRejectedValueOnce(new Error("GitLab unavailable"));
      const rows = sourceRows([hook("1001"), hook("1002")]);
      const removal = await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" });
      expect(removal).toEqual({ kind: "failed", referenceId: "ref123", left: 1 });
      expect(remove).toHaveBeenCalledTimes(2);
      expect(rows).toEqual({ left: [hook("1001")], deleted: false });
      expect(webhookRemovalMessage("gitlab", removal)).toBe(
        'StackDash could not delete its webhooks in GitLab (reference ref123). They are still in 1 project, listed on this page under "Webhooks left in GitLab" with the steps to delete them.',
      );
    });

    it("counts the projects a webhook is still in and points to the page's list, rather than naming up to 100 (boundary: the most an endpoint holds, #534)", () => {
      withSourceSpies();
      const removal = { kind: "failed", referenceId: "ref123", left: WEBHOOK_SOURCES_PER_ENDPOINT } as const;
      expect(webhookRemovalMessage("gitlab", removal)).toBe(
        'StackDash could not delete its webhooks in GitLab (reference ref123). They are still in 100 projects, listed on this page under "Webhooks left in GitLab" with the steps to delete them.',
      );
    });

    it("starts no delete once the request's time is nearly spent, and keeps every webhook still there named (boundary: every call times out, #534)", async () => {
      const { remove } = withSourceSpies();
      remove.mockImplementation(async () => {
        await takesTimeout();
        throw new Error("Request timed out");
      });
      const all = hooks(WEBHOOK_SOURCES_PER_ENDPOINT);
      const rows = sourceRows(all);

      const removal = await removeConnectionWebhook({ ...KEY, provider: "gitlab" });

      // The connection page's maxDuration is 300 s; the revoke that follows, and the rest of the
      // request, need the last 60.
      expect(fakeClock.ms - START_MS).toBeLessThanOrEqual(240_000);
      expect(remove.mock.calls.length).toBeLessThan(all.length);
      // No webhook is left that no row names: the endpoint and every row stay for a retry.
      expect(rows).toEqual({ left: all, deleted: false });
      expect(removal).toEqual({ kind: "failed", referenceId: "ref123", left: all.length });
      expect(log.warn).toHaveBeenCalledWith(
        "webhook_setup.sources_deferred",
        expect.objectContaining({ step: "remove", deferred: all.length - remove.mock.calls.length }),
      );
    });

    it("forgets each batch GitLab deleted, so a disconnect that ran out of time finishes on the next with the rest (#534)", async () => {
      const { remove } = withSourceSpies();
      const all = hooks(12);
      const rows = sourceRows(all);
      // GitLab deletes the first batch, then stops answering.
      remove.mockImplementation(async ({ sourceId }) => {
        if (Number(sourceId) <= 1005) return;
        await takesTimeout();
        throw new Error("Request timed out");
      });

      expect((await removeConnectionWebhook({ ...KEY, provider: "gitlab" })).kind).toBe("failed");
      expect(rows).toEqual({ left: all.slice(5), deleted: false });

      remove.mockReset();
      remove.mockResolvedValue();
      expect(await removeConnectionWebhook({ ...KEY, provider: "gitlab" })).toEqual({ kind: "removed" });
      expect(remove.mock.calls.map(([input]) => input.sourceId)).toEqual(all.slice(5).map((each) => each.sourceId));
      expect(rows).toEqual({ left: [], deleted: true });
    });

    it("counts a webhook a sync recorded while the others were deleted, and keeps the endpoint for it (boundary: race)", async () => {
      const { remove } = withSourceSpies();
      const rows = sourceRows([hook("1001")]);
      remove.mockImplementation(() => {
        rows.left.push(hook("1002"));
        return Promise.resolve();
      });
      const removal = await removeConnectionWebhook({ ...KEY, provider: "gitlab" });
      expect(removal).toEqual({ kind: "failed", referenceId: "ref123", left: 1 });
      expect(rows).toEqual({ left: [hook("1002")], deleted: false });
    });

    it("counts every project when the credential is gone and none could be tried", async () => {
      withSourceSpies();
      vi.mocked(loadCredential).mockResolvedValue(null);
      const rows = sourceRows([hook("1001"), hook("1002")]);
      const removal = await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" });
      expect(removal).toEqual({ kind: "failed", referenceId: "ref123", left: 2 });
      expect(rows.deleted).toBe(false);
    });

    it("says nothing when automatic setup never found a project (boundary: none created)", async () => {
      const { remove } = withSourceSpies();
      const rows = sourceRows([]);
      expect(await removeConnectionWebhook({ workspaceId: WORKSPACE_ID, connectionId: CONNECTION_ID, provider: "gitlab" })).toEqual({ kind: "none" });
      expect(remove).not.toHaveBeenCalled();
      expect(rows.deleted).toBe(true);
    });

    it("refreshes an expiring credential once and deletes every project's webhook with it (#496)", async () => {
      const spies = withSourceSpies();
      const { refreshTokens } = refreshing(spies.adapter);
      vi.mocked(loadCredential).mockResolvedValue(expiringIn(-1));
      sourceRows([hook("1001"), hook("1002")]);

      expect(await removeConnectionWebhook({ ...KEY, provider: "gitlab" })).toEqual({ kind: "removed" });

      expect(refreshTokens).toHaveBeenCalledOnce();
      expect(spies.remove.mock.calls.map(([input]) => input.credential)).toEqual([REFRESHED, REFRESHED]);
    });

    it("counts every project when the refresh fails and none could be tried (boundary: refresh refused on disconnect)", async () => {
      const spies = withSourceSpies();
      const { refreshTokens } = refreshing(spies.adapter);
      refreshTokens.mockRejectedValue(new AuthRevokedError("invalid_grant"));
      vi.mocked(loadCredential).mockResolvedValue(expiringIn(60_000));
      const rows = sourceRows([hook("1001"), hook("1002")]);

      const removal = await removeConnectionWebhook({ ...KEY, provider: "gitlab" });

      expect(removal).toEqual({ kind: "failed", referenceId: "ref123", left: 2 });
      expect(spies.remove).not.toHaveBeenCalled();
      expect(rows.deleted).toBe(false);
    });
  });

  describe("addMissingSourceWebhooks", () => {
    const ENDPOINT = {
      id: "42600000-0000-4000-8000-000000000003",
      provider: "gitlab" as const,
      workspaceId: WORKSPACE_ID,
      connectionId: CONNECTION_ID,
      secret: new Secret("stored-endpoint-secret"),
      connectionRevoked: false,
    };

    beforeEach(() => {
      vi.mocked(getWebhookEndpointSetup).mockResolvedValue({ id: ENDPOINT.id, setupMode: "automatic", perSource: true });
      vi.mocked(loadWebhookEndpoint).mockResolvedValue(ENDPOINT);
    });

    it("gives a project the sync reads since setup its webhook, on the instance's address with the stored secret", async () => {
      const { create } = withSourceSpies();
      vi.mocked(listWebhookSources).mockResolvedValue([
        { sourceId: "1001", name: "example-group/web", providerWebhookId: "hook_1001", providerWebhookOutdated: false, lastDeliveryAt: null },
      ]);
      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(1);
      expect(create.mock.calls.map(([input]) => input)).toEqual([
        { credential: WRITE, url: webhookUrl(ORIGIN, "gitlab", ENDPOINT.id), secret: ENDPOINT.secret, sourceId: "1002" },
      ]);
    });

    it("gives a project known only from its deliveries a webhook too, without taking a new place", async () => {
      const { create } = withSourceSpies();
      const full = Array.from({ length: WEBHOOK_SOURCES_PER_ENDPOINT - 1 }, (_, index) => ({
        sourceId: `9${index}`,
        name: `g/p${index}`,
        providerWebhookId: `hook_9${index}`,
        providerWebhookOutdated: false,
        lastDeliveryAt: null,
      }));
      vi.mocked(listWebhookSources).mockResolvedValue([
        ...full,
        { sourceId: "1001", name: "example-group/web", providerWebhookId: null, providerWebhookOutdated: false, lastDeliveryAt: null },
      ]);
      // The endpoint is at its limit: 1001 already has a row, and 1002 would need a new one.
      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(1);
      expect(create.mock.calls.map(([input]) => input.sourceId)).toEqual(["1001"]);
    });

    it.each([
      ["no webhook", null],
      ["a webhook added by hand", { id: "e", setupMode: "manual", perSource: false }],
      ["one automatic webhook for the whole connection", { id: "e", setupMode: "automatic", perSource: false }],
    ] as const)("does nothing for a connection with %s", async (_case, endpoint) => {
      const { listSources, create } = withSourceSpies();
      vi.mocked(getWebhookEndpointSetup).mockResolvedValue(endpoint);
      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(0);
      expect(listSources).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it("reads nothing for a provider without per-source webhooks (boundary: every other provider's sync)", async () => {
      withSpies(simulatedAdapters.resend);
      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "resend")).toBe(0);
      expect(getWebhookEndpointSetup).not.toHaveBeenCalled();
      expect(getConnectionWebhook).not.toHaveBeenCalled();
    });

    it("does nothing, with a warning, once a reconnect gave up the write access (boundary)", async () => {
      const { listSources } = withSourceSpies();
      vi.mocked(loadCredential).mockResolvedValue(credential(["simulated:read"]));
      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(0);
      expect(listSources).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith("webhook_setup.write_access_gone", expect.objectContaining({ connectionId: CONNECTION_ID }));
    });

    it("asks nothing more when every project has its webhook (boundary: none missing)", async () => {
      const { create } = withSourceSpies();
      vi.mocked(listWebhookSources).mockResolvedValue(
        SOURCES.map((source) => ({ sourceId: source.id, name: source.name, providerWebhookId: `hook_${source.id}`, providerWebhookOutdated: false, lastDeliveryAt: null })),
      );
      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(0);
      expect(create).not.toHaveBeenCalled();
    });

    it("starts no create once its share of the tick is nearly spent, leaving the rest for the next sync (boundary: every call takes the timeout, #534)", async () => {
      const many = Array.from({ length: 40 }, (_, index) => ({ id: String(index + 1), name: `g/p${index + 1}` }));
      const { create } = withSourceSpies(many);
      create.mockImplementation(async ({ sourceId }) => {
        await takesTimeout();
        return { webhookId: `hook_${sourceId}` };
      });

      const created = await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab");

      // The tick's route has maxDuration = 120 s and the sync before this pass takes most of it.
      expect(fakeClock.ms - START_MS).toBeLessThanOrEqual(30_000);
      expect(created).toBe(create.mock.calls.length);
      expect(created).toBeGreaterThan(0);
      expect(created).toBeLessThan(many.length);
      expect(noteSourcesWithoutWebhook).toHaveBeenCalledExactlyOnceWith({ endpointId: ENDPOINT.id, sources: many.slice(created) });
    });

    it("lists no project when updating older webhooks used up its share of the tick (boundary: budget spent before listing, #534)", async () => {
      const { update, listSources, create } = withSourceSpies();
      const outdated = Array.from({ length: 20 }, (_, index) => ({
        sourceId: String(index + 1),
        name: `g/p${index + 1}`,
        providerWebhookId: `hook_${index + 1}`,
        providerWebhookOutdated: true,
        lastDeliveryAt: null,
      }));
      vi.mocked(listWebhookSources).mockResolvedValue(outdated);
      update.mockImplementation(takesTimeout);

      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(0);

      expect(fakeClock.ms - START_MS).toBeLessThanOrEqual(30_000);
      expect(update.mock.calls.length).toBeLessThan(outdated.length);
      expect(listSources).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith("webhook_setup.sources_deferred", expect.objectContaining({ step: "list" }));
    });

    describe("webhooks a disconnect left (#534)", () => {
      // Both projects the sync reads still have the rows a disconnect kept; 1001's webhook is also
      // one an older build made.
      const KEPT: SourceWebhook[] = [
        { sourceId: "1001", name: "example-group/web", providerWebhookId: "hook_1001" },
        { sourceId: "1002", name: "example-group/api", providerWebhookId: "hook_1002" },
      ];

      /** The endpoint's rows, source to webhook id, as the database holds them through the pass. */
      function keptRows() {
        const rows = new Map<string, string | null>(KEPT.map((hook) => [hook.sourceId, hook.providerWebhookId]));
        vi.mocked(listWebhookSources).mockResolvedValue(
          KEPT.map((hook) => ({ ...hook, providerWebhookOutdated: hook.sourceId === "1001", lastDeliveryAt: null })),
        );
        vi.mocked(listKeptSourceWebhooks).mockResolvedValue(KEPT);
        vi.mocked(forgetSourceWebhooks).mockImplementation(({ hooks: forgotten }) => {
          for (const hook of forgotten) if (rows.get(hook.sourceId) === hook.providerWebhookId) rows.delete(hook.sourceId);
          return Promise.resolve();
        });
        vi.mocked(saveCreatedWebhookSource).mockImplementation(({ source, providerWebhookId }) => {
          if ((rows.get(source.id) ?? null) !== null) return Promise.resolve(false);
          rows.set(source.id, providerWebhookId);
          return Promise.resolve(true);
        });
        return rows;
      }

      it("deletes each one and gives its project a new webhook, so no row is left naming one the user deleted by hand", async () => {
        const { remove, create, update } = withSourceSpies();
        create.mockImplementation(({ sourceId }) => Promise.resolve({ webhookId: `new_${sourceId}` }));
        const rows = keptRows();

        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(2);

        // One already deleted by hand answers 404, which GitLab's remove counts as deleted.
        expect(remove.mock.calls.map(([input]) => input)).toEqual([
          { credential: WRITE, webhookId: "hook_1001", sourceId: "1001" },
          { credential: WRITE, webhookId: "hook_1002", sourceId: "1002" },
        ]);
        expect(Object.fromEntries(rows)).toEqual({ "1001": "new_1001", "1002": "new_1002" });
        // Deleted rather than updated, although an older build made it.
        expect(update).not.toHaveBeenCalled();
      });

      it("keeps the row and its mark where GitLab refuses the delete, and leaves that project for the next sync (boundary: delete fails)", async () => {
        const { remove, create } = withSourceSpies();
        create.mockImplementation(({ sourceId }) => Promise.resolve({ webhookId: `new_${sourceId}` }));
        remove.mockImplementation(({ sourceId }) => (sourceId === "1001" ? Promise.reject(new Error("403 Forbidden")) : Promise.resolve()));
        const rows = keptRows();

        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(1);

        expect(Object.fromEntries(rows)).toEqual({ "1001": "hook_1001", "1002": "new_1002" });
        expect(create.mock.calls.map(([input]) => input.sourceId)).toEqual(["1002"]);
        expect(logError).toHaveBeenCalledWith("webhook_setup.kept_sources_failed", expect.any(Error), expect.objectContaining({ failed: 1 }));
      });

      it("starts no delete once its share of the tick is nearly spent, and lists no project (boundary: every delete takes the timeout)", async () => {
        const { remove, listSources } = withSourceSpies();
        const many = Array.from({ length: 40 }, (_, index) => ({ sourceId: String(index + 1), name: `g/p${index + 1}`, providerWebhookId: `hook_${index + 1}` }));
        vi.mocked(listKeptSourceWebhooks).mockResolvedValue(many);
        vi.mocked(listWebhookSources).mockResolvedValue(many.map((hook) => ({ ...hook, providerWebhookOutdated: false, lastDeliveryAt: null })));
        remove.mockImplementation(takesTimeout);

        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(0);

        expect(fakeClock.ms - START_MS).toBeLessThanOrEqual(30_000);
        expect(remove.mock.calls.length).toBeLessThan(many.length);
        expect(listSources).not.toHaveBeenCalled();
      });
    });

    describe("webhooks an older build made (#617)", () => {
      // 1001 holds a webhook made before #616 and 1002 one made since; both are projects the sync reads.
      const sources = (outdated: boolean) => [
        { sourceId: "1001", name: "example-group/web", providerWebhookId: "hook_1001", providerWebhookOutdated: outdated, lastDeliveryAt: null },
        { sourceId: "1002", name: "example-group/api", providerWebhookId: "hook_1002", providerWebhookOutdated: false, lastDeliveryAt: null },
      ];

      it("updates each marked webhook once, with the address and secret create gets, then clears its mark", async () => {
        const { update, create } = withSourceSpies();
        vi.mocked(listWebhookSources).mockResolvedValue(sources(true));
        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(0);
        expect(update.mock.calls.map(([input]) => input)).toEqual([
          { credential: WRITE, url: webhookUrl(ORIGIN, "gitlab", ENDPOINT.id), secret: ENDPOINT.secret, sourceId: "1001", webhookId: "hook_1001" },
        ]);
        expect(markSourceWebhookCurrent).toHaveBeenCalledExactlyOnceWith({ endpointId: ENDPOINT.id, sourceId: "1001", providerWebhookId: "hook_1001" });
        expect(create).not.toHaveBeenCalled();
      });

      it("calls nothing when no webhook is marked (boundary: every sync after the first)", async () => {
        const { update } = withSourceSpies();
        vi.mocked(listWebhookSources).mockResolvedValue(sources(false));
        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(0);
        expect(update).not.toHaveBeenCalled();
        expect(markSourceWebhookCurrent).not.toHaveBeenCalled();
      });

      it("skips a marked source that holds no webhook, since there is nothing to update (boundary)", async () => {
        const { update, create } = withSourceSpies();
        vi.mocked(listWebhookSources).mockResolvedValue([
          { sourceId: "1001", name: "example-group/web", providerWebhookId: null, providerWebhookOutdated: true, lastDeliveryAt: null },
        ]);
        // 1001 gets a new webhook as a missing one instead, and so does 1002.
        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(2);
        expect(create.mock.calls.map(([input]) => input.sourceId)).toEqual(["1001", "1002"]);
        expect(update).not.toHaveBeenCalled();
      });

      it.each([
        ["the update fails at GitLab", "update"],
        ["clearing the mark fails after a successful update", "mark"],
      ] as const)("logs it and still adds the missing webhooks when %s, so the next sync tries again (boundary)", async (_name, failing) => {
        const { update, create } = withSourceSpies();
        if (failing === "update") update.mockRejectedValue(new Error("GitLab unavailable"));
        else vi.mocked(markSourceWebhookCurrent).mockRejectedValue(new Error("webhook_sources update failed (code 57014)."));
        // Only 1001 is stored, so 1002 is missing and gets its webhook after the failure.
        vi.mocked(listWebhookSources).mockResolvedValue(sources(true).filter((source) => source.sourceId === "1001"));
        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(1);
        expect(markSourceWebhookCurrent).toHaveBeenCalledTimes(failing === "update" ? 0 : 1);
        expect(logError).toHaveBeenCalledWith("webhook_setup.source_update_failed", expect.any(Error), expect.objectContaining({ sourceId: "1001" }));
        expect(create.mock.calls.map(([input]) => input.sourceId)).toEqual(["1002"]);
      });

      it("leaves a marked webhook alone for an adapter without update, and still adds the missing ones (boundary)", async () => {
        const { create } = withSourceSpies(SOURCES, { withUpdate: false });
        vi.mocked(listWebhookSources).mockResolvedValue(sources(true).filter((source) => source.sourceId === "1001"));
        expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(1);
        expect(markSourceWebhookCurrent).not.toHaveBeenCalled();
        expect(create.mock.calls.map(([input]) => input.sourceId)).toEqual(["1002"]);
      });
    });

    it("throws when every missing webhook fails, so the sync logs it (boundary: GitLab fails)", async () => {
      const { create } = withSourceSpies();
      create.mockRejectedValue(new Error("GitLab unavailable"));
      await expect(addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).rejects.toThrow("No new gitlab webhook could be created.");
    });

    it("refreshes an expiring credential once before listing projects and creating the missing webhooks (#496)", async () => {
      const spies = withSourceSpies();
      const { refreshTokens } = refreshing(spies.adapter);
      vi.mocked(loadCredential).mockResolvedValue(expiringIn(60_000));

      expect(await addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).toBe(2);

      expect(refreshTokens).toHaveBeenCalledOnce();
      expect(saveCredential).toHaveBeenCalledExactlyOnceWith({ ...KEY, credential: REFRESHED });
      expect(spies.listSources).toHaveBeenCalledWith(expect.objectContaining({ credential: REFRESHED }), expect.anything());
      const withRefreshed = [expect.objectContaining({ credential: REFRESHED }), expect.anything()];
      expect(spies.create.mock.calls).toEqual([withRefreshed, withRefreshed]);
    });

    it("throws without asking GitLab anything when the refresh fails, so the sync logs it (boundary: refresh refused)", async () => {
      const spies = withSourceSpies();
      const { refreshTokens } = refreshing(spies.adapter);
      refreshTokens.mockRejectedValue(new AuthRevokedError("invalid_grant"));
      vi.mocked(loadCredential).mockResolvedValue(expiringIn(60_000));

      await expect(addMissingSourceWebhooks(WORKSPACE_ID, CONNECTION_ID, "gitlab")).rejects.toBeInstanceOf(AuthRevokedError);
      expect(spies.listSources).not.toHaveBeenCalled();
      expect(spies.create).not.toHaveBeenCalled();
    });
  });
});
