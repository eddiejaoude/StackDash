import { describe, expect, it } from "vitest";

import { manualRevokeMessage, manualRevokeStep } from "./revoke";

const RAILWAY_STEPS = "In Railway, open Account Settings, then Apps, choose StackDash, and choose Revoke Access.";

describe("manualRevokeStep", () => {
  it("names Railway's own revoke path", () => {
    expect(manualRevokeStep("railway")).toBe(RAILWAY_STEPS);
  });

  it("falls back to the account settings wording for a provider with no listed steps", () => {
    expect(manualRevokeStep("polar")).toBe("Remove StackDash's access in your Polar account settings.");
  });
});

describe("manualRevokeMessage", () => {
  it("gives Railway's revoke path after a disconnect, since Railway has no revocation endpoint", () => {
    expect(manualRevokeMessage("railway", { kind: "unsupported" })).toBe(
      `Railway does not let apps revoke their own access. ${RAILWAY_STEPS}`,
    );
  });
});
