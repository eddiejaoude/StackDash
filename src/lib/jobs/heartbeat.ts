import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";

/*
 * The scheduler's heartbeat (#762): when the last job tick started and when the last one finished,
 * one row in scheduler_heartbeat (20261202160000_scheduler_heartbeat.sql). Every tick records
 * itself (runRecordedTick in ./runner), whoever calls it: pg_cron through POST /api/jobs/tick, or
 * `npm run jobs:tick` and its watch loop. The instance overview and GET /api/health read it, so a
 * scheduler that never called the tick, or stopped, shows as stopped whether or not any job is
 * waiting: only a tick queues scheduled work, so with no tick nothing ever waits. Ticks that start
 * and do not finish, which queue nothing either, show as failing (schedulerState).
 */

// pg_cron calls the tick every minute (docs/operations/jobs.md), so with no tick started for this
// long the scheduler has stopped: five missed calls, which one slow or failed tick never reaches.
// The same span from the last finish to the last start means ticks start and do not finish: five
// starts since one last finished, which one slow tick, or one the route cut off at 120 seconds
// (TICK_MAX_DURATION_SECONDS in ./runner), never reaches.
export const SCHEDULER_STOPPED_AFTER_MS = 5 * 60_000;

// A record is one row written through the Data API, which answers in milliseconds. The start is
// recorded before the tick's work and inside the route's time limit, so a database that is slow or
// does not answer takes at most this long from the tick (SYNC_DEADLINE_MARGIN_MS in ./runner), and
// from the route's answer after a finish, before the record is given up and logged.
export const TICK_RECORD_TIMEOUT_MS = 3_000;

/** The last tick's start, and the last finish, which belongs to an earlier tick while one runs. */
export type TickHeartbeat = Readonly<{ lastStartedAt: Date; lastFinishedAt: Date | null }>;

/** What a tick records about itself. Each time only moves forward, so overlapping ticks are safe. */
export type TickRecorder = Readonly<{
  /** Records that a tick started at `startedAt`, before any of its work. */
  started(startedAt: Date): Promise<void>;
  /** Records that the tick that started at `startedAt` finished its work at `finishedAt`. */
  finished(startedAt: Date, finishedAt: Date): Promise<void>;
}>;

/**
 * The scheduler as the heartbeat shows it at `now`, the one rule the instance overview and GET
 * /api/health share:
 * - `stopped`: no tick started in the last SCHEDULER_STOPPED_AFTER_MS, or none ever did.
 * - `failing`: ticks start, but none finished in the SCHEDULER_STOPPED_AFTER_MS before the last
 *   start: each threw (jobs.tick.failed), was cut off, or could not record its finish.
 *   The first tick after a gap longer than SCHEDULER_STOPPED_AFTER_MS also reads failing until it
 *   finishes, since the last finish predates the gap.
 * - `running`: otherwise. A heartbeat with no finish yet is running: its first tick may still be at
 *   work, and nothing tells it from one that never finishes.
 */
export type SchedulerState = "running" | "failing" | "stopped";

export function schedulerState(heartbeat: TickHeartbeat | null, now: Date): SchedulerState {
  if (heartbeat === null || now.getTime() - heartbeat.lastStartedAt.getTime() > SCHEDULER_STOPPED_AFTER_MS) return "stopped";
  const { lastStartedAt, lastFinishedAt } = heartbeat;
  if (lastFinishedAt !== null && lastStartedAt.getTime() - lastFinishedAt.getTime() > SCHEDULER_STOPPED_AFTER_MS) return "failing";
  return "running";
}

/** The production recorder: record_scheduler_tick through the service role, each record bounded by TICK_RECORD_TIMEOUT_MS. */
export function createSupabaseTickRecorder(): TickRecorder {
  const db = createAdminClient();
  const record = async (startedAt: Date, finishedAt: Date | null) => {
    const { error } = await db
      .rpc("record_scheduler_tick", {
        p_started_at: startedAt.toISOString(),
        ...(finishedAt === null ? {} : { p_finished_at: finishedAt.toISOString() }),
      })
      .abortSignal(AbortSignal.timeout(TICK_RECORD_TIMEOUT_MS));
    if (error) throw new Error(`Recording the tick failed (code ${error.code}).`, { cause: error });
  };
  return {
    started: (startedAt) => record(startedAt, null),
    finished: (startedAt, finishedAt) => record(startedAt, finishedAt),
  };
}

/**
 * The heartbeat, or null when no tick has recorded itself yet. Throws when the database does not
 * answer, or `signal` aborts first, which GET /api/health reports as the database being unavailable.
 */
export async function loadTickHeartbeat(signal?: AbortSignal): Promise<TickHeartbeat | null> {
  const query = createAdminClient().from("scheduler_heartbeat").select("last_tick_started_at, last_tick_finished_at");
  const { data, error } = await (signal === undefined ? query : query.abortSignal(signal)).maybeSingle();
  if (error) throw new Error(`Loading the scheduler heartbeat failed (code ${error.code}).`, { cause: error });
  if (data === null) return null;
  return {
    lastStartedAt: new Date(data.last_tick_started_at),
    lastFinishedAt: data.last_tick_finished_at === null ? null : new Date(data.last_tick_finished_at),
  };
}
