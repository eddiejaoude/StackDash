import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  foldByIdChunks,
  ID_FILTER_CHUNK_SIZE,
  ID_FILTER_CONCURRENCY,
  instantMicroseconds,
  MAX_ROWS_PER_REQUEST,
  readAllByIdChunks,
  readAllPages,
  type PagedRows,
} from "./paging";

/** A query of `count` rows behind PostgREST's `.range`, which never returns more than max_rows. */
function table(count: number) {
  const rows = Array.from({ length: count }, (_, index) => index);
  const ranges: [number, number][] = [];
  const readPage = async (from: number, to: number) => {
    ranges.push([from, to]);
    return rows.slice(from, Math.min(to + 1, from + MAX_ROWS_PER_REQUEST));
  };
  return { rows, ranges, readPage };
}

describe("readAllPages", () => {
  it.each([
    { name: "empty", count: 0, ranges: [[0, 999]] },
    { name: "one short page", count: 999, ranges: [[0, 999]] },
    { name: "exactly one full page", count: 1000, ranges: [[0, 999], [1000, 1999]] },
    { name: "one row past a page", count: 1001, ranges: [[0, 999], [1000, 1999]] },
    { name: "several pages", count: 2500, ranges: [[0, 999], [1000, 1999], [2000, 2999]] },
  ])("reads every row once, in order, in pages of max_rows (boundary: $name)", async ({ count, ranges }) => {
    const query = table(count);
    const read = await readAllPages(query.readPage, 10_000);
    expect(read).toEqual({ rows: query.rows, complete: true });
    expect(query.ranges).toEqual(ranges);
  });

  it("stops at maxRows and says the read may be incomplete (boundary: more rows than the bound)", async () => {
    const query = table(3500);
    const read = await readAllPages(query.readPage, 3000);
    expect(read).toEqual({ rows: query.rows.slice(0, 3000), complete: false });
    expect(query.ranges).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });

  it("treats a read of exactly maxRows as possibly incomplete, without a further request (boundary: rows equal to the bound)", async () => {
    const query = table(3000);
    const read = await readAllPages(query.readPage, 3000);
    expect(read.complete).toBe(false);
    expect(read.rows).toHaveLength(3000);
    expect(query.ranges).toHaveLength(3);
  });

  it("asks only for the rows left under a bound that is not a whole number of pages (boundary)", async () => {
    const query = table(5000);
    const read = await readAllPages(query.readPage, 2500);
    expect(read).toEqual({ rows: query.rows.slice(0, 2500), complete: false });
    expect(query.ranges).toEqual([[0, 999], [1000, 1999], [2000, 2499]]);
  });

  it("passes on the error of a page and reads no further (boundary: a failed request)", async () => {
    const ranges: number[] = [];
    const failing = async (from: number) => {
      ranges.push(from);
      if (from > 0) throw new Error("page failed");
      return Array.from({ length: MAX_ROWS_PER_REQUEST }, (_, index) => index);
    };
    await expect(readAllPages(failing, 10_000)).rejects.toThrow("page failed");
    expect(ranges).toEqual([0, 1000]);
  });

  it("pages at the row cap the Data API is configured with (boundary: supabase/config.toml max_rows)", () => {
    const config = readFileSync(new URL("../../../supabase/config.toml", import.meta.url), "utf8");
    expect(Number(/^max_rows = (\d+)$/m.exec(config)?.[1])).toBe(MAX_ROWS_PER_REQUEST);
  });
});

type AccountRow = Readonly<{ account: string; key: number }>;

/**
 * `count` accounts and `rows(index)` rows of each, keyed so the later accounts hold the earlier
 * rows: a merge has to interleave the lists rather than append them. `readChunk` reads one list of
 * accounts as a capped read does, in key order up to `maxRows`, a read of exactly `maxRows` rows
 * being possibly incomplete (readAllPages), and records each list it was asked for.
 */
function accounts(count: number, rows: (index: number) => number = () => 1) {
  const ids = Array.from({ length: count }, (_, index) => `account-${String(index).padStart(4, "0")}`);
  const all: AccountRow[] = ids.flatMap((account, index) =>
    Array.from({ length: rows(index) }, (_, row) => ({ account, key: (count - index) * 1_000 + row })),
  );
  const ordered = all.toSorted((a, b) => a.key - b.key);
  const lists: (readonly string[])[] = [];
  const readChunk = (maxRows: number) => async (list: readonly string[]): Promise<PagedRows<AccountRow>> => {
    lists.push(list);
    const matching = ordered.filter((row) => list.includes(row.account));
    return { rows: matching.slice(0, maxRows), complete: matching.length < maxRows };
  };
  return { ids, ordered, lists, readChunk };
}

const byKey = (a: AccountRow, b: AccountRow) => a.key - b.key;

describe("readAllByIdChunks", () => {
  it.each([
    { name: "no ids", count: 0, lists: [] },
    { name: "one under the list size", count: ID_FILTER_CHUNK_SIZE - 1, lists: [ID_FILTER_CHUNK_SIZE - 1] },
    { name: "exactly the list size", count: ID_FILTER_CHUNK_SIZE, lists: [ID_FILTER_CHUNK_SIZE] },
    { name: "one over the list size", count: ID_FILTER_CHUNK_SIZE + 1, lists: [ID_FILTER_CHUNK_SIZE, 1] },
    {
      name: "one list over a batch",
      count: ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY + 1,
      lists: [...Array.from({ length: ID_FILTER_CONCURRENCY }, () => ID_FILTER_CHUNK_SIZE), 1],
    },
  ])("reads every id once, in lists of at most ID_FILTER_CHUNK_SIZE, and merges their rows in order (boundary: $name)", async ({ count, lists }) => {
    const query = accounts(count);
    const read = await readAllByIdChunks(query.ids, query.readChunk(10_000), byKey, 10_000);
    expect(query.lists.map((list) => list.length)).toEqual(lists);
    expect(query.lists.flat()).toEqual(query.ids);
    // The last account's row comes first although its list was read last.
    expect(read).toEqual({ rows: query.ordered, complete: true });
  });

  it("keeps the first maxRows rows across the lists and says the read may be incomplete (boundary: more rows than the bound)", async () => {
    const query = accounts(ID_FILTER_CHUNK_SIZE + 1, () => 2);
    const read = await readAllByIdChunks(query.ids, query.readChunk(150), byKey, 150);
    expect(read).toEqual({ rows: query.ordered.slice(0, 150), complete: false });
  });

  it("keeps the first maxRows rows when a later batch holds the earliest rows (boundary: more rows than the bound, one list over a batch)", async () => {
    const query = accounts(ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY + 1, () => 2);
    const read = await readAllByIdChunks(query.ids, query.readChunk(150), byKey, 150);
    // The last account, alone in the second batch, holds the first two rows.
    expect(read.rows.slice(0, 2).map((row) => row.account)).toEqual([query.ids.at(-1), query.ids.at(-1)]);
    expect(read).toEqual({ rows: query.ordered.slice(0, 150), complete: false });
  });

  it("reads at most ID_FILTER_CONCURRENCY lists at once (boundary: one list over a batch)", async () => {
    const query = accounts(ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY + 1);
    let inFlight = 0;
    let mostInFlight = 0;
    const tracked = async (list: readonly string[]) => {
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      // A list started beside this one starts before this one resumes.
      await Promise.resolve();
      inFlight -= 1;
      return query.readChunk(10_000)(list);
    };
    const read = await readAllByIdChunks(query.ids, tracked, byKey, 10_000);
    expect(mostInFlight).toBe(ID_FILTER_CONCURRENCY);
    expect(query.lists).toHaveLength(ID_FILTER_CONCURRENCY + 1);
    expect(read).toEqual({ rows: query.ordered, complete: true });
  });

  it("is complete when every list was read whole and their rows fill the bound exactly (boundary: rows equal to the bound)", async () => {
    const query = accounts(ID_FILTER_CHUNK_SIZE + 1);
    const read = await readAllByIdChunks(query.ids, query.readChunk(ID_FILTER_CHUNK_SIZE + 1), byKey, ID_FILTER_CHUNK_SIZE + 1);
    expect(read).toEqual({ rows: query.ordered, complete: true });
  });

  it("is incomplete when one list stopped at the bound, though the rows together do not pass it (boundary: one cut list)", async () => {
    const query = accounts(ID_FILTER_CHUNK_SIZE + 1, (index) => (index === 0 ? 150 : 0));
    const read = await readAllByIdChunks(query.ids, query.readChunk(150), byKey, 150);
    expect(read).toEqual({ rows: query.ordered, complete: false });
  });

  it("passes on the error of one list and starts no further batch (boundary: a failed request)", async () => {
    const query = accounts(ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY + 1);
    const asked: (readonly string[])[] = [];
    const failing = async (list: readonly string[]) => {
      asked.push(list);
      if (asked.length === 1) throw new Error("list failed");
      return query.readChunk(10_000)(list);
    };
    await expect(readAllByIdChunks(query.ids, failing, byKey, 10_000)).rejects.toThrow("list failed");
    expect(asked).toHaveLength(ID_FILTER_CONCURRENCY);
  });
});

describe("foldByIdChunks", () => {
  /** Each id's count is its index plus one, so a sum over lists that drops or repeats an id is off. */
  function counts(count: number) {
    const ids = Array.from({ length: count }, (_, index) => `account-${index}`);
    const lists: (readonly string[])[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    const readChunk = async (list: readonly string[]) => {
      lists.push(list);
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      // A list started beside this one starts before this one resumes.
      await Promise.resolve();
      inFlight -= 1;
      return list.reduce((sum, id) => sum + ids.indexOf(id) + 1, 0);
    };
    return { ids, lists, readChunk, mostInFlight: () => mostInFlight };
  }
  const sum = (total: number, reads: readonly number[]) => reads.reduce((acc, read) => acc + read, total);

  it.each([
    { name: "no ids", count: 0, lists: [], mostInFlight: 0 },
    { name: "one under the list size", count: ID_FILTER_CHUNK_SIZE - 1, lists: [ID_FILTER_CHUNK_SIZE - 1], mostInFlight: 1 },
    { name: "exactly the list size", count: ID_FILTER_CHUNK_SIZE, lists: [ID_FILTER_CHUNK_SIZE], mostInFlight: 1 },
    { name: "one over the list size", count: ID_FILTER_CHUNK_SIZE + 1, lists: [ID_FILTER_CHUNK_SIZE, 1], mostInFlight: 2 },
    {
      name: "one list over a batch",
      count: ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY + 1,
      lists: [...Array.from({ length: ID_FILTER_CONCURRENCY }, () => ID_FILTER_CHUNK_SIZE), 1],
      mostInFlight: ID_FILTER_CONCURRENCY,
    },
  ])("folds one read of every id, in lists of at most ID_FILTER_CHUNK_SIZE, at most ID_FILTER_CONCURRENCY at once (boundary: $name)", async ({ count, lists, mostInFlight }) => {
    const read = counts(count);
    // The sum of 1..count: what one read of every id would count.
    expect(await foldByIdChunks(read.ids, read.readChunk, sum, 0)).toBe((count * (count + 1)) / 2);
    expect(read.lists.map((list) => list.length)).toEqual(lists);
    expect(read.lists.flat()).toEqual(read.ids);
    expect(read.mostInFlight()).toBe(mostInFlight);
  });

  it("folds the batches in list order (boundary: one list over a batch)", async () => {
    const read = counts(ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY + 1);
    const order = await foldByIdChunks<readonly string[], string[]>(read.ids, async (list) => list, (seen, reads) => [...seen, ...reads.flat()], []);
    expect(order).toEqual(read.ids);
  });

  it("passes on the error of one list and starts no further batch (boundary: a failed request)", async () => {
    const read = counts(ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY + 1);
    const failing = async (list: readonly string[]) => {
      if (read.lists.length === 0) {
        read.lists.push(list);
        throw new Error("list failed");
      }
      return read.readChunk(list);
    };
    await expect(foldByIdChunks(read.ids, failing, sum, 0)).rejects.toThrow("list failed");
    expect(read.lists).toHaveLength(ID_FILTER_CONCURRENCY);
  });
});

describe("instantMicroseconds", () => {
  it.each([
    { name: "same instant, another offset", a: "2026-01-01T00:00:00.123456+00:00", b: "2026-01-01T01:00:00.123456+01:00", order: 0 },
    { name: "same instant, Z and trailing zeros", a: "2026-01-01T00:00:00.1Z", b: "2026-01-01T00:00:00.100000+00:00", order: 0 },
    { name: "one microsecond apart in the same millisecond", a: "2026-01-01T00:00:00.123456+00:00", b: "2026-01-01T00:00:00.123457+00:00", order: -1 },
    { name: "no fraction against a fraction", a: "2026-01-01T00:00:00+00:00", b: "2026-01-01T00:00:00.000001+00:00", order: -1 },
    { name: "a shorter fraction that is later", a: "2026-01-01T00:00:00.45+00:00", b: "2026-01-01T00:00:00.5+00:00", order: -1 },
  ])("orders instants as Postgres does, to the microsecond (boundary: $name)", ({ a, b, order }) => {
    expect(Math.sign(instantMicroseconds(a) - instantMicroseconds(b))).toBe(order);
  });
});
