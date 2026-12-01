/**
 * How far back an account's first sync may state past days (`AdapterMetric.forDate`, #706). 62 UTC
 * days cover the previous week and the whole previous month on any day of the year: the previous
 * month's first day is at most 61 days back (`headlineWindows`, src/lib/dashboard/headline.ts).
 * It is also how far back every later sync may restate a finished day: validation applies this
 * bound when no `backfillFrom` is passed (`pastDayIssues`, src/lib/adapters/metrics.ts), so
 * changing it moves every adapter's correction window too.
 */
export const BACKFILL_DAYS = 62;

const DAY_MS = 86_400_000;

/**
 * The first UTC date (`YYYY-MM-DD`) a first sync at `now` may state, and a later sync may restate a
 * finished day for: `BACKFILL_DAYS` days before its own day.
 */
export function backfillFrom(now: Date): string {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(today - BACKFILL_DAYS * DAY_MS).toISOString().slice(0, 10);
}
