import type { StarHistory } from "./schemas";

/**
 * A repository's new stars per UTC day from its star history (`GET /repos/{owner}/{repo}/stargazers/history`,
 * docs/providers/github.md, "Star history"), read on an account's first sync only.
 *
 * GitHub's reference says the history's "week and day boundaries are not guaranteed to align with
 * UTC", and a star day never covers more than one UTC day (#413, `DAY_CLOSE_MAX_DELAY_MS` in
 * ./repositories.ts). So a history is used only when the response itself shows UTC days: every
 * `week` is a Sunday at 00:00 UTC (the documented sample's 1754784000 is 2025-08-10T00:00:00Z), the
 * weeks follow one another without a gap, and each week's days add up to its `total`. Any other
 * history leaves its repository without past days rather than with days that may straddle two.
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
// 1970-01-01 was a Thursday, so every Sunday 00:00 UTC is 3 days past a whole number of weeks.
const SUNDAY_OFFSET_MS = 3 * DAY_MS;
/** Weeks one history page holds at most (`per_page`, max 30): 210 days, more than a first sync reads. */
export const STAR_HISTORY_PAGE_WEEKS = 30;

export type StarHistoryProblem =
  | "week_not_utc"
  | "weeks_not_consecutive"
  | "days_not_total"
  | "not_current"
  | "too_short"
  | "more_stars_than_count";

export type StarDays =
  | Readonly<{ ok: true; starsOn: (date: string) => number }>
  | Readonly<{ ok: false; problem: StarHistoryProblem }>;

/** The UTC date (`YYYY-MM-DD`) of an instant in epoch milliseconds. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The stars created on each UTC day of `history`, when it holds what a first sync on `today` with
 * `backfillFrom` needs: every day from the one before `backfillFrom` (the day the first finished day
 * of new stars counts) through `today`. A day before the repository's oldest week has no stars, but
 * only when the history is shorter than a page, so that week is its first. And `count`, the star
 * count read on `today`, must hold every star created after `backfillFrom`, so no day's count comes
 * out negative: more would mean stars since removed are counted, or a history ahead of the count.
 */
export function starDays(history: StarHistory, range: Readonly<{ backfillFrom: string; today: string }>, count: number): StarDays {
  const stars = new Map<string, number>();
  let newerWeekMs: number | undefined;
  for (const { week, total, days } of history) {
    const weekMs = week * 1000;
    if ((weekMs - SUNDAY_OFFSET_MS) % WEEK_MS !== 0) return { ok: false, problem: "week_not_utc" };
    if (newerWeekMs !== undefined && weekMs !== newerWeekMs - WEEK_MS) return { ok: false, problem: "weeks_not_consecutive" };
    newerWeekMs = weekMs;
    if (days.reduce((sum, day) => sum + day, 0) !== total) return { ok: false, problem: "days_not_total" };
    days.forEach((day, index) => stars.set(utcDate(weekMs + index * DAY_MS), day));
  }

  const todayMs = Date.parse(`${range.today}T00:00:00.000Z`);
  const fromMs = Date.parse(`${range.backfillFrom}T00:00:00.000Z`);
  const newest = history[0];
  const oldest = history.at(-1);
  if (newest === undefined || oldest === undefined || newest.week * 1000 + WEEK_MS <= todayMs) return { ok: false, problem: "not_current" };
  if (history.length === STAR_HISTORY_PAGE_WEEKS && oldest.week * 1000 > fromMs - DAY_MS) return { ok: false, problem: "too_short" };

  const starsOn = (date: string) => stars.get(date) ?? 0;
  let since = 0;
  for (let dayMs = fromMs + DAY_MS; dayMs <= todayMs; dayMs += DAY_MS) since += starsOn(utcDate(dayMs));
  if (since > count) return { ok: false, problem: "more_stars_than_count" };
  return { ok: true, starsOn };
}
