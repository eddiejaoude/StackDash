/**
 * Most rows the Data API returns for one request: `max_rows` in supabase/config.toml, which is also
 * the Supabase hosted default. PostgREST cuts a longer read to this many rows without an error, so a
 * larger `.limit()` is never reached and a cut read looks complete (#209).
 */
export const MAX_ROWS_PER_REQUEST = 1000;

export type PagedRows<Row> = Readonly<{
  rows: Row[];
  /** False when the read stopped at `maxRows` with every page full, so more rows may exist. */
  complete: boolean;
}>;

/**
 * Longest request target (path and query string) the Data API's gateway accepts, in bytes (#723).
 * Measured against the local stack's Kong (supabase/kong 2.8.1, as `supabase start` and the
 * self-hosted Docker setup run it): a target of 8,177 bytes is passed on to PostgREST, one byte more
 * is answered `414 URI Too Long`, so the request line (`GET <target> HTTP/1.1` and its line end)
 * may be 8,192 bytes. Supabase's hosted gateway allows more: it fails a request with 16 KB or more
 * of URL and headers (https://supabase.com/kb/troubleshooting/fixing-520-errors-in-the-database-rest-api-Ur5-B2).
 */
export const MAX_REQUEST_TARGET_BYTES = 8_177;

/**
 * Most ids one request puts in its `in.(…)` filter (`foldByIdChunks`). postgrest-js sends the list
 * percent-encoded, so a uuid and its comma (`%2C`) take 39 bytes and 100 ids about 3,900: under half
 * of MAX_REQUEST_TARGET_BYTES, which leaves the rest for the table, the columns, the other filters,
 * a paging cursor, and a proxy's path prefix.
 */
export const ID_FILTER_CHUNK_SIZE = 100;

/**
 * Most lists of one `foldByIdChunks` call in flight at once, one request each. PostgREST holds 10
 * database connections by default (`db-pool`, https://docs.postgrest.org/en/stable/references/configuration.html#db-pool)
 * and supabase/config.toml does not change it, so 5 leaves half the pool to the requests running
 * beside these. In `readAllByIdChunks`, the one fold that holds rows, each list holds up to the
 * read's `maxRows` until it is merged, so this also bounds the rows held to 6 caps: the running
 * result and one batch.
 */
export const ID_FILTER_CONCURRENCY = 5;

/**
 * Every row of one query, read in pages of at most MAX_ROWS_PER_REQUEST rows, up to `maxRows`.
 * `readPage(from, to)` returns rows `from` to `to`, both included (PostgREST's `.range`), of a query
 * whose order ends with a unique column, so the order is total and pages of an unchanged table
 * neither skip nor repeat a row. Offsets are not a snapshot: a row written or deleted between two
 * requests shifts the later pages. Pages are read one after another, because each is needed only
 * when the one before it came back full. The caller decides what an incomplete read means and logs
 * it.
 */
export async function readAllPages<Row>(
  readPage: (from: number, to: number) => PromiseLike<readonly Row[]>,
  maxRows: number,
): Promise<PagedRows<Row>> {
  const rows: Row[] = [];
  while (rows.length < maxRows) {
    const size = Math.min(MAX_ROWS_PER_REQUEST, maxRows - rows.length);
    const page = await readPage(rows.length, rows.length + size - 1);
    rows.push(...page);
    if (page.length < size) return { rows, complete: true };
  }
  return { rows, complete: false };
}

/**
 * One read narrowed to `ids`, made of reads of lists of at most ID_FILTER_CHUNK_SIZE ids so that no
 * request outgrows MAX_REQUEST_TARGET_BYTES, and folded into one result. `readChunk(ids)` reads one
 * list. The lists are read ID_FILTER_CONCURRENCY at a time, and each batch's reads, in list order,
 * are folded into the result so far by `fold`, starting from `initial`: rows merged in order
 * (readAllByIdChunks), counts summed, or the earliest of each list's first row. A failed list fails
 * the read and starts no further batch. No ids sends no request and returns `initial`, as `in.()`
 * matches none.
 */
export async function foldByIdChunks<Read, Result>(
  ids: readonly string[],
  readChunk: (ids: readonly string[]) => Promise<Read>,
  fold: (result: Result, reads: readonly Read[]) => Result,
  initial: Result,
): Promise<Result> {
  const batchSize = ID_FILTER_CHUNK_SIZE * ID_FILTER_CONCURRENCY;
  let result = initial;
  for (let batch = 0; batch < ids.length; batch += batchSize) {
    const lists: (readonly string[])[] = [];
    const end = Math.min(ids.length, batch + batchSize);
    for (let start = batch; start < end; start += ID_FILTER_CHUNK_SIZE) lists.push(ids.slice(start, Math.min(end, start + ID_FILTER_CHUNK_SIZE)));
    result = fold(result, await Promise.all(lists.map((list) => readChunk(list))));
  }
  return result;
}

/**
 * Every row of one read narrowed to `ids`, up to `maxRows`, read in lists of ids by foldByIdChunks.
 * `readChunk(ids)` is the read of one list in the read's order, up to the same `maxRows`
 * (readAllPages, or a keyset read), and `compare` is that order. Each batch's rows are merged in
 * order into the rows so far and cut at `maxRows`, which leaves the rows one read of every id would
 * hold, since each of those is among the first `maxRows` of its own list and of every merge it
 * passes through. Rows `compare` ranks equal keep their lists' order. The merged read is complete
 * only when every list's read is and their rows fit in `maxRows`.
 */
export async function readAllByIdChunks<Row>(
  ids: readonly string[],
  readChunk: (ids: readonly string[]) => Promise<PagedRows<Row>>,
  compare: (a: Row, b: Row) => number,
  maxRows: number,
): Promise<PagedRows<Row>> {
  // One list is already one read's rows, in order and cut.
  if (ids.length > 0 && ids.length <= ID_FILTER_CHUNK_SIZE) return readChunk(ids);
  return foldByIdChunks<PagedRows<Row>, PagedRows<Row>>(
    ids,
    readChunk,
    (merged, reads) => {
      const rows = merged.rows.concat(...reads.map((read) => read.rows)).sort(compare);
      const fits = rows.length <= maxRows;
      if (!fits) rows.length = maxRows;
      return { rows, complete: merged.complete && fits && reads.every((read) => read.complete) };
    },
    { rows: [], complete: true },
  );
}

/**
 * A uuid or a `YYYY-MM-DD` date against another, in the order Postgres sorts the column: for these
 * fixed formats, the order of their text (a uuid's lower-case hex is its bytes in order). For a
 * `compare` that must match a query's `order`.
 */
export function ascending(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * A timestamp as the Data API writes it (`2026-01-01T00:00:00.123456+00:00`), in microseconds since
 * the epoch, so a `compare` orders instants as Postgres does. Date.parse keeps milliseconds only, so
 * two rows a few microseconds apart would tie and could swap across the lists of a merge; and the
 * text does not sort, because the fraction's length and the offset's spelling vary. A present day
 * is about 1.8e15 microseconds, well inside Number.MAX_SAFE_INTEGER.
 */
export function instantMicroseconds(instant: string): number {
  const fraction = /\.(\d+)/.exec(instant)?.[1] ?? "";
  return Date.parse(instant) * 1000 + Number(fraction.slice(3, 6).padEnd(3, "0"));
}
