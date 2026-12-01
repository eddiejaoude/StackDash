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
 * Most ids one read puts in its `in.(…)` filter (`readAllByIdChunks`). postgrest-js sends the list
 * percent-encoded, so a uuid and its comma (`%2C`) take 39 bytes and 100 ids about 3,900: under half
 * of MAX_REQUEST_TARGET_BYTES, which leaves the rest for the table, the columns, the other filters,
 * a paging cursor, and a proxy's path prefix.
 */
export const ID_FILTER_CHUNK_SIZE = 100;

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
 * Every row of one read narrowed to `ids`, up to `maxRows`, with the ids split into lists of at most
 * ID_FILTER_CHUNK_SIZE so that no request outgrows MAX_REQUEST_TARGET_BYTES. `readChunk(ids)` is
 * the read of one list in the read's order, up to the same `maxRows` (readAllPages, or a keyset
 * read), and `compare` is that order. The lists are read together; their rows are merged in order
 * and cut at `maxRows`, which leaves the rows one read of every id would hold, since each of those
 * is among the first `maxRows` of its own list. Rows `compare` ranks equal keep their lists' order.
 * The merged read is complete only when every list's read is and their rows fit in `maxRows`. No
 * ids sends no request and reads no rows, as `in.()` matches none.
 */
export async function readAllByIdChunks<Row>(
  ids: readonly string[],
  readChunk: (ids: readonly string[]) => Promise<PagedRows<Row>>,
  compare: (a: Row, b: Row) => number,
  maxRows: number,
): Promise<PagedRows<Row>> {
  const chunks: (readonly string[])[] = [];
  for (let start = 0; start < ids.length; start += ID_FILTER_CHUNK_SIZE) chunks.push(ids.slice(start, start + ID_FILTER_CHUNK_SIZE));
  const reads = await Promise.all(chunks.map((chunk) => readChunk(chunk)));
  // One list is already one read's rows, in order and cut.
  const [only] = reads;
  if (reads.length === 1 && only !== undefined) return only;
  const rows = reads.flatMap((read) => read.rows).sort(compare);
  return { rows: rows.slice(0, maxRows), complete: rows.length <= maxRows && reads.every((read) => read.complete) };
}
