/**
 * How far back an account's first sync may state past days (`AdapterMetric.forDate`, #706). 62 UTC
 * days cover the previous week and the whole previous month on any day of the year: the previous
 * month's first day is at most 61 days back (`headlineWindows`, src/lib/dashboard/headline.ts).
 */
export const BACKFILL_DAYS = 62;

const DAY_MS = 86_400_000;

/** The first UTC date (`YYYY-MM-DD`) a first sync at `now` may state: `BACKFILL_DAYS` days before its own day. */
export function backfillFrom(now: Date): string {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(today - BACKFILL_DAYS * DAY_MS).toISOString().slice(0, 10);
}
