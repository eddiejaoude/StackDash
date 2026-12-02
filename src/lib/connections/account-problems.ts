import type { ExternalAccountSummary } from "@/lib/data/connections";

/*
 * Why the connection page names an account (#761): the connection's grant no longer covers it, so
 * every sync skips it until a reconnect lists it again, or its latest read failed, which every sync
 * tries again while the connection's other accounts sync. An excluded account is never read, so it
 * is never named.
 */

type AccountSyncState = Pick<ExternalAccountSummary, "included" | "not_covered_since" | "last_error_code" | "last_error_reference">;

export type AccountProblem =
  | Readonly<{ kind: "not_covered"; since: Date }>
  | Readonly<{ kind: "failed"; reason: string; reference: string | null }>;

/**
 * What keeps an included account from syncing, or null when nothing does. Not covered outranks a
 * failure: the sync skips such an account, so a failure recorded before it was marked is stale.
 */
export function accountProblem(account: AccountSyncState, providerName: string): AccountProblem | null {
  if (!account.included) return null;
  if (account.not_covered_since !== null) return { kind: "not_covered", since: new Date(account.not_covered_since) };
  if (account.last_error_code === null) return null;
  return { kind: "failed", reason: failureReason(account.last_error_code, providerName), reference: account.last_error_reference };
}

/**
 * The failure an account's read recorded (an adapter error code from src/lib/adapters/errors.ts, or
 * `internal_error`), in words: the page never shows the code itself.
 */
function failureReason(code: string, providerName: string): string {
  if (code === "provider_unavailable") return `${providerName} answered with an error.`;
  if (code === "timeout") return `${providerName} did not answer in time.`;
  if (code === "invalid_response") return `${providerName} could not find it, or sent an answer StackDash could not use.`;
  return "StackDash could not finish reading it.";
}
