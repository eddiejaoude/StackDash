import { describe, expect, it } from "vitest";

import { declaredCapabilities, declaredSpendCurrency } from "@/lib/adapters/registry";
import type { ProviderId } from "@/lib/alerts/rule-schema";

import { connectAlertOffer, type CoverageRule } from "./connect-offer";

/*
 * Which alert each provider is offered when it connects (#702), read from the adapters' own
 * declarations, and which existing rules already cover it, so a reconnect never offers twice.
 */

const CONNECTION_ID = "70200000-0000-4000-8000-000000000001";
const OTHER_CONNECTION_ID = "70200000-0000-4000-8000-000000000002";

function offerFor(provider: ProviderId, rules: readonly CoverageRule[] = []) {
  return connectAlertOffer({
    provider,
    connectionId: CONNECTION_ID,
    capabilities: declaredCapabilities(provider),
    spendCurrency: declaredSpendCurrency(provider),
    rules,
  });
}

function rule(change: Partial<CoverageRule>): CoverageRule {
  return { kind: "allowance_percent", scope: "workspace", provider: null, connection_id: null, currency: null, ...change };
}

describe("connectAlertOffer: the rule each provider is offered", () => {
  it.each<ProviderId>(["resend", "supabase", "posthog", "railway", "gitlab"])("offers %s the allowance rules", (provider) => {
    expect(offerFor(provider)).toEqual({ rule: "allowance", coveredBy: null, currency: null });
  });

  it.each<ProviderId>(["vercel", "github", "polar", "digitalocean"])("offers %s a spend rule in USD, its declared currency", (provider) => {
    expect(offerFor(provider)).toEqual({ rule: "spend", coveredBy: null, currency: "USD" });
  });

  it("offers Stripe a spend rule whose currency the member chooses (boundary: no declared currency)", () => {
    expect(offerFor("stripe")).toEqual({ rule: "spend", coveredBy: null, currency: null });
  });

  it("offers Sentry no rule (boundary: neither allowance nor spending)", () => {
    expect(offerFor("sentry")).toEqual({ rule: "none", coveredBy: null, currency: null });
  });

  it("prefers the allowance rules when a provider declares both allowance and spending", () => {
    const offer = connectAlertOffer({
      provider: "fake",
      connectionId: CONNECTION_ID,
      capabilities: { allowance: true, spending: true },
      spendCurrency: "USD",
      rules: [],
    });
    expect(offer).toEqual({ rule: "allowance", coveredBy: null, currency: null });
  });
});

describe("connectAlertOffer: rules that already cover the provider", () => {
  it.each<[string, CoverageRule]>([
    ["the whole workspace", rule({ scope: "workspace" })],
    ["this provider", rule({ scope: "provider", provider: "resend" })],
    ["this connection", rule({ scope: "connection", connection_id: CONNECTION_ID })],
  ])("counts an allowance rule for %s", (_scope, existing) => {
    expect(offerFor("resend", [existing]).coveredBy).toBe(existing);
  });

  it.each<[string, CoverageRule]>([
    ["another provider", rule({ scope: "provider", provider: "supabase" })],
    ["another connection", rule({ scope: "connection", connection_id: OTHER_CONNECTION_ID })],
    ["a project", rule({ scope: "project" })],
    ["spend rather than allowances", rule({ kind: "spend_amount", scope: "workspace", currency: "USD" })],
  ])("does not count an allowance offer covered by a rule for %s (boundary)", (_case, existing) => {
    expect(offerFor("resend", [existing]).coveredBy).toBeNull();
  });

  it.each<[string, CoverageRule]>([
    ["a spend amount for the whole workspace", rule({ kind: "spend_amount", scope: "workspace", currency: "USD" })],
    ["a spend amount for this provider", rule({ kind: "spend_amount", scope: "provider", provider: "vercel", currency: "USD" })],
    ["a spend amount for this connection", rule({ kind: "spend_amount", scope: "connection", connection_id: CONNECTION_ID, currency: "USD" })],
    ["a budget percentage for the whole workspace", rule({ kind: "budget_percent", scope: "workspace" })],
  ])("counts %s as covering a spend offer", (_case, existing) => {
    expect(offerFor("vercel", [existing]).coveredBy).toBe(existing);
  });

  it.each<[string, CoverageRule]>([
    ["a spend amount in another currency", rule({ kind: "spend_amount", scope: "provider", provider: "vercel", currency: "EUR" })],
    ["an allowance rule", rule({ scope: "provider", provider: "vercel" })],
    ["a spend amount for another provider", rule({ kind: "spend_amount", scope: "provider", provider: "github", currency: "USD" })],
  ])("does not count %s as covering Vercel's USD spend (boundary)", (_case, existing) => {
    expect(offerFor("vercel", [existing]).coveredBy).toBeNull();
  });

  it("counts a Stripe spend amount in any currency, since Stripe declares none", () => {
    const existing = rule({ kind: "spend_amount", scope: "provider", provider: "stripe", currency: "EUR" });
    expect(offerFor("stripe", [existing]).coveredBy).toBe(existing);
  });

  it("finds the rules a reconnect left behind, naming the oldest", () => {
    const suggested = [75, 90, 100].map(() => rule({ scope: "provider", provider: "resend" }));
    expect(offerFor("resend", suggested).coveredBy).toBe(suggested[0]);
  });

  it("never reports Sentry covered, whatever rules exist (boundary)", () => {
    expect(offerFor("sentry", [rule({ scope: "workspace" }), rule({ kind: "spend_amount", currency: "USD" })]).coveredBy).toBeNull();
  });
});
