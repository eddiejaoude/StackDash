import { createClient } from "@supabase/supabase-js";

import type { Database } from "@/lib/supabase/database.types";

/*
 * Test only. A fake PostgREST that behaves like the real one on the point the paged reads depend
 * on: it answers at most `max_rows` (1000, supabase/config.toml) rows per request, whatever
 * `limit` asks for, and says nothing about the rows it left out (#209). The client is the real
 * supabase-js client with `fetch` replaced, so a store's queries are the ones it sends in
 * production. It knows the filters `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `like` and `ilike`
 * (Postgres `LIKE`: `_` is any one character, `%` and PostgREST's `*` any run, `\` escapes the next
 * character; `ilike` ignores case), `is.null`, `not.is.null`,
 * and `cs` on an array column (`.contains(column, [values])`, which a null cell never matches),
 * the logic filters `or` and `and` over them (a keyset page's
 * `or=(occurred_at.gt."x",and(occurred_at.eq."x",id.gt.y))`), `order` (asc or desc per column,
 * nulls last ascending and first descending as Postgres puts them, or where `nullsfirst` or
 * `nullslast` says), `offset`, `limit`, `select` by column name (renamed too, `alias:column`) or
 * as a many-to-one embed (`table(columns)`, the row
 * of `table` whose `id` is this row's `<table less its final s>_id`, or null when there is none),
 * and an exact count (`count: "exact"`, with `head` or
 * without); any other query fails as PostgREST would rather than answer wrongly. That includes a
 * `select` term of any other shape: an embed with a hint (`connections!inner(status)`,
 * `workspaces!fk(id)`), an aliased embed (`last_workspace:workspaces(id)`), or a cast is answered with 400,
 * as the fake would otherwise ignore the join or the name it asks for. One query PostgREST
 * answers fails here too: a `cs` with more than one value inside an `or` or `and` list
 * (`or=(tags.cs.{a,b})`) is answered with 400, because the fake splits that list at every top level
 * comma, the value's own included. A `cs` with one value works there, and any `cs` works as a
 * filter of its own. A function call (`.rpc(name, args)`) is answered by the test's handler for
 * `name`, and its rows are then filtered, ordered, paged, and selected like a table's, as PostgREST
 * does with a set returning function; a handler that returns scalars (a `setof text` function) is
 * answered as the JSON array of them. A function's row may hold rows in a cell, as a column whose
 * type is an array of a table's rows does (`returns table (rows public.usage_snapshots[], ...)`).
 * Each answered request is recorded with its filters (and a call's arguments), so a test can check
 * what a read or an update asked for, not only how many rows.
 *
 * An update (`.update(values)` with the same filters) changes the matching rows of the live
 * `tables` the fake returns, and answers them when `.select(columns)` asks for them; a test may
 * also replace a table there between requests, as another writer would. `intercept` sees each
 * request before the fake answers it and may answer it instead, such as with a Postgres error.
 * Only updates write: an insert, upsert, or delete is answered as a read of the matching rows and
 * leaves `tables` unchanged, so a test of one must check its request, not the stored rows.
 */

export const MAX_ROWS = 1000;

export type Cell = string | number | boolean | null | readonly string[] | readonly Row[];
export type Row = Readonly<Record<string, Cell>>;
/** One filter as sent: the column and its PostgREST operator and operand, such as `["snapshot_date", "gte.2026-09-27"]`. */
export type Filter = readonly [column: string, filter: string];
/** A set returning function's rows, or a scalar function's values, for one call's JSON arguments. */
export type FunctionHandler = (args: Readonly<Record<string, unknown>>) => readonly Row[] | readonly Cell[];
/**
 * `table` is the table name, or `rpc/<name>` for a function call, whose arguments are `args`.
 * `target` is the path and query string as sent, what the gateway limits (MAX_REQUEST_TARGET_BYTES).
 */
export type PageRequest = Readonly<{
  target: string;
  table: string;
  args: Readonly<Record<string, unknown>> | null;
  filters: readonly Filter[];
  offset: number;
  limit: number | null;
  returned: number;
}>;
/** A request as it arrives: its HTTP method, table (or `rpc/<name>`), and filters. */
export type IncomingRequest = Readonly<{ method: string; table: string; filters: readonly Filter[] }>;
/** Runs before the fake answers a request; a Response returned here is sent instead of the fake's. */
export type Intercept = (request: IncomingRequest) => Response | undefined;

async function jsonObjectBody(input: RequestInfo | URL, init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = input instanceof Request ? await input.text() : init?.body;
  if (typeof body !== "string" || body === "") return {};
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The fake PostgREST expects a JSON object body");
  }
  return Object.fromEntries(Object.entries(parsed));
}

/** An update's values as row cells, or null when a value is not a scalar the fake stores. */
function updateValues(values: Readonly<Record<string, unknown>>): Row | null {
  const row: Record<string, Cell> = {};
  for (const [column, value] of Object.entries(values)) {
    if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
    row[column] = value;
  }
  return row;
}

/** The values of a PostgREST `in.(...)` list; postgrest-js quotes a value only when it must. */
function inList(rest: string): Set<string> {
  const inner = rest.replace(/^\(/, "").replace(/\)$/, "");
  return new Set([...inner.matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)].map((match) => match[1] ?? match[2] ?? ""));
}

/** One PostgREST filter (`eq.x`, `in.(a,b)`, `not.is.null`, ...) as a test on a cell, or null when the fake does not know it. */
function predicate(filter: string): ((value: string | null) => boolean) | null {
  if (filter === "is.null") return (value) => value === null;
  if (filter === "not.is.null") return (value) => value !== null;
  const dot = filter.indexOf(".");
  const operand = filter.slice(dot + 1);
  switch (filter.slice(0, dot)) {
    case "eq":
      return (value) => value === operand;
    case "neq":
      return (value) => value !== null && value !== operand;
    case "gt":
      return (value) => value !== null && value > operand;
    case "gte":
      return (value) => value !== null && value >= operand;
    case "lt":
      return (value) => value !== null && value < operand;
    case "lte":
      return (value) => value !== null && value <= operand;
    case "in": {
      const values = inList(operand);
      return (value) => value !== null && values.has(value);
    }
    case "like":
    case "ilike": {
      const wildcard: Readonly<Record<string, string>> = { "*": ".*", "%": ".*", _: "." };
      const literal = (char: string) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      let source = "";
      for (let index = 0; index < operand.length; index += 1) {
        const char = operand[index] ?? "";
        if (char === "\\") {
          // Postgres refuses a pattern that ends with its escape character, so the fake does too.
          if (index + 1 === operand.length) return null;
          index += 1;
          source += literal(operand[index] ?? "");
        } else source += wildcard[char] ?? literal(char);
      }
      const pattern = new RegExp(`^${source}$`, filter.startsWith("ilike") ? "i" : "");
      return (value) => value !== null && pattern.test(value);
    }
    default:
      return null;
  }
}

type RowTest = (row: Row) => boolean;

function columnTest(column: string, filter: string): RowTest | null {
  // `cs.{a,b}`: an array column holding every listed value, as `.contains(column, [a, b])` sends it.
  const contained = /^cs\.\{(.*)\}$/.exec(filter);
  if (contained !== null) {
    const list = contained[1] ?? "";
    const wanted = list === "" ? [] : list.split(",");
    return (row) => {
      const cell = row[column];
      return Array.isArray(cell) && wanted.every((value) => cell.includes(value));
    };
  }
  const test = predicate(filter);
  if (test === null) return null;
  return (row) => {
    const cell = row[column];
    return test(cell === undefined || cell === null ? null : String(cell));
  };
}

/** The terms of a logic filter's list, split at its top level commas; a quoted value stays whole. */
function logicTerms(list: string): string[] {
  const terms: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < list.length; index += 1) {
    const char = list[index];
    if (quoted) {
      if (char === "\\") index += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      terms.push(list.slice(start, index));
      start = index + 1;
    }
  }
  terms.push(list.slice(start));
  return terms;
}

/** One term of a logic filter (`id.gt.x`, `occurred_at.eq."x"`, or a nested `and(...)`), or null when the fake does not know it. */
function logicTermTest(term: string): RowTest | null {
  for (const operator of ["and", "or"] as const) {
    if (term.startsWith(`${operator}(`)) return logicTest(operator, term.slice(operator.length));
  }
  const [column = "", operator = "", ...rest] = term.split(".");
  const operand = rest.join(".");
  // A value postgrest-js quotes (a timestamp's `:` and `+`) is compared without its quotes.
  const unquoted = /^".*"$/.test(operand) ? operand.slice(1, -1).replace(/\\(.)/g, "$1") : operand;
  return columnTest(column, `${operator}.${unquoted}`);
}

/** A PostgREST `or` or `and` filter's parenthesized list as one row test, or null when the fake does not know a term. */
function logicTest(operator: "and" | "or", list: string): RowTest | null {
  const tests: RowTest[] = [];
  for (const term of logicTerms(list.replace(/^\(/, "").replace(/\)$/, ""))) {
    const test = logicTermTest(term);
    if (test === null) return null;
    tests.push(test);
  }
  return operator === "and" ? (row) => tests.every((test) => test(row)) : (row) => tests.some((test) => test(row));
}

/**
 * A `select` list as a projection of one row: `*`, column names, renamed columns (`id:connection_id`
 * answers `connection_id` as `id`), and many-to-one embeds (`external_accounts(display_name)` reads
 * the `external_accounts` row whose `id` is the row's `external_account_id`). Null when a term is
 * none of those, such as a hinted or aliased embed, or
 * when an embed names a table the fake does not hold.
 */
function projection(select: string, tables: Readonly<Record<string, readonly Row[]>>): ((row: Row) => Readonly<Record<string, unknown>>) | null {
  if (select === "*") return (row) => row;
  const parts: ((row: Row) => [string, unknown])[] = [];
  for (const column of logicTerms(select)) {
    const named = /^(?:(\w+):)?(\w+)$/.exec(column);
    if (named !== null) {
      const [, alias, source = ""] = named;
      parts.push((row) => [alias ?? source, row[source] ?? null]);
      continue;
    }
    const embed = /^(\w+)\((.*)\)$/.exec(column);
    if (embed === null) return null;
    const [, name = "", inner = ""] = embed;
    const related = tables[name];
    const embedded = projection(inner, tables);
    if (related === undefined || embedded === null) return null;
    const byId = new Map(related.map((candidate) => [candidate.id, candidate]));
    const key = `${name.replace(/s$/, "")}_id`;
    parts.push((row) => {
      const match = byId.get(row[key] ?? null);
      return [name, match === undefined ? null : embedded(match)];
    });
  }
  return (row) => Object.fromEntries(parts.map((part) => part(row)));
}

function isRows(values: readonly Row[] | readonly Cell[]): values is readonly Row[] {
  return values.every((value) => typeof value === "object" && value !== null && !Array.isArray(value));
}

function compareBy(order: string): (a: Row, b: Row) => number {
  const keys = order.split(",").map((part) => {
    const [column = "", direction = "asc", nulls] = part.split(".");
    const sign = direction === "desc" ? -1 : 1;
    return { column, sign, nullsFirst: nulls === undefined ? sign === -1 : nulls === "nullsfirst" };
  });
  return (a, b) => {
    for (const { column, sign, nullsFirst } of keys) {
      const left = a[column] ?? null;
      const right = b[column] ?? null;
      if (left === null || right === null) {
        if (left !== right) return (left === null) === nullsFirst ? -1 : 1;
        continue;
      }
      const leftText = String(left);
      const rightText = String(right);
      if (leftText !== rightText) return leftText < rightText ? -sign : sign;
    }
    return 0;
  };
}

const RESERVED: Readonly<Record<string, true>> = { select: true, order: true, limit: true, offset: true };

/**
 * A Supabase client over in-memory tables and set returning `functions` that, like PostgREST,
 * returns at most MAX_ROWS rows a request.
 */
export function fakeSupabase(
  tables: Readonly<Record<string, readonly Row[]>>,
  functions: Readonly<Record<string, FunctionHandler>> = {},
  intercept: Intercept = () => undefined,
) {
  // An update replaces a table's array here, so the caller's arrays are never written to.
  const live: Record<string, readonly Row[]> = { ...tables };
  const requests: PageRequest[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const target = `${url.pathname}${url.search}`;
    const method = input instanceof Request ? input.method : (init?.method ?? "GET");
    const segments = url.pathname.split("/");
    const name = segments.at(-1) ?? "";
    const isCall = segments.at(-2) === "rpc";
    const table = isCall ? `rpc/${name}` : name;
    const sent = [...url.searchParams].flatMap(([column, filter]): Filter[] => (RESERVED[column] === true ? [] : [[column, filter]]));
    const intercepted = intercept({ method, table, filters: sent });
    if (intercepted !== undefined) return intercepted;
    const args = isCall ? await jsonObjectBody(input, init) : null;
    const source = isCall ? functions[name]?.(args ?? {}) : live[name];
    const filters = sent.map(([column, filter]) =>
      column === "and" || column === "or" ? logicTest(column, filter) : columnTest(column, filter),
    );
    // A query the fake cannot answer fails as PostgREST would, rather than answer wrongly.
    if (source === undefined || filters.some((test) => test === null)) {
      return new Response(JSON.stringify({ message: `The fake PostgREST cannot answer ${url.search} on ${table}` }), { status: 400 });
    }
    if (!isRows(source)) {
      // A scalar function's values have no columns to filter or order by.
      if (sent.length > 0 || url.searchParams.has("order")) {
        return new Response(JSON.stringify({ message: `The fake PostgREST cannot answer ${url.search} on ${table}` }), { status: 400 });
      }
      const values = source.slice(0, MAX_ROWS);
      requests.push({ target, table, args, filters: sent, offset: 0, limit: null, returned: values.length });
      return new Response(JSON.stringify(values), { status: 200, headers: { "content-type": "application/json" } });
    }
    const matches = (row: Row) => filters.every((test) => test?.(row) === true);
    const prefer = new Headers(input instanceof Request ? input.headers : init?.headers).get("Prefer") ?? "";
    const select = url.searchParams.get("select") ?? "*";
    const columns = logicTerms(select);
    const project = projection(select, live);
    if (project === null) {
      return new Response(JSON.stringify({ message: `The fake PostgREST cannot answer ${url.search} on ${table}` }), { status: 400 });
    }
    if (method === "PATCH") {
      const changes = isCall ? null : updateValues(await jsonObjectBody(input, init));
      if (changes === null) {
        return new Response(JSON.stringify({ message: `The fake PostgREST cannot answer ${method} ${url.search} on ${table}` }), { status: 400 });
      }
      const updated: Row[] = [];
      // The table as it is now, after the body was read: an update that ran meanwhile, such as one
      // list of a chunked update beside this one, is kept rather than written over.
      live[name] = (live[name] ?? source).map((row) => {
        if (!matches(row)) return row;
        const next = { ...row, ...changes };
        updated.push(next);
        return next;
      });
      requests.push({ target, table, args, filters: sent, offset: 0, limit: null, returned: updated.length });
      // `.select()` after `.update()` asks for the changed rows (`return=representation`).
      if (!/return=representation/.test(prefer)) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(updated.map(project)), { status: 200, headers: { "content-type": "application/json" } });
    }
    let rows = source.filter(matches);
    // `Prefer: count=exact`: the total of the filtered rows, in the header PostgREST answers it in.
    const counted: Record<string, string> = /count=exact/.test(prefer) ? { "content-range": `*/${rows.length}` } : {};
    if (method === "HEAD") {
      requests.push({ target, table, args, filters: sent, offset: 0, limit: null, returned: 0 });
      return new Response(null, { status: 200, headers: counted });
    }
    const order = url.searchParams.get("order");
    // PostgREST orders a function's rows after selecting the columns, so it can order only by a
    // selected column (42703 otherwise, seen on #317); a table orders by any column.
    const unselected = (order ?? "")
      .split(",")
      .map((part) => part.split(".")[0] ?? "")
      .filter((column) => column !== "" && columns[0] !== "*" && !columns.includes(column));
    if (isCall && unselected.length > 0) {
      return new Response(JSON.stringify({ code: "42703", message: `column ${name}.${unselected[0]} does not exist` }), { status: 400 });
    }
    if (order !== null) rows = rows.toSorted(compareBy(order));
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam === null ? null : Number(limitParam);
    // max_rows: whatever the request asked for, never more than this, and no error.
    const page = rows.slice(offset, offset + Math.min(limit ?? MAX_ROWS, MAX_ROWS));
    const body = page.map(project);
    requests.push({ target, table, args, filters: sent, offset, limit, returned: body.length });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...counted } });
  };
  const db = createClient<Database>("http://postgrest.test", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fakeFetch },
  });
  return { db, requests, tables: live };
}
