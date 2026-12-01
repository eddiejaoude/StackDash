import { describe, expect, it, vi } from "vitest";

import { fakeSupabase, type Row } from "@/lib/supabase/fake-postgrest";

import { insertSuggestedSpendRule } from "./alert-rules";

/*
 * The spend rule offered when a provider connects (#702): one provider-wide spend amount rule per
 * provider and currency, so confirming twice, or confirming again after a reconnect, adds nothing.
 */

const { client } = vi.hoisted(() => ({ client: { db: null as unknown } }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => client.db }));

const WORKSPACE_ID = "70200000-0000-4000-8000-000000000001";
const OTHER_WORKSPACE_ID = "70200000-0000-4000-8000-000000000002";

function spendRule(change: Row = {}): Row {
  return {
    id: "70200000-0000-4000-8000-0000000000a1",
    workspace_id: WORKSPACE_ID,
    kind: "spend_amount",
    scope: "provider",
    provider: "vercel",
    currency: "USD",
    threshold_amount_minor: 5000,
    ...change,
  };
}

/** A fake whose inserts into alert_rules store the rule, as the database would, and are counted. */
function database(existing: readonly Row[]) {
  let inserts = 0;
  const stored: { tables: Record<string, readonly Row[]> } = { tables: {} };
  const fake = fakeSupabase({ alert_rules: existing }, {}, (request) => {
    if (request.method !== "POST" || request.table !== "alert_rules") return undefined;
    inserts += 1;
    stored.tables.alert_rules = [...(stored.tables.alert_rules ?? []), spendRule()];
    return new Response(null, { status: 201 });
  });
  stored.tables = fake.tables;
  client.db = fake.db;
  return { inserts: () => inserts };
}

describe("insertSuggestedSpendRule", () => {
  it("adds one rule, then nothing when confirmed again (boundary: duplicate submit)", async () => {
    const db = database([]);
    expect(await insertSuggestedSpendRule(WORKSPACE_ID, "vercel", 1000, "USD")).toBe(1);
    expect(await insertSuggestedSpendRule(WORKSPACE_ID, "vercel", 1000, "USD")).toBe(0);
    expect(db.inserts()).toBe(1);
  });

  it("adds nothing when the provider already has a spend rule in that currency, whatever its amount", async () => {
    const db = database([spendRule({ threshold_amount_minor: 2500 })]);
    expect(await insertSuggestedSpendRule(WORKSPACE_ID, "vercel", 1000, "USD")).toBe(0);
    expect(db.inserts()).toBe(0);
  });

  it.each<[string, Row]>([
    ["in another currency", spendRule({ currency: "EUR" })],
    ["for another provider", spendRule({ provider: "github" })],
    ["for the whole workspace", spendRule({ scope: "workspace", provider: null })],
    ["in another workspace", spendRule({ workspace_id: OTHER_WORKSPACE_ID })],
  ])("adds the rule beside a spend rule %s (boundary)", async (_case, existing) => {
    const db = database([existing]);
    expect(await insertSuggestedSpendRule(WORKSPACE_ID, "vercel", 1000, "USD")).toBe(1);
    expect(db.inserts()).toBe(1);
  });
});
