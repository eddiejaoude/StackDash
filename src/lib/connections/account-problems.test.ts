import { describe, expect, it } from "vitest";

import { accountProblem, othersKeepSyncing } from "./account-problems";

/*
 * What the connection page says about an account the sync skips or could not read (#761): never
 * the error code, always a reason in words, and nothing for an account the sync reads or never
 * reads, or for any account of a connection no sync runs for.
 */

const PROVIDER = "Example provider";
const healthy = { included: true, not_covered_since: null, last_error_code: null, last_error_reference: null };
const failedRead = { ...healthy, last_error_code: "timeout", last_error_reference: "REF-0A1B2C3D" };
const notCovered = { ...healthy, not_covered_since: "2026-12-02T18:00:00+00:00" };

describe("accountProblem", () => {
  it("names a failed read in words with its reference (happy path)", () => {
    expect(accountProblem(failedRead, "active", PROVIDER)).toEqual({
      kind: "failed",
      reason: "Example provider did not answer in time.",
      reference: "REF-0A1B2C3D",
    });
  });

  it.each([
    { code: "provider_unavailable", reason: "Example provider answered with an error." },
    { code: "invalid_response", reason: "Example provider could not find it, or sent an answer StackDash could not use." },
    { code: "internal_error", reason: "StackDash could not finish reading it." },
    { code: "a_code_added_later", reason: "StackDash could not finish reading it." },
  ])("words $code without showing the code (boundary: every recorded code)", ({ code, reason }) => {
    const problem = accountProblem({ ...healthy, last_error_code: code, last_error_reference: "REF-0A1B2C3D" }, "active", PROVIDER);

    expect(problem).toMatchObject({ kind: "failed", reason });
    expect(JSON.stringify(problem)).not.toContain(code);
  });

  it("names an account the grant does not cover with when it was found, over a failure recorded before (boundary: both set)", () => {
    expect(accountProblem({ ...notCovered, last_error_code: "provider_unavailable", last_error_reference: "REF-0A1B2C3D" }, "active", PROVIDER)).toEqual({
      kind: "not_covered",
      since: new Date("2026-12-02T18:00:00.000Z"),
    });
  });

  it.each([
    { name: "an account the sync reads", account: healthy },
    { name: "an excluded account whose read failed", account: { ...failedRead, included: false } },
    { name: "an excluded account the grant does not cover", account: { ...notCovered, included: false } },
  ])("names nothing for $name (boundary: nothing to say)", ({ account }) => {
    expect(accountProblem(account, "active", PROVIDER)).toBeNull();
  });

  it("names a failure stored without a reference, showing none (boundary: null reference)", () => {
    expect(accountProblem({ ...healthy, last_error_code: "timeout" }, "active", PROVIDER)).toMatchObject({ kind: "failed", reference: null });
  });

  it("still names both on a failed connection, which the scheduler tries every hour (boundary: failed)", () => {
    expect(accountProblem(failedRead, "failed", PROVIDER)).toMatchObject({ kind: "failed" });
    expect(accountProblem(notCovered, "failed", PROVIDER)).toMatchObject({ kind: "not_covered" });
  });

  it.each(["needs_attention", "revoked", "pending"] as const)("names nothing on a %s connection, which no sync runs for (boundary: not synced)", (status) => {
    expect(accountProblem(failedRead, status, PROVIDER)).toBeNull();
    expect(accountProblem(notCovered, status, PROVIDER)).toBeNull();
  });
});

describe("othersKeepSyncing", () => {
  const accounts = [
    { id: "acct-team", included: true },
    { id: "acct-sandbox", included: true },
    { id: "acct-archive", included: false },
  ];

  const synced = { status: "active", consecutive_failures: 0 } as const;

  it("says so on an active connection whose last sync read an account, with an included account it does not name (happy path)", () => {
    expect(othersKeepSyncing(synced, accounts, new Set(["acct-sandbox"]))).toBe(true);
  });

  it.each(["failed", "needs_attention", "revoked", "pending"] as const)("never says so on a %s connection (boundary: not active)", (status) => {
    expect(othersKeepSyncing({ status, consecutive_failures: 0 }, accounts, new Set(["acct-sandbox"]))).toBe(false);
  });

  it.each([1, 4])("does not say so on an active connection after %i failed syncs, as while the job retries an outage (boundary: read nothing)", (failures) => {
    expect(othersKeepSyncing({ status: "active", consecutive_failures: failures }, accounts, new Set(["acct-sandbox"]))).toBe(false);
  });

  it("does not say so when every included account is named, whatever is excluded (boundary: no other account syncing)", () => {
    expect(othersKeepSyncing(synced, accounts, new Set(["acct-team", "acct-sandbox"]))).toBe(false);
  });
});
