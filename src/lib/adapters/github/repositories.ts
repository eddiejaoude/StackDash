import { z } from "zod";
import { AdapterTimeoutError, InvalidResponseError, PermissionMissingError } from "../errors";
import type { ActivityEvent, EventType } from "../events";
import type { AdapterMetric } from "../metrics";
import type { OAuthContext, Secret } from "../types";
import {
  activityEventTypes,
  activityPermissionError,
  activityReads,
  collectActivity,
  httpsUrl,
  type ActivityList,
  type ActivityRepository,
} from "./activity";
import { getJson, getRepositoryJson, grantsRead, repositoryEndpoint } from "./api";
import {
  ForksSchema,
  InstallationRepositoriesSchema,
  StarHistorySchema,
  type Fork,
  type Installation,
  type Repository,
  type StarHistory,
} from "./schemas";
import { STAR_HISTORY_PAGE_WEEKS, starDays, utcDate } from "./star-history";

/**
 * Stars, forks, and activity of the installation's repositories, per docs/providers/github.md
 * ("Which repositories", "Star count", "Star history", "Forks", "Timeline events").
 *
 * Bounded: one page of 100 repositories per sync, which carries each repository's star count, one
 * page of forks per repository within FORKS_BUDGET_MS (on an account's first sync, one page of star
 * history per repository within STAR_HISTORY_BUDGET_MS instead), and one page each of pull requests
 * and issues and up to three of the events feed (./activity.ts) within ACTIVITY_BUDGET_MS
 * (`readWithinBudget`). State between polls (daily star baseline, highest milestone fired, newest
 * fork seen and when the forks were last read, when each activity list was last read, when activity
 * was last attempted) lives in the cursor, so a re-poll with the same cursor and responses yields
 * the same dedupe keys.
 */

export const MAX_REPOSITORIES = 100;
const FORKS_PAGE_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
// Activity on the first sync, after a long gap, or for a list whose permission was just granted, is
// read back a week at most: the backfill window docs/adapters.md asks for. Later syncs read back to
// that list's previous read less one poll interval, so an item GitHub listed late is still caught;
// the dedupe key absorbs the overlap.
const ACTIVITY_BACKFILL_MS = 7 * DAY_MS;
// No repository's fork read starts after FORKS_BUDGET_MS of the fork reads has passed, and no
// repository's activity reads after ACTIVITY_BUDGET_MS of those. A job may start up to 50 seconds
// into a tick (`TICK_BUDGET_MS`) and keeps its claim for 120 seconds (`TICK_LEASE_SECONDS`,
// src/lib/jobs/runner.ts), so a sync has about 70 seconds. The two budgets take 40 of them; the other
// 30 cover the repository in progress when each budget runs out (a busy repository's first page of
// forks took up to 5.8 s and its activity about 6 to 8 s, measured on #62), the installation, token,
// and repository list reads before them, and the billing reads after. Star counts come with the
// repository list, so they need no budget. The repositories left over are read first on the next
// sync, from their own last read, so a busy installation catches up over several syncs.
const FORKS_BUDGET_MS = 20_000;
const ACTIVITY_BUDGET_MS = 20_000;
// An account's first sync reads each repository's star history in place of its forks, within the
// fork budget's 20 seconds, so the sync keeps two budgets and its 70 seconds. It loses nothing: a
// repository's first fork read only sets its fork baseline and reports no fork (`forkEvents`), and a
// repository whose forks are not read takes the sync's time as that baseline instead. A history
// read's time is not measured (docs/providers/github.md, Unverified); the budget bounds when the last
// one starts, and the repositories it does not reach get no past days, logged.
const STAR_HISTORY_BUDGET_MS = 20_000;
const STAR_HISTORY_SUFFIX = "/stargazers/history";
// Star events from the history reach back 7 UTC days before today, the window the first sync reads
// GitHub's other lists over (ACTIVITY_BACKFILL_MS). Counts and new stars per day reach back 62.
const STAR_EVENT_BACKFILL_DAYS = 7;
/** How often GitHub is polled: the adapter's `pollIntervalSeconds`. */
export const POLL_INTERVAL_SECONDS = 3600;
// A repository's baseline is its count at the first sync of a day, and the first sync of the next
// day closes it, so a late close (a connection waiting in needs_attention, a job runner down across
// midnight) folds the next day's stars into the closed one: up to ~48 hours read as one day. That
// could earn Trending, Weekend stargazers, or Steady glow for a day with no new star. So a closed
// day produces its `github.stars.daily` event and adds to `github.stars.gained.daily` only when the
// closing sync ran within two poll intervals of the day's end (one missed or slow poll), and neither
// ever covers more than 26 hours. A later close leaves the day without either (the stars still show
// in the star counts), so it undercounts a day and never overclaims one.
// Decided by Eddie on #413.
const DAY_CLOSE_MAX_DELAY_MS = 2 * POLL_INTERVAL_SECONDS * 1000;

export const eventTypeIds = {
  starsDaily: "github.stars.daily",
  starsMilestone: "github.stars.milestone",
  starsNew: "github.stars.new",
  forksNew: "github.forks.new",
} as const;

/** Star metric keys and labels. Exported for the local simulator (#131), so its keys cannot drift. */
export const starMetricNames = {
  repo: (repo: Pick<Repository, "id" | "full_name">) => ({
    metricKey: `github.stars.repo_${repo.id}`,
    label: `Stars on ${repo.full_name}`.slice(0, 120),
  }),
  total: { metricKey: "github.stars.total", label: "Stars across connected repositories" },
  // A daily total (`ProviderAdapter.dailyTotals`): its timeframe carries the UTC day it counts, so
  // the label holds on any day the dashboard shows.
  gainedDaily: { metricKey: "github.stars.gained.daily", label: "New stars over one UTC day" },
} as const;

export const eventTypes: readonly EventType[] = [
  {
    id: eventTypeIds.starsDaily,
    label: "New stars",
    description: "New stars on a repository over one UTC day.",
    shownByDefault: true,
    emoji: "⭐",
  },
  {
    id: eventTypeIds.starsMilestone,
    label: "Star milestone",
    description: "A repository reached 100, 500, 1,000, or another multiple of 1,000 stars.",
    shownByDefault: true,
    emoji: "🌟",
  },
  {
    // Webhook only (#62): GitHub sends `star` with the time and the stargazer, and the stargazer
    // list that could backfill it is restricted and personal (docs/providers/github.md).
    id: eventTypeIds.starsNew,
    label: "Repository starred",
    description: "Someone starred a repository, sent by GitHub as it happens. Who starred it is not collected.",
    shownByDefault: true,
    emoji: "⭐",
  },
  {
    id: eventTypeIds.forksNew,
    label: "New fork",
    description: "Someone forked a repository. Who forked it is not collected.",
    shownByDefault: true,
    emoji: "🍴",
  },
  ...activityEventTypes,
];

// When each activity list of a repository was last read, absent for a list never read (its
// permission not granted yet, or the read refused).
const ActivityReadTimesSchema = z.object({
  pullRequests: z.iso.datetime({ offset: true }).optional(),
  issues: z.iso.datetime({ offset: true }).optional(),
  releases: z.iso.datetime({ offset: true }).optional(),
});
type ActivityReadTimes = z.infer<typeof ActivityReadTimesSchema>;

const RepoStateSchema = z.object({
  // UTC day of the baseline and the star count at the first poll of that day.
  day: z.iso.date(),
  dayCount: z.int().nonnegative(),
  // Highest milestone already fired (0 when none), so a dip and recovery never fires it again.
  milestone: z.int().nonnegative(),
  // Creation time of the newest fork seen (null when there were none), and the fork ids created at
  // exactly that time. A repository's first sync sets it: from its first page of forks when the fork
  // budget reaches them, otherwise to that sync's time, so its first fork read reports every fork
  // made after StackDash first listed it, and none from before.
  forksSeenAt: z.iso.datetime({ offset: true }).nullable(),
  forkIdsAtSeenAt: z.array(z.int().positive()),
  // When the forks were last read, so the fork budget reads the repository read longest ago first.
  // Absent before #504 and until the first fork read.
  forksReadAt: z.iso.datetime({ offset: true }).optional(),
  // Absent before #62 and for a repository whose activity was never read.
  activity: ActivityReadTimesSchema.optional(),
  // When this repository's activity reads last ran, whether or not every list was read, so a list
  // that is never read (a permission not accepted, a list refused) cannot pin the repository to the
  // front or the back of the budget's order. Absent until its first attempt.
  activityAttemptedAt: z.iso.datetime({ offset: true }).optional(),
});
type RepoState = z.infer<typeof RepoStateSchema>;

export const CursorSchema = z.object({
  v: z.literal(1),
  repos: z.record(z.string(), RepoStateSchema),
});
export type Cursor = z.infer<typeof CursorSchema>;

/** 100, 500, 1000, then every further 1000. Returns milestones in (after, upTo], ascending. */
export function starMilestones(after: number, upTo: number): number[] {
  const milestones: number[] = [];
  for (const fixed of [100, 500]) if (fixed > after && fixed <= upTo) milestones.push(fixed);
  for (let thousand = Math.max(1000, (Math.floor(after / 1000) + 1) * 1000); thousand <= upTo; thousand += 1000) {
    milestones.push(thousand);
  }
  return milestones;
}

function highestMilestone(count: number): number {
  return starMilestones(0, count).at(-1) ?? 0;
}

export type RepositoriesResult = {
  metrics: AdapterMetric[];
  events: ActivityEvent[];
  cursor: Cursor;
  // An activity list the installation has not been granted, or that GitHub refused.
  partialErrors: PermissionMissingError[];
};

/**
 * One star, from a `star` delivery (./webhooks.ts). Dated and deduplicated by `starred_at`, so a
 * redelivery stores it once; the stargazer is never read.
 */
export function newStarEvent(repo: ActivityRepository, starredAt: Date, externalAccountId: string): ActivityEvent {
  return {
    typeId: eventTypeIds.starsNew,
    occurredAt: starredAt,
    severity: "info",
    title: `New star on ${repo.full_name}`,
    externalAccountId,
    dedupeKey: `${eventTypeIds.starsNew}:${repo.id}:${starredAt.toISOString()}`,
    ...httpsUrl(repo.html_url),
  };
}

/** Where a list's activity read starts: see ACTIVITY_BACKFILL_MS. */
export function activitySince(previousReadAt: string | undefined, now: Date): Date {
  const backfill = now.getTime() - ACTIVITY_BACKFILL_MS;
  if (previousReadAt === undefined) return new Date(backfill);
  const overlapped = Date.parse(previousReadAt) - POLL_INTERVAL_SECONDS * 1000;
  // A read time from the future means the clock moved back: read the last poll interval again.
  return new Date(Math.max(backfill, Math.min(overlapped, now.getTime() - POLL_INTERVAL_SECONDS * 1000)));
}

type RepoContext = Readonly<{
  repo: Repository;
  previous: RepoState | undefined;
  externalAccountId: string;
  now: Date;
}>;

/**
 * A repository's new stars over one UTC day, dated to the day's end and keyed by the day, from a
 * day close or from the star history of an account's first sync: the same day is one event.
 */
function starsDailyEvent(repo: Repository, day: string, stars: number, externalAccountId: string): ActivityEvent {
  return {
    typeId: eventTypeIds.starsDaily,
    occurredAt: new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS),
    severity: "info",
    title: `${repo.full_name} gained ${stars} ${stars === 1 ? "star" : "stars"} on ${day}`,
    externalAccountId,
    dedupeKey: `${eventTypeIds.starsDaily}:${repo.id}:${day}`,
    url: repo.html_url,
  };
}

/**
 * New stars over the UTC day starting at `dayStartMs` (`dailyTotals`): a period of that whole day,
 * stored on the day after it, so a `daily_total_threshold` rule dates it to its own day. A first
 * sync states earlier days with `forDate`, the day after each.
 */
function starsGainedMetric(
  dayStartMs: number,
  value: number,
  read: Readonly<{ now: Date; externalAccountId: string; endpoint: string; forDate?: string }>,
): AdapterMetric {
  return {
    kind: "usage",
    ...starMetricNames.gainedDaily,
    value,
    unit: "stars",
    timeframe: { type: "period", start: new Date(dayStartMs), end: new Date(dayStartMs + DAY_MS) },
    ...(read.forDate === undefined ? {} : { forDate: read.forDate }),
    externalAccountId: read.externalAccountId,
    retrievedAt: read.now,
    provenance: { source: "provider_api", endpoint: read.endpoint },
  };
}

function starEvents({ repo, previous, externalAccountId, now }: RepoContext, count: number): {
  events: ActivityEvent[];
  state: Pick<RepoState, "day" | "dayCount" | "milestone">;
  // The repository's new stars over yesterday (UTC): its net change from the baseline taken
  // yesterday to this sync, or 0 when not positive. Set only when this sync closed a baseline taken
  // yesterday within `DAY_CLOSE_MAX_DELAY_MS` of midnight. Undefined on a first sync (no baseline),
  // for a later close, and for an older baseline (missed syncs), whose net spans more than one day.
  yesterdayGain: number | undefined;
} {
  const today = now.toISOString().slice(0, 10);
  // First sync: no baseline yet, so this only sets it. Past days, the first sync's star events
  // included, come from the star history (`pastStars`).
  if (previous === undefined) {
    return { events: [], state: { day: today, dayCount: count, milestone: highestMilestone(count) }, yesterdayGain: undefined };
  }
  const events: ActivityEvent[] = [];
  let state = { day: previous.day, dayCount: previous.dayCount, milestone: previous.milestone };
  let yesterdayGain: number | undefined;

  if (previous.day < today) {
    // The baseline day closed: its net change runs from its first poll to the first poll today.
    // Unstars reduce it, so only a positive net change is an event. Only a close soon after the day
    // ended covers about one UTC day (`DAY_CLOSE_MAX_DELAY_MS`); a later one, or an older baseline,
    // gives no event and adds to no day's total. A loss adds 0 rather than cancelling another
    // repository's gain.
    const net = count - previous.dayCount;
    const dayEnd = new Date(Date.parse(`${previous.day}T00:00:00Z`) + DAY_MS);
    if (now.getTime() - dayEnd.getTime() <= DAY_CLOSE_MAX_DELAY_MS) {
      if (net > 0) events.push(starsDailyEvent(repo, previous.day, net, externalAccountId));
      yesterdayGain = Math.max(net, 0);
    }
    state = { ...state, day: today, dayCount: count };
  } else if (previous.day > today) {
    // A baseline from the future means the clock moved back; start the day again.
    state = { ...state, day: today, dayCount: count };
  }

  for (const milestone of starMilestones(previous.milestone, count)) {
    events.push({
      typeId: eventTypeIds.starsMilestone,
      occurredAt: now,
      severity: "success",
      title: `${repo.full_name} reached ${milestone.toLocaleString("en-GB")} stars`,
      externalAccountId,
      dedupeKey: `${eventTypeIds.starsMilestone}:${repo.id}:${milestone}`,
      url: repo.html_url,
    });
    state = { ...state, milestone };
  }
  return { events, state, yesterdayGain };
}

function forkEvents({ repo, previous, externalAccountId }: RepoContext, forks: readonly Fork[]): {
  events: ActivityEvent[];
  state: Pick<RepoState, "forksSeenAt" | "forkIdsAtSeenAt">;
} {
  let newestAt: number | undefined;
  for (const fork of forks) {
    const createdAt = Date.parse(fork.created_at);
    if (newestAt === undefined || createdAt > newestAt) newestAt = createdAt;
  }
  const state =
    newestAt === undefined
      ? { forksSeenAt: previous?.forksSeenAt ?? null, forkIdsAtSeenAt: previous?.forkIdsAtSeenAt ?? [] }
      : {
          forksSeenAt: new Date(newestAt).toISOString(),
          forkIdsAtSeenAt: forks.filter((fork) => Date.parse(fork.created_at) === newestAt).map((fork) => fork.id),
        };
  // First sync sets the baseline without reporting old forks.
  if (previous === undefined) return { events: [], state };

  const seenAt = previous.forksSeenAt === null ? Number.NEGATIVE_INFINITY : Date.parse(previous.forksSeenAt);
  const seenIds = new Set(previous.forkIdsAtSeenAt);
  if (newestAt !== undefined && newestAt < seenAt) {
    // Newest fork older than the baseline (forks deleted, or none made since a baseline taken at the
    // repository's first sync): keep the baseline.
    return { events: [], state: { forksSeenAt: previous.forksSeenAt, forkIdsAtSeenAt: previous.forkIdsAtSeenAt } };
  }
  const events = forks
    .filter((fork) => {
      const createdAt = Date.parse(fork.created_at);
      return createdAt > seenAt || (createdAt === seenAt && !seenIds.has(fork.id));
    })
    .map(
      (fork): ActivityEvent => ({
        typeId: eventTypeIds.forksNew,
        occurredAt: new Date(fork.created_at),
        severity: "info",
        title: `New fork of ${repo.full_name}`,
        externalAccountId,
        // Fork id only: the fork's name carries its owner's login, which is personal data.
        dedupeKey: `${eventTypeIds.forksNew}:${repo.id}:${fork.id}`,
        url: `${repo.html_url}/forks`,
      }),
    );
  return { events, state };
}

/**
 * Runs `read` on each item, in the order given, until `budgetMs` has passed on the sync's clock. No
 * read starts once the budget is spent, so the reads take at most `budgetMs` plus the item in
 * progress. An item not reached keeps its state from the previous sync. The items not reached are
 * logged as `event`, with how many were deferred and how many read.
 */
async function readWithinBudget<T>(
  ctx: OAuthContext,
  budget: Readonly<{
    event: string;
    budgetMs: number;
    items: readonly T[];
    read: (item: T) => Promise<void>;
  }>,
): Promise<void> {
  const startedAt = ctx.now().getTime();
  let deferred = 0;
  for (const item of budget.items) {
    if (ctx.now().getTime() - startedAt >= budget.budgetMs) deferred += 1;
    else await budget.read(item);
  }
  if (deferred > 0) ctx.logger.warn(budget.event, { deferred, read: budget.items.length - deferred });
}

/**
 * `items`, the one read longest ago first and never read before them, so a budget's next sync reads
 * what this one did not reach first, from where it left off.
 */
function longestAgoFirst<T>(items: readonly T[], lastReadAt: (item: T) => string | undefined): T[] {
  const order = (item: T) => {
    const at = lastReadAt(item);
    return at === undefined ? 0 : Date.parse(at);
  };
  return items.toSorted((a, b) => order(a) - order(b));
}

/**
 * One page of a repository's star history: 30 weeks, newest first, more than the 63 days a first
 * sync states. Undefined when it gives nothing to use, logged by path template, and the repository
 * then gets no past days:
 * - `github.sync.star_history_unavailable`: the repository went away (`404`, `410`), the read was
 *   refused (`403`) or answered the reference's `422` ("Validation failed, or the endpoint has been
 *   spammed"), or it timed out. A history read's time is not measured, and a history that is always
 *   slow would otherwise fail every retry of the account's first sync.
 * - `github.sync.star_history_unusable` with `unexpected_shape`: a `2xx` whose body is not JSON or
 *   not the documented shape (`StarHistorySchema`), which every retry would read again.
 * A `5xx` or a rate limit fails the sync, as the other reads do: a retry can heal it, and the
 * history is read on the first sync only, so a retried first sync is its one chance.
 */
async function readStarHistory(ctx: OAuthContext, repo: Repository, installationToken: Secret): Promise<StarHistory | undefined> {
  const endpoint = repositoryEndpoint(STAR_HISTORY_SUFFIX);
  try {
    return await getRepositoryJson(ctx, repo, STAR_HISTORY_SUFFIX, installationToken, StarHistorySchema, {
      per_page: String(STAR_HISTORY_PAGE_WEEKS),
    });
  } catch (error) {
    if (error instanceof AdapterTimeoutError) {
      ctx.logger.warn("github.sync.star_history_unavailable", { timeoutMs: ctx.timeoutMs, endpoint });
      return undefined;
    }
    const status = error instanceof PermissionMissingError || error instanceof InvalidResponseError ? error.status : undefined;
    if (status === 403 || status === 404 || status === 410 || status === 422) {
      ctx.logger.warn("github.sync.star_history_unavailable", { status, endpoint });
      return undefined;
    }
    if (error instanceof InvalidResponseError && status !== undefined && status >= 200 && status < 300) {
      ctx.logger.warn("github.sync.star_history_unusable", { problem: "unexpected_shape", endpoint });
      return undefined;
    }
    throw error;
  }
}

/**
 * What an account's first sync states from the star histories it read (docs/providers/github.md,
 * "Past days on the first sync"), for the UTC days before `now`'s, the day its live star readings
 * are stored on:
 * - each repository read: its count at the end of each day from `backfillFrom` to yesterday, a
 *   point at the day's last millisecond. That is its count now less the stars created after the
 *   day, so a star since removed is missing from the days it counted on, and a star created between
 *   the list read and the history read on the same UTC day is taken off every day: a day's count
 *   can be lower than it was, and higher only by the stars in the count that a lagging history has
 *   not caught up with (docs/providers/github.md, Unverified);
 * - each repository read: a `github.stars.daily` event for each of the last 7 days with new stars,
 *   with a day close's dedupe key and date, so a day is stored once;
 * - only when every repository was read, since a sum of some would understate the rest: the total
 *   count of each day, and the new stars of each day from the one before `backfillFrom` to
 *   yesterday, each stored on the day after it as a day close stores it. Yesterday's is stored
 *   today, as the live reading a day close would have made.
 */
function pastStars(
  entries: readonly Readonly<{ repo: Repository }>[],
  histories: ReadonlyMap<number, (date: string) => number>,
  backfillFrom: string,
  read: Readonly<{ now: Date; externalAccountId: string }>,
): { metrics: AdapterMetric[]; events: ActivityEvent[] } {
  const { now, externalAccountId } = read;
  const endpoint = repositoryEndpoint(STAR_HISTORY_SUFFIX);
  const todayMs = Date.parse(`${utcDate(now.getTime())}T00:00:00.000Z`);
  const fromMs = Date.parse(`${backfillFrom}T00:00:00.000Z`);
  const pastPoint = (dayMs: number) => ({
    timeframe: { type: "point" as const, at: new Date(dayMs + DAY_MS - 1) },
    forDate: utcDate(dayMs),
    externalAccountId,
    retrievedAt: now,
    provenance: { source: "provider_api" as const, endpoint },
  });
  const metrics: AdapterMetric[] = [];
  const events: ActivityEvent[] = [];
  // Keyed by the start of the UTC day.
  const totals = new Map<number, number>();
  const gained = new Map<number, number>();
  for (const { repo } of entries) {
    const starsOn = histories.get(repo.id);
    if (starsOn === undefined) continue;
    // Walking back from today, `count` is the repository's count at the end of `dayMs`'s day.
    let count = repo.stargazers_count;
    for (let dayMs = todayMs - DAY_MS; dayMs >= fromMs - DAY_MS; dayMs -= DAY_MS) {
      const day = utcDate(dayMs);
      const stars = starsOn(day);
      count -= starsOn(utcDate(dayMs + DAY_MS));
      gained.set(dayMs, (gained.get(dayMs) ?? 0) + stars);
      if (stars > 0 && dayMs >= todayMs - STAR_EVENT_BACKFILL_DAYS * DAY_MS) events.push(starsDailyEvent(repo, day, stars, externalAccountId));
      if (dayMs < fromMs) continue;
      totals.set(dayMs, (totals.get(dayMs) ?? 0) + count);
      metrics.push({ kind: "usage", ...starMetricNames.repo(repo), value: count, unit: "stars", ...pastPoint(dayMs) });
    }
  }
  if (histories.size < entries.length) return { metrics, events };
  for (const [dayMs, value] of totals) metrics.push({ kind: "usage", ...starMetricNames.total, value, unit: "stars", ...pastPoint(dayMs) });
  for (const [dayMs, value] of gained) {
    const storedOn = dayMs + DAY_MS;
    metrics.push(starsGainedMetric(dayMs, value, { now, externalAccountId, endpoint, ...(storedOn === todayMs ? {} : { forDate: utcDate(storedOn) }) }));
  }
  return { metrics, events };
}

export async function collectRepositories(
  ctx: OAuthContext,
  installationToken: Secret,
  installation: Installation,
  externalAccountId: string,
  previous: Cursor | undefined,
  // Set on an account's first sync only (`SyncInput.backfillFrom`): read star history for past days.
  backfillFrom: string | undefined,
): Promise<RepositoriesResult> {
  const page = await getJson(ctx, "/installation/repositories", installationToken, InstallationRepositoriesSchema, {
    per_page: String(MAX_REPOSITORIES),
    page: "1",
  });
  if (page.total_count > MAX_REPOSITORIES) {
    ctx.logger.warn("github.sync.repositories_truncated", {
      totalCount: page.total_count,
      readCount: page.repositories.length,
    });
  }

  const now = ctx.now();
  const metrics: AdapterMetric[] = [];
  const events: ActivityEvent[] = [];
  let totalStars = 0;
  // Yesterday's new stars across the repositories whose baseline from yesterday this sync closed
  // soon after midnight; undefined when none did (nothing to report, so no reading is written).
  let starsGainedYesterday: number | undefined;
  const reads = Object.values(activityReads);
  const granted = new Set(reads.map((read) => read.permission).filter((permission) => grantsRead(installation, permission)));
  // One partial error per permission, however many repositories it was missing on.
  const partialErrors = new Map<string, PermissionMissingError>();
  for (const read of reads) {
    if (!granted.has(read.permission)) partialErrors.set(read.permission, activityPermissionError(read));
  }
  const repositories = page.repositories.slice(0, MAX_REPOSITORIES);

  // Stars of every repository on every sync, from the count the list carries. Its fork and activity
  // state stays as the previous sync left it until a read within the budgets below moves it on. A
  // repository new to the installation takes this sync's time as its fork baseline. A fork read on
  // this sync replaces it with the page's newest fork (null when there is none); a later one only
  // once a fork has been made since.
  const entries: { repo: Repository; previous: RepoState | undefined; state: RepoState }[] = [];
  for (const repo of repositories) {
    const previousRepo = previous?.repos[String(repo.id)];
    const count = repo.stargazers_count;
    const stars = starEvents({ repo, previous: previousRepo, externalAccountId, now }, count);
    events.push(...stars.events);
    const kept = previousRepo ?? { forksSeenAt: now.toISOString(), forkIdsAtSeenAt: [] };
    entries.push({ repo, previous: previousRepo, state: { ...kept, ...stars.state } });
    totalStars += count;
    if (stars.yesterdayGain !== undefined) starsGainedYesterday = (starsGainedYesterday ?? 0) + stars.yesterdayGain;

    metrics.push({
      kind: "usage",
      ...starMetricNames.repo(repo),
      value: count,
      unit: "stars",
      timeframe: { type: "point", at: now },
      externalAccountId,
      retrievedAt: now,
      provenance: { source: "provider_api", endpoint: "/installation/repositories" },
    });
  }

  // An account's first sync reads star history in place of forks (STAR_HISTORY_BUDGET_MS): each
  // repository's stars per UTC day, for its past days. Any other sync reads forks, the repositories
  // read longest ago first, until the budget is spent. A repository not reached keeps its fork
  // baseline, so the sync that reads it reports each new fork once.
  const histories = new Map<number, (date: string) => number>();
  if (backfillFrom === undefined) {
    await readWithinBudget(ctx, {
      event: "github.sync.forks_deferred",
      budgetMs: FORKS_BUDGET_MS,
      items: longestAgoFirst(entries, (entry) => entry.previous?.forksReadAt),
      read: async (entry) => {
        const forks = await getRepositoryJson(ctx, entry.repo, "/forks", installationToken, ForksSchema, {
          sort: "newest",
          per_page: String(FORKS_PAGE_SIZE),
        });
        const forked = forkEvents({ repo: entry.repo, previous: entry.previous, externalAccountId, now }, forks);
        events.push(...forked.events);
        entry.state = { ...entry.state, ...forked.state, forksReadAt: now.toISOString() };
      },
    });
  } else {
    const range = { backfillFrom, today: utcDate(now.getTime()) };
    // A repository StackDash already follows (a cursor from an earlier sync) keeps its own star days.
    const unfollowed = entries.filter((entry) => entry.previous === undefined);
    // A repository with no stars needs no read: a history with any star created since `backfillFrom`
    // would fail the count check (`starDays`), so each of its past days is 0.
    for (const entry of unfollowed) if (entry.repo.stargazers_count === 0) histories.set(entry.repo.id, () => 0);
    await readWithinBudget(ctx, {
      event: "github.sync.star_history_deferred",
      budgetMs: STAR_HISTORY_BUDGET_MS,
      // The most starred first: their days move the total most.
      items: unfollowed.filter((entry) => entry.repo.stargazers_count > 0).toSorted((a, b) => b.repo.stargazers_count - a.repo.stargazers_count),
      read: async (entry) => {
        const history = await readStarHistory(ctx, entry.repo, installationToken);
        if (history === undefined) return;
        // Against the UTC day the history arrived on: one read after 00:00 UTC may hold the new day.
        const days = starDays(history, { ...range, readDay: utcDate(ctx.now().getTime()) }, entry.repo.stargazers_count);
        if (days.ok) histories.set(entry.repo.id, days.starsOn);
        else ctx.logger.warn("github.sync.star_history_unusable", { problem: days.problem, endpoint: repositoryEndpoint(STAR_HISTORY_SUFFIX) });
      },
    });
  }

  // Activity, the repositories attempted longest ago first, until the budget is spent. A repository
  // not reached keeps its read times.
  await readWithinBudget(ctx, {
    event: "github.sync.activity_deferred",
    budgetMs: ACTIVITY_BUDGET_MS,
    items: longestAgoFirst(entries, (entry) => entry.previous?.activityAttemptedAt),
    read: async (entry) => {
      const times: ActivityReadTimes = entry.previous?.activity ?? {};
      const since: Record<ActivityList, Date> = {
        pullRequests: activitySince(times.pullRequests, now),
        issues: activitySince(times.issues, now),
        releases: activitySince(times.releases, now),
      };
      // The feed counts as cut short only if it did not reach back to its own previous read.
      const feedReadBefore = times.releases === undefined ? since.releases : new Date(times.releases);
      const activity = await collectActivity(ctx, installationToken, entry.repo, since, feedReadBefore, granted, externalAccountId);
      events.push(...activity.events);
      for (const [permission, error] of activity.refused) if (!partialErrors.has(permission)) partialErrors.set(permission, error);
      const readAt: ActivityReadTimes = { ...times };
      for (const list of activity.read) readAt[list] = now.toISOString();
      entry.state = { ...entry.state, activity: readAt, activityAttemptedAt: now.toISOString() };
    },
  });

  metrics.push({
    kind: "usage",
    ...starMetricNames.total,
    value: totalStars,
    unit: "stars",
    timeframe: { type: "point", at: now },
    externalAccountId,
    retrievedAt: now,
    provenance: { source: "provider_api", endpoint: "/installation/repositories" },
  });

  if (starsGainedYesterday !== undefined) {
    // Shaped like PostHog's daily signups: a period of one whole UTC day, stored in today's row,
    // so a `daily_total_threshold` rule dates it to yesterday. A repository added to the
    // installation starts from a baseline, so its existing stars never count as new.
    const dayStart = Date.parse(`${utcDate(now.getTime())}T00:00:00.000Z`) - DAY_MS;
    metrics.push(starsGainedMetric(dayStart, starsGainedYesterday, { now, externalAccountId, endpoint: "/installation/repositories" }));
  }
  if (backfillFrom !== undefined) {
    const past = pastStars(entries, histories, backfillFrom, { now, externalAccountId });
    metrics.push(...past.metrics);
    events.push(...past.events);
  }

  return {
    metrics,
    events,
    cursor: { v: 1, repos: Object.fromEntries(entries.map((entry) => [String(entry.repo.id), entry.state])) },
    partialErrors: [...partialErrors.values()],
  };
}
