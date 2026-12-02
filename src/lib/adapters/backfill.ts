import { z } from "zod";

/**
 * How far back an account's first sync may state past days (`AdapterMetric.forDate`, #706) and
 * reads events from (#724). 62 UTC days cover the previous week and the whole previous month on any
 * day of the year: the previous month's first day is at most 61 days back (`headlineWindows`,
 * src/lib/dashboard/headline.ts). It is also how far back every later sync may restate a finished
 * day: validation applies this bound when no `backfillFrom` is passed (`pastDayIssues`,
 * src/lib/adapters/metrics.ts), so changing it moves every adapter's correction window too.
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

/** 00:00 UTC on a UTC date (`YYYY-MM-DD`), in Unix milliseconds. */
export function utcDayStartMs(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`);
}

/**
 * The UTC date an account's event read starts from when it has no position to go on from (#724):
 * the sync's `backfillFrom` on the account's first sync, otherwise `BACKFILL_DAYS` before `now`, for
 * a cursor that came back unreadable or an account that never kept one. An adapter that reads every
 * event from there without stopping at a page cap reports the date as `SyncResult.eventsCoveredFrom`,
 * and one that stops keeps it in its cursor until a later sync catches up.
 */
export function eventsBackfillFrom(syncBackfillFrom: string | undefined, now: Date): string {
  return syncBackfillFrom ?? backfillFrom(now);
}

const UtcDateSchema = z.iso.date();

/**
 * What is wrong with a sync's `eventsCoveredFrom` (`SyncResult`), or undefined when nothing is: it is
 * a UTC date (`YYYY-MM-DD`) no later than the UTC day of the sync at `now`, because no read covers a
 * day still to come. The sync runner refuses a batch with a problem here. The contract harness
 * reports one too, checking only the date's form when a test passes no clock.
 */
export function eventsCoveredFromProblem(value: string, now: Date | undefined): string | undefined {
  if (!UtcDateSchema.safeParse(value).success) return "eventsCoveredFrom must be a UTC date (YYYY-MM-DD)";
  if (now !== undefined && value > now.toISOString().slice(0, 10)) return "eventsCoveredFrom must not be after the UTC day of the sync";
  return undefined;
}
