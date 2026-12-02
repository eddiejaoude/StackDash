import { describe, expect, it } from "vitest";

import { accountProblem } from "./account-problems";

/*
 * What the connection page says about an account the sync skips or could not read (#761): never
 * the error code, always a reason in words, and nothing for an account the sync reads or never reads.
 */

const PROVIDER = "Example provider";
const healthy = { included: true, not_covered_since: null, last_error_code: null, last_error_reference: null };

describe("accountProblem", () => {
  it("names a failed read in words with its reference (happy path)", () => {
    expect(accountProblem({ ...healthy, last_error_code: "timeout", last_error_reference: "REF-0A1B2C3D" }, PROVIDER)).toEqual({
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
    const problem = accountProblem({ ...healthy, last_error_code: code, last_error_reference: "REF-0A1B2C3D" }, PROVIDER);

    expect(problem).toMatchObject({ kind: "failed", reason });
    expect(JSON.stringify(problem)).not.toContain(code);
  });

  it("names an account the grant does not cover with when it was found, over a failure recorded before (boundary: both set)", () => {
    expect(
      accountProblem(
        { ...healthy, not_covered_since: "2026-12-02T18:00:00+00:00", last_error_code: "provider_unavailable", last_error_reference: "REF-0A1B2C3D" },
        PROVIDER,
      ),
    ).toEqual({ kind: "not_covered", since: new Date("2026-12-02T18:00:00.000Z") });
  });

  it.each([
    { name: "an account the sync reads", account: healthy },
    { name: "an excluded account whose read failed", account: { ...healthy, included: false, last_error_code: "timeout", last_error_reference: "REF-0A1B2C3D" } },
    { name: "an excluded account the grant does not cover", account: { ...healthy, included: false, not_covered_since: "2026-12-02T18:00:00+00:00" } },
  ])("names nothing for $name (boundary: nothing to say)", ({ account }) => {
    expect(accountProblem(account, PROVIDER)).toBeNull();
  });

  it("names a failure stored without a reference, showing none (boundary: null reference)", () => {
    expect(accountProblem({ ...healthy, last_error_code: "timeout" }, PROVIDER)).toMatchObject({ kind: "failed", reference: null });
  });
});
