import type { ConfigCheck } from "@/lib/admin/configuration";
import type { JobHealth } from "@/lib/data/admin";
import { formatRelative } from "@/lib/format";
import { SCHEDULER_STOPPED_AFTER_MS, schedulerState, type TickHeartbeat } from "@/lib/jobs/heartbeat";

/*
 * The background job checks of the instance overview (#250, #762), kept apart because each fails
 * for its own reason and is fixed in its own place:
 * - Scheduler: whether ticks arrive and finish, from the heartbeat every tick records
 *   (schedulerState). Only a tick queues scheduled work, so a scheduler that never calls the tick,
 *   or ticks that throw before they queue anything, leave nothing waiting, and the queue alone
 *   reads as fine.
 * - Job queue: whether the ticks that arrive reach every job, from the oldest job that could have
 *   run and has not.
 */

export type JobsCheck = Pick<ConfigCheck, "name" | "status" | "summary" | "detail">;

// Ticks run every minute and claim the oldest runnable jobs first, so a runnable job waiting this
// long means ticks are not reaching it.
export const QUEUE_LAG_WARNING_MS = 10 * 60_000;

const STOPPED_AFTER_MINUTES = SCHEDULER_STOPPED_AFTER_MS / 60_000;
const NOTHING_RUNS = "so no background job runs: nothing syncs and no alert is sent.";
const CHECK_THE_CRON = "Check that pg_cron calls the tick every minute and that CRON_SECRET matches.";
const CHECK_THE_LOGS = "Search the server logs for jobs.tick.failed, and for tick requests that timed out.";

/**
 * Whether ticks arrive and finish (schedulerState): attention when no tick started in the last 5
 * minutes or none ever did, and when ticks start but none finished in the 5 minutes before the last
 * one started.
 */
export function schedulerCheck(heartbeat: TickHeartbeat | null, now: Date): JobsCheck {
  const name = "Scheduler";
  if (heartbeat === null) {
    return { name, status: "attention", summary: "Not running", detail: `No tick has run yet, ${NOTHING_RUNS} ${CHECK_THE_CRON}` };
  }
  const state = schedulerState(heartbeat, now);
  const started = `Last tick started ${formatRelative(heartbeat.lastStartedAt, now)}.`;
  if (state === "stopped") {
    return {
      name,
      status: "attention",
      summary: "Stopped",
      detail: `No tick has started in the last ${STOPPED_AFTER_MINUTES} minutes, ${NOTHING_RUNS} ${started} ${CHECK_THE_CRON}`,
    };
  }
  const finished =
    heartbeat.lastFinishedAt === null ? "No tick has finished yet." : `Last tick finished ${formatRelative(heartbeat.lastFinishedAt, now)}.`;
  if (state === "failing") {
    return {
      name,
      status: "attention",
      summary: "Failing",
      detail: `Ticks start but do not finish: none has finished in the ${STOPPED_AFTER_MINUTES} minutes before the last one started, so background jobs may stop part way or not run. ${started} ${finished} ${CHECK_THE_LOGS}`,
    };
  }
  return { name, status: "ok", summary: "Running", detail: `${started} ${finished}` };
}

/**
 * Whether the queue keeps up, judged by the oldest job that could have run and has not.
 * `ticksArriving` (the scheduler check's answer) decides what the detail tells the operator to do.
 */
export function queueCheck(jobs: readonly JobHealth[], ticksArriving: boolean, now: Date): JobsCheck {
  const name = "Job queue";
  // Compared as instants: the strings come from Postgres and their offsets need not match.
  const oldestDue = jobs.reduce<string | null>(
    (oldest, job) =>
      job.oldest_due_at !== null && (oldest === null || Date.parse(job.oldest_due_at) < Date.parse(oldest)) ? job.oldest_due_at : oldest,
    null,
  );
  const lastFinished = jobs.reduce<string | null>(
    (latest, job) =>
      job.last_finished_at !== null && (latest === null || Date.parse(job.last_finished_at) > Date.parse(latest))
        ? job.last_finished_at
        : latest,
    null,
  );
  const finished = lastFinished === null ? "No job has finished in the last 30 days." : `Last job finished ${formatRelative(lastFinished, now)}.`;
  if (oldestDue !== null && now.getTime() - Date.parse(oldestDue) > QUEUE_LAG_WARNING_MS) {
    const next = ticksArriving
      ? "Ticks are arriving but not reaching it: check the server logs for failed ticks and jobs."
      : "Jobs run only when ticks do, so it waits for the scheduler.";
    return {
      name,
      status: "attention",
      summary: "Falling behind",
      detail: `The oldest job waiting to run was due ${formatRelative(oldestDue, now)}. ${next} ${finished}`,
    };
  }
  return { name, status: "ok", summary: "Keeping up", detail: `No job is waiting longer than ${QUEUE_LAG_WARNING_MS / 60_000} minutes. ${finished}` };
}
