import { describe, expect, it } from "vitest";

import type { IntegrationWebhooks } from "@/lib/adapters/registry";
import type { FullAccessPermission } from "@/lib/adapters/types";

import { deliveryCopy, integrationFigures, leadSentence, syncFrequency } from "./integrations";

describe("syncFrequency", () => {
  it.each([
    [3_600, "every hour"],
    [7_200, "every 2 hours"],
    [86_400, "every 24 hours"],
    [900, "every 15 minutes"],
    [5_400, "every 90 minutes"],
    [60, "every minute"],
  ])("reads a %i second interval as %s", (seconds, words) => {
    expect(syncFrequency(seconds)).toBe(words);
  });

  it.each([
    [61, "every 2 minutes"],
    [90, "every 2 minutes"],
    [3_601, "every 61 minutes"],
  ])("rounds a %i second interval up to %s, never promising a sooner sync", (seconds, words) => {
    expect(syncFrequency(seconds)).toBe(words);
  });
});

describe("leadSentence", () => {
  it("keeps the first sentence of a provider page's description", () => {
    expect(
      leadSentence(
        "StackDash reads your Vercel billing charges and deployments for one team or Hobby account. It installs as a Vercel Integration with three scopes.",
      ),
    ).toBe("StackDash reads your Vercel billing charges and deployments for one team or Hobby account.");
  });

  it("does not end the sentence at a dot inside a name or before a lowercase word", () => {
    expect(leadSentence("StackDash reads GitLab.com compute minutes, e.g. for pipelines. It asks for read_api.")).toBe(
      "StackDash reads GitLab.com compute minutes, e.g. for pipelines.",
    );
  });

  it.each([
    ["one sentence with no full stop", "StackDash reads Sentry errors", "StackDash reads Sentry errors"],
    ["empty text", "", ""],
  ])("returns the whole text for %s", (_title, text, lead) => {
    expect(leadSentence(text)).toBe(lead);
  });
});

const NO_FIGURES = { spending: false, usage: false, allowance: false, credits: false, revenue: false };

describe("integrationFigures", () => {
  it("offers spend alerts and unusual spend days to a provider that reports spend only", () => {
    expect(integrationFigures({ ...NO_FIGURES, spending: true })).toEqual({
      shown: ["spend"],
      notShown: ["usage", "plan allowances", "credit balance", "revenue"],
      alertKinds: ["spend_amount", "budget_percent"],
      unusualDays: ["spend"],
    });
  });

  it("lists every figure in page order with every alert when a provider reports them all", () => {
    expect(integrationFigures({ spending: true, usage: true, allowance: true, credits: true, revenue: true })).toEqual({
      shown: ["spend", "usage", "plan allowances", "credit balance", "revenue"],
      notShown: [],
      alertKinds: ["spend_amount", "budget_percent", "allowance_percent"],
      unusualDays: ["spend", "usage"],
    });
  });

  it("offers no unusual days for levels alone: allowances, credit, and revenue", () => {
    const figures = integrationFigures({ ...NO_FIGURES, allowance: true, credits: true, revenue: true });
    expect(figures.alertKinds).toEqual(["allowance_percent"]);
    expect(figures.unusualDays).toEqual([]);
  });

  it("shows nothing and offers nothing for a provider with no figures", () => {
    expect(integrationFigures(NO_FIGURES)).toEqual({
      shown: [],
      notShown: ["spend", "usage", "plan allowances", "credit balance", "revenue"],
      alertKinds: [],
      unusualDays: [],
    });
  });
});

const WRITE_ACCESS: FullAccessPermission = {
  scope: "webhooks:write",
  access: "full",
  description: "Create and delete webhooks.",
  fullAccessReason: "No read-only scope can create a webhook.",
};

function copy(webhooks: IntegrationWebhooks, readOnly = true, pollIntervalSeconds = 3_600): string {
  return deliveryCopy({ name: "Acme", webhooks, pollIntervalSeconds, readOnly }).join(" ");
}

describe("deliveryCopy", () => {
  it("says a polling only provider shows new events after the next sync, at its own interval", () => {
    const text = copy({ kind: "none" }, true, 900);
    expect(text).toContain("every 15 minutes");
    expect(text).toContain("after the next sync");
    expect(text).not.toContain("by webhook");
  });

  it("asks nothing of the member when the provider sends to StackDash's own registration", () => {
    const text = copy({ kind: "app" }, true, 7_200);
    expect(text).toContain("with nothing for you to set up");
    expect(text).toContain("every 2 hours");
  });

  // No adapter declares which event types its webhooks carry, and some arrive by the sync only
  // (GitHub releases, Sentry releases), so neither webhook kind may claim every event arrives live.
  it.each<[string, IntegrationWebhooks]>([
    ["StackDash's own registration", { kind: "app" }],
    ["a connection's webhooks", { kind: "connection", automatic: null }],
  ])("says webhooks carry only some events, and the sync the rest, for %s", (_title, webhooks) => {
    const text = copy(webhooks);
    expect(text).toContain("Acme sends some events to StackDash by webhook");
    expect(text).toContain("for the events that do not arrive by webhook");
  });

  it("has the member add a connection's webhooks when StackDash cannot", () => {
    expect(copy({ kind: "connection", automatic: null })).toContain("You add them in Acme yourself.");
  });

  it("offers automatic setup with the access already granted when it needs no more", () => {
    expect(copy({ kind: "connection", automatic: { extraPermissions: [] } })).toContain(
      "StackDash can add them for you with the access you already granted, or you can add them in Acme yourself.",
    );
  });

  it("says setting up by hand keeps StackDash read-only when automatic setup needs write access", () => {
    expect(copy({ kind: "connection", automatic: { extraPermissions: [WRITE_ACCESS] } })).toContain(
      "StackDash can add them for you, which asks Acme for more access, or you can add them in Acme yourself and keep StackDash read-only.",
    );
  });

  it("never claims StackDash stays read-only when the provider's own access is already full", () => {
    const text = copy({ kind: "connection", automatic: { extraPermissions: [WRITE_ACCESS] } }, false);
    expect(text).toContain("which asks Acme for more access, or you can add them in Acme yourself.");
    expect(text).not.toContain("read-only");
  });
});
