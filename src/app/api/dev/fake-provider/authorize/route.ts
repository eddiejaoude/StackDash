import { NextResponse } from "next/server";
import { z } from "zod";

import {
  FAKE_CALLBACK_PATH,
  FAKE_CODE_PREFIX,
  FAKE_PROVIDER_ENABLE_ENV,
  FakeModeSchema,
  fakeScopes,
  parseFakeScopes,
} from "@/lib/adapters/fake";
import {
  isProviderSimulationEnabled,
  simulatedAdapters,
  simulatedAuthorizationCode,
  simulatedSeedOfAccounts,
} from "@/lib/adapters/simulated";
import { isSimulatedCredential, SIMULATED_SCOPE } from "@/lib/adapters/simulated/marker";
import { liveProviderIds, type LiveProviderId, type OAuthCredential } from "@/lib/adapters/types";
import { isStateToken } from "@/lib/connections/oauth-state";
import { DecryptionFailedError, UnknownEncryptionKeyError } from "@/lib/crypto/credentials";
import { loadCredential, type CredentialKey } from "@/lib/data/credentials";
import { logError } from "@/lib/log/logger";
import { createAdminClient } from "@/lib/supabase/admin";

const LiveProviderIdSchema = z.enum(liveProviderIds);

function plainText(message: string, status: number): NextResponse {
  return new NextResponse(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/**
 * The redirect target must be StackDash's own callback for this provider: anything else is an
 * open redirect. Returns the callback carrying the state, or an error response.
 */
function callbackFor(requestUrl: URL, path: string): URL | NextResponse {
  const query = requestUrl.searchParams;
  const state = query.get("state");
  if (state === null || state.length === 0) return plainText("Missing state.", 400);
  const callback = new URL(path, requestUrl.origin);
  if (query.get("redirect_uri") !== callback.href) {
    return plainText(`redirect_uri must be ${callback.href}.`, 400);
  }
  callback.searchParams.set("state", state);
  return callback;
}

/** `error=access_denied` (the user pressed Cancel), an unsupported error, or null to approve. */
function cancelled(query: URLSearchParams, callback: URL): NextResponse | null {
  const error = query.get("error");
  if (error === null) return null;
  if (error !== "access_denied") return plainText("Only error=access_denied is supported.", 400);
  callback.searchParams.set("error", "access_denied");
  return NextResponse.redirect(callback, 302);
}

function fakeConsent(requestUrl: URL): NextResponse {
  if (process.env[FAKE_PROVIDER_ENABLE_ENV] !== "1") return plainText("Not found", 404);
  const query = requestUrl.searchParams;
  const callback = callbackFor(requestUrl, FAKE_CALLBACK_PATH);
  if (callback instanceof NextResponse) return callback;
  const denied = cancelled(query, callback);
  if (denied !== null) return denied;

  const requestedText = query.get("scope") ?? "";
  const requested = parseFakeScopes(requestedText);
  const declinedText = query.get("decline") ?? "";
  const declined = parseFakeScopes(declinedText);
  // Unknown scope names are rejected rather than dropped, so a typo in a test fails loudly.
  const known: ReadonlySet<string> = new Set(fakeScopes);
  const unknown = [...requestedText.split(/\s+/), ...declinedText.split(/\s+/)].filter(
    (scope) => scope.length > 0 && !known.has(scope),
  );
  if (requested.length === 0 || unknown.length > 0) {
    return plainText(`scope and decline may only list: ${fakeScopes.join(", ")}.`, 400);
  }

  const mode = query.get("mode");
  if (mode !== null) {
    if (!FakeModeSchema.safeParse(mode).success) return plainText("Unknown mode.", 400);
    callback.searchParams.set("mode", mode);
  }

  callback.searchParams.set("code", `${FAKE_CODE_PREFIX}${crypto.randomUUID()}`);
  callback.searchParams.set("granted_scope", requested.filter((scope) => !declined.includes(scope)).join(" "));
  return NextResponse.redirect(callback, 302);
}

/**
 * The connection's credential, or null when none is stored or it cannot be decrypted (sealed with
 * a key that is no longer configured, or damaged): reconnecting is that row's remedy, so it must
 * not block the reconnect. A failed select still throws, because it is transient.
 */
async function readableCredential(key: CredentialKey): Promise<OAuthCredential | null> {
  try {
    return await loadCredential(key);
  } catch (error) {
    if (error instanceof DecryptionFailedError || error instanceof UnknownEncryptionKeyError) return null;
    throw error;
  }
}

/**
 * The seed of the simulated grant a reconnect replaces, or null for a first connect (#529). The
 * state is the one the start route stored for this flow and the callback consumes, so it is read
 * here without deleting it; it names the connection being reconnected. Only a seed leaves this
 * function, never a token, and the seed is not secret: every account id of the grant is made from
 * it. The seed is the credential's; with no readable credential (Disconnect deleted it, or its key
 * is gone) it is recovered from the connection's accounts, which outlive both. A state for another
 * provider, a credential the simulator did not mint, or accounts no simulated grant listed keep
 * nothing, and the grant gets a fresh seed as before.
 */
async function reconnectSeed(state: string, provider: LiveProviderId): Promise<string | null> {
  if (!isStateToken(state)) return null;
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("oauth_states")
    .select("workspace_id, provider, reconnect_connection_id")
    .eq("state", state)
    .maybeSingle();
  if (error) throw new Error(`oauth_states lookup failed (code ${error.code}).`);
  if (data === null || data.provider !== provider || data.reconnect_connection_id === null) return null;
  const key = { workspaceId: data.workspace_id, connectionId: data.reconnect_connection_id };
  const credential = await readableCredential(key);
  if (credential !== null) return isSimulatedCredential(credential) ? (credential.metadata?.seed ?? null) : null;

  // The accounts the grant covers first, then included ones, then the latest written: a reconnect
  // marks an account of an earlier grant not covered (#761), which also makes it the latest written
  // until the next sync, and before that such an account was only synced less recently.
  const { data: accounts, error: accountsError } = await admin
    .from("external_accounts")
    .select("external_id, display_name")
    .eq("workspace_id", key.workspaceId)
    .eq("connection_id", key.connectionId)
    .order("not_covered_since", { ascending: false, nullsFirst: true })
    .order("included", { ascending: false })
    .order("updated_at", { ascending: false });
  if (accountsError) throw new Error(`external_accounts lookup failed (code ${accountsError.code}).`);
  return simulatedSeedOfAccounts(
    provider,
    accounts.map((account) => ({ externalId: account.external_id, displayName: account.display_name })),
  );
}

/**
 * A simulated live provider (#131): one read scope, approved at once, no test switches. A
 * reconnect's code names the seed of the grant it replaces, so the connection keeps its accounts.
 */
async function simulatedConsent(requestUrl: URL, providerParam: string): Promise<NextResponse> {
  if (!isProviderSimulationEnabled()) return plainText("Not found", 404);
  const parsed = LiveProviderIdSchema.safeParse(providerParam);
  if (!parsed.success) return plainText(`provider must be one of: ${liveProviderIds.join(", ")}.`, 400);
  const provider: LiveProviderId = parsed.data;
  const query = requestUrl.searchParams;
  const callback = callbackFor(requestUrl, `/api/connections/${provider}/callback`);
  if (callback instanceof NextResponse) return callback;
  if (query.has("decline") || query.has("mode")) {
    return plainText("decline and mode are only for the example provider.", 400);
  }
  const denied = cancelled(query, callback);
  if (denied !== null) return denied;
  // The simulated read scope, followed by automatic webhook setup's write scope only for a provider
  // whose simulated adapter declares it (#426); any other scope is refused.
  const registration = simulatedAdapters[provider].webhooks?.registration;
  const writeScopes =
    registration?.kind === "connection" ? (registration.setup.automatic?.extraPermissions ?? []).map((permission) => permission.scope) : [];
  const allowed = [SIMULATED_SCOPE, ...writeScopes.map((scope) => `${SIMULATED_SCOPE} ${scope}`)];
  const requested = query.get("scope");
  if (requested === null || !allowed.includes(requested)) return plainText(`scope must be one of: ${allowed.join(", ")}.`, 400);

  // `callbackFor` refused a missing or empty state.
  const state = query.get("state") ?? "";
  let keptSeed: string | null;
  try {
    keptSeed = await reconnectSeed(state, provider);
  } catch (error) {
    // Failing rather than minting a fresh seed, which would give a reconnect a second account.
    const ref = logError("dev.simulated_consent_failed", error, { provider });
    return plainText(`The simulated consent screen could not read this connect flow. Go back to Connections and connect again. Reference ${ref}.`, 500);
  }
  callback.searchParams.set("code", simulatedAuthorizationCode(keptSeed));
  callback.searchParams.set("granted_scope", requested);
  return NextResponse.redirect(callback, 302);
}

/**
 * Dev-only consent screen (#40, #131), for tests, e2e, and local demos. It approves at once and
 * redirects to StackDash's own callback, so the connect flow runs end to end without a real OAuth
 * app. Without `provider` it is the fake provider's screen, served only when
 * STACKDASH_ENABLE_FAKE_PROVIDER is "1", with these test switches in the query:
 * - `decline=usage:read` (space-separated scopes): the user unticked those scopes.
 * - `error=access_denied`: the user pressed Cancel.
 * - `mode=rate_limited|revoked|unavailable`: forwarded so later calls on the connection fail.
 *
 * With `provider=<live provider id>` it is that provider's simulated screen, served only while
 * provider simulation is enabled; `error=access_denied` is its only switch.
 *
 * Flags are read on every request, not at module load, so they cannot be baked into a build.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const requestUrl = new URL(request.url);
  const provider = requestUrl.searchParams.get("provider");
  return provider === null ? fakeConsent(requestUrl) : simulatedConsent(requestUrl, provider);
}
