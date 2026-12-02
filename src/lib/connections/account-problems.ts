import type { ConnectionSummary, ExternalAccountSummary } from "@/lib/data/connections";
import { SYNCABLE_CONNECTION_STATUSES } from "@/lib/jobs/sync-connection";

/*
 * Why the connection page names an account (#761): the connection's grant no longer covers it, so
 * every sync skips it until a reconnect lists it again, or its latest read failed, which every sync
 * tries again while the connection's other accounts sync. An excluded account is never read, so it
 * is never named. Nor is any account of a connection no sync runs for (pending, waiting for a
 * reconnect, or disconnected): what the page says about the next sync would not hold.
 */

type ConnectionStatus = ConnectionSummary["status"];

type AccountSyncState = Pick<ExternalAccountSummary, "included" | "not_covered_since" | "last_error_code" | "last_error_reference">;

// The statuses a sync runs for: active, and failed, which the scheduler still tries every hour.
const SYNCED_STATUSES: ReadonlySet<ConnectionStatus> = new Set(SYNCABLE_CONNECTION_STATUSES);

export type AccountProblem =
  | Readonly<{ kind: "not_covered"; since: Date }>
  | Readonly<{ kind: "failed"; reason: string; reference: string | null }>;

/**
 * What keeps an included account of a connection a sync runs for from syncing, or null when
 * nothing does. Not covered outranks a failure: the sync skips such an account, so a failure
 * recorded before it was marked is stale.
 */
export function accountProblem(account: AccountSyncState, connectionStatus: ConnectionStatus, providerName: string): AccountProblem | null {
  if (!account.included || !SYNCED_STATUSES.has(connectionStatus)) return null;
  if (account.not_covered_since !== null) return { kind: "not_covered", since: new Date(account.not_covered_since) };
  if (account.last_error_code === null) return null;
  return { kind: "failed", reason: failureReason(account.last_error_code, providerName), reference: account.last_error_reference };
}

/**
 * Whether the page can say the connection's other accounts keep syncing: only while the connection
 * is active with no failed sync since its last good one, that is its last sync read an account.
 * A failed connection's syncs fail for every account, and so does an active one's while the job
 * retries a sync that read nothing, such as one the provider's outage stopped before it asked the
 * accounts the page does not name. And only when it has an included account that `named` (the
 * accounts the page names) leaves out.
 */
export function othersKeepSyncing(
  connection: Pick<ConnectionSummary, "status" | "consecutive_failures">,
  accounts: readonly Pick<ExternalAccountSummary, "id" | "included">[],
  named: Readonly<{ has: (accountId: string) => boolean }>,
): boolean {
  return (
    connection.status === "active" &&
    connection.consecutive_failures === 0 &&
    accounts.some((account) => account.included && !named.has(account.id))
  );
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
