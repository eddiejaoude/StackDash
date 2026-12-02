import { describe, expect, it } from "vitest";

import { fakeSupabase } from "./fake-postgrest";

const typeIds = ["github.stars.milestone", "github.stars.daily", "github.starsXdaily", "stripe.payment.succeeded"];

async function like(pattern: string): Promise<string[]> {
  const { db } = fakeSupabase({ activity_events: typeIds.map((type_id) => ({ type_id })) });
  const { data, error } = await db.from("activity_events").select("type_id").like("type_id", pattern);
  if (error) throw new Error(error.message);
  return data.map((row) => row.type_id);
}

describe("fakeSupabase like", () => {
  it("matches any run with PostgREST's `*` (happy path)", async () => {
    expect(await like("github.stars.*")).toEqual(["github.stars.milestone", "github.stars.daily"]);
  });

  it("matches any run with Postgres's `%`, as PostgREST passes it through (boundary: `%`)", async () => {
    expect(await like("%.payment.%")).toEqual(["stripe.payment.succeeded"]);
  });

  it("matches exactly one character with `_`, and a `.` only itself (boundary: `_` and `.`)", async () => {
    expect(await like("github.stars_daily")).toEqual(["github.stars.daily", "github.starsXdaily"]);
    expect(await like("github.stars.dail")).toEqual([]);
    expect(await like("github.stars.dail_")).toEqual(["github.stars.daily"]);
  });
});

const names = ["Acme 100%", "Acme 1000", "acme_web", "AcmeXweb", "C:\\acme", "C:Xacme"];

async function match(operator: "like" | "ilike", pattern: string) {
  const { db } = fakeSupabase({ projects: names.map((name) => ({ name })) });
  return operator === "like" ? db.from("projects").select("name").like("name", pattern) : db.from("projects").select("name").ilike("name", pattern);
}

async function matched(operator: "like" | "ilike", pattern: string): Promise<string[]> {
  const { data, error } = await match(operator, pattern);
  if (error) throw new Error(error.message);
  return data.map((row) => row.name);
}

describe("fakeSupabase ilike and escapes", () => {
  it("ignores case with ilike, where like does not (happy path)", async () => {
    expect(await matched("ilike", "ACME\\_WEB")).toEqual(["acme_web"]);
    expect(await matched("like", "ACME\\_WEB")).toEqual([]);
  });

  it("matches only a literal `%` or `_` when escaped (boundary: escaped wildcards)", async () => {
    expect(await matched("like", "Acme 100\\%")).toEqual(["Acme 100%"]);
    expect(await matched("like", "Acme 100%")).toEqual(["Acme 100%", "Acme 1000"]);
    expect(await matched("ilike", "acme\\_web")).toEqual(["acme_web"]);
    expect(await matched("ilike", "acme_web")).toEqual(["acme_web", "AcmeXweb"]);
  });

  it("matches one backslash with `\\\\` (boundary: escaped escape)", async () => {
    expect(await matched("like", "C:\\\\acme")).toEqual(["C:\\acme"]);
  });

  it("refuses a pattern that ends with a lone backslash, as Postgres does (boundary: trailing escape)", async () => {
    const { data, error } = await match("like", "C:\\");
    expect(data).toBeNull();
    expect(error).not.toBeNull();
  });
});

describe("fakeSupabase update", () => {
  const rows = [
    { connection_id: "a", key_id: "old" },
    { connection_id: "b", key_id: "old" },
  ];

  it("applies the update to the matching rows only and answers them with the selected columns (happy path)", async () => {
    const { db, tables } = fakeSupabase({ connection_credentials: rows });
    const { data, error } = await db.from("connection_credentials").update({ key_id: "new" }).eq("connection_id", "a").select("connection_id");
    if (error) throw new Error(error.message);
    expect(data).toEqual([{ connection_id: "a" }]);
    expect(tables.connection_credentials).toEqual([
      { connection_id: "a", key_id: "new" },
      { connection_id: "b", key_id: "old" },
    ]);
  });

  it("answers no rows when no row matches, and never writes to the caller's arrays (boundary: compare-and-set miss)", async () => {
    const { db, tables } = fakeSupabase({ connection_credentials: rows });
    const { data, error } = await db
      .from("connection_credentials")
      .update({ key_id: "new" })
      .eq("connection_id", "a")
      .eq("key_id", "gone")
      .select("connection_id");
    if (error) throw new Error(error.message);
    expect(data).toEqual([]);
    await db.from("connection_credentials").update({ key_id: "new" }).eq("connection_id", "b");
    expect(tables.connection_credentials).toEqual([
      { connection_id: "a", key_id: "old" },
      { connection_id: "b", key_id: "new" },
    ]);
    expect(rows).toEqual([
      { connection_id: "a", key_id: "old" },
      { connection_id: "b", key_id: "old" },
    ]);
  });

  it("lets `intercept` answer a request instead of the fake (boundary: injected Postgres error)", async () => {
    const { db, tables } = fakeSupabase({ connection_credentials: rows }, {}, (request) =>
      request.method === "PATCH" ? new Response(JSON.stringify({ code: "57014", message: "canceled", details: null, hint: null }), { status: 500 }) : undefined,
    );
    const { error } = await db.from("connection_credentials").update({ key_id: "new" }).eq("connection_id", "a").select("connection_id");
    expect(error?.code).toBe("57014");
    expect(tables.connection_credentials).toEqual(rows);
  });
});

describe("fakeSupabase cs", () => {
  const connections = [
    { id: "both", granted_scopes: ["simulated:read", "usage:read"] },
    { id: "simulated", granted_scopes: ["simulated:read"] },
    { id: "none", granted_scopes: [] },
    { id: "null", granted_scopes: null },
  ];

  async function containing(scopes: string[]): Promise<string[]> {
    const { db } = fakeSupabase({ connections });
    const { data, error } = await db.from("connections").select("id").contains("granted_scopes", scopes);
    if (error) throw new Error(error.message);
    return data.map((row) => row.id);
  }

  it("matches an array column holding the one value (happy path)", async () => {
    expect(await containing(["simulated:read"])).toEqual(["both", "simulated"]);
  });

  it("matches only an array holding every listed value, in any order (boundary: several values)", async () => {
    expect(await containing(["simulated:read", "usage:read"])).toEqual(["both"]);
    expect(await containing(["usage:read", "simulated:read"])).toEqual(["both"]);
    expect(await containing(["simulated:read", "billing:read"])).toEqual([]);
  });

  it("never matches a null cell, not even for no values, as Postgres's null `@>` is not true (boundary: null and empty)", async () => {
    expect(await containing([])).toEqual(["both", "simulated", "none"]);
    expect(await containing(["usage:read"])).toEqual(["both"]);
  });

  it("answers a one value `cs` inside `or`, and a several value one with 400 (boundary: logic list)", async () => {
    const { db } = fakeSupabase({ connections });
    const one = await db.from("connections").select("id").or("granted_scopes.cs.{usage:read},id.eq.none");
    if (one.error) throw new Error(one.error.message);
    expect(one.data.map((row) => row.id)).toEqual(["both", "none"]);
    const several = await db.from("connections").select("id").or("granted_scopes.cs.{simulated:read,usage:read},id.eq.none");
    expect(several.status).toBe(400);
    expect(several.data).toBeNull();
  });
});

describe("fakeSupabase embeds", () => {
  const tables = {
    activity_events: [
      { id: "e1", external_account_id: "a1", connection_id: "c1" },
      { id: "e2", external_account_id: null, connection_id: "c-gone" },
    ],
    external_accounts: [{ id: "a1", display_name: "Acme web" }],
    connections: [{ id: "c1", display_name: "Acme", granted_scopes: ["read"] }],
  };

  it("embeds the related row's selected columns, many to one (happy path)", async () => {
    const { db } = fakeSupabase(tables);
    const { data } = await db.from("activity_events").select("id, external_accounts(display_name), connections(display_name, granted_scopes)").eq("id", "e1");
    expect(data).toEqual([{ id: "e1", external_accounts: { display_name: "Acme web" }, connections: { display_name: "Acme", granted_scopes: ["read"] } }]);
  });

  it("embeds null for a null or dangling reference, and refuses a table it does not hold or an embed it cannot answer (boundary: no related row)", async () => {
    const { db } = fakeSupabase(tables);
    const { data } = await db.from("activity_events").select("id, external_accounts(display_name), connections(display_name)").eq("id", "e2");
    expect(data).toEqual([{ id: "e2", external_accounts: null, connections: null }]);
    const unknown = await db.from("activity_events").select("id, projects(name)");
    expect(unknown.status).toBe(400);
    for (const select of ["id, connections!inner(display_name)", "id, external_accounts!fk(display_name)", "id, account:external_accounts(display_name)"]) {
      const refused = await db.from("activity_events").select(select);
      expect(refused.status, select).toBe(400);
      expect(refused.data, select).toBeNull();
    }
  });
});

describe("fakeSupabase order", () => {
  // Two accounts started, one never: Postgres's default puts the null last ascending and first descending.
  const accounts = [
    { id: "a2", last_sync_started_at: "2026-12-02T10:00:00.000Z" },
    { id: "a0", last_sync_started_at: null },
    { id: "a1", last_sync_started_at: "2026-12-02T09:00:00.000Z" },
  ];

  async function ids(options: { ascending: boolean; nullsFirst?: boolean }): Promise<string[]> {
    const { db } = fakeSupabase({ external_accounts: accounts });
    const { data, error } = await db.from("external_accounts").select("id").order("last_sync_started_at", options);
    if (error) throw new Error(error.message);
    return data.map((row) => row.id);
  }

  it("puts nulls last ascending and first descending, as Postgres does (happy path)", async () => {
    expect(await ids({ ascending: true })).toEqual(["a1", "a2", "a0"]);
    expect(await ids({ ascending: false })).toEqual(["a0", "a2", "a1"]);
  });

  it("puts nulls on the side nullsFirst names, either way round (boundary: explicit side)", async () => {
    expect(await ids({ ascending: true, nullsFirst: true })).toEqual(["a0", "a1", "a2"]);
    expect(await ids({ ascending: false, nullsFirst: false })).toEqual(["a2", "a1", "a0"]);
  });
});
