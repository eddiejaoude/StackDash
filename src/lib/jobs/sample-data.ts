import { historySteps, replayClock, replayHistory, SAMPLE_DATA_HISTORY_DAYS } from "@/lib/demo/history";

import { backoffDelayMs } from "./backoff";
import type { ClaimedJob } from "./store";
import type { JobOutcome, SyncDeps } from "./sync-connection";

/*
 * The `sample_data` job (#676): builds the history behind "Explore with sample data" (#257) for one
 * workspace. The Server Action connects the simulated providers and queues this job
 * (enqueue_sample_data_build) with the instant the user asked, so the request returns before any
 * history exists. The job replays the SAMPLE_DATA_HISTORY_DAYS London days before that instant,
 * then the instant itself, through the same `replayHistory` as `npm run demo:seed` (each step runs
 * `runSyncJob` and `runDailySummaryJob` on a moved clock), marks the alerts the replay triggered as
 * already sent, and deletes the request. Its writes send no live refresh message while the job
 * runs, and the job sends one when it stops running (succeeded, failed, or back in the queue for a
 * retry), so the open timeline and dashboard show the whole history at once (#700,
 * 20261201170000_sample_data_quiet_live_refresh.sql): one message per statement would be about 800
 * in 5 seconds, past Realtime's 100 a second per project.
 *
 * While the job is queued or running, claim_sync_jobs holds every other job of the workspace
 * (20261201120100_sample_data_build.sql): the connections' initial syncs wait and then continue
 * from the cursors the replay leaves, and no alert_dispatch emails a replayed alert before it is
 * marked sent. A sync a tick claimed between a connect and the enqueue is not held, so the job
 * waits for one still running and clears the cursors one may already have moved past the history.
 * A retry after a failed step therefore replays from the first day again: events insert once per
 * dedupe key and snapshots upsert per day, so nothing is stored twice.
 *
 * One job runs the whole build inside one tick, well within the tick route's 120 second
 * maxDuration and the job's lease (docs/operations/jobs.md has the measured time); splitting it
 * across ticks is not needed at three weeks.
 */

export async function runSampleDataJob(job: ClaimedJob, deps: SyncDeps): Promise<JobOutcome> {
  const workspaceId = job.workspace_id;
  // sync_jobs_sample_data_has_workspace makes this unreachable; fail loudly rather than guess.
  if (workspaceId === null) return { status: "failed", errorCode: "invalid_job", errorReference: null };

  const requestedAt = await deps.store.loadSampleDataRequest(workspaceId);
  // Already built by an earlier attempt, or the workspace was deleted and its request with it.
  if (requestedAt === null) {
    deps.log.info("sample_data.skipped", { jobId: job.id, workspaceId });
    return { status: "succeeded" };
  }

  if (await deps.store.hasRunningSync(workspaceId, deps.now())) {
    // A sync of one of these connections, claimed before the build was queued, is still running
    // and would move its cursor under the replay. It takes seconds; try again after it. A job out
    // of attempts fails instead of waiting in the queue, where it would hold the workspace forever.
    if (job.attempts >= job.max_attempts) return { status: "failed", errorCode: "sync_running", errorReference: null };
    return {
      status: "retry",
      runAfter: new Date(deps.now().getTime() + backoffDelayMs(job.attempts, deps.random)),
      errorCode: "sync_running",
      errorReference: null,
    };
  }

  // Deleted since they were connected: there is nothing left to build history for.
  const connectionIds = await deps.store.listSimulatedConnectionIds(workspaceId);
  if (connectionIds.length > 0) {
    const steps = historySteps(requestedAt, SAMPLE_DATA_HISTORY_DAYS);
    const [first] = steps;
    if (first === undefined) throw new Error("The sample data history has no steps.");
    await deps.store.clearSyncCursors(workspaceId, connectionIds);
    try {
      await replayHistory({ ...replayClock(deps, first.at), workspaceId, connectionIds, steps });
    } finally {
      // Also after a replay that failed part way: on the last attempt the hold lifts with it, and
      // the alerts the days it did replay triggered would otherwise go out as one email.
      await deps.store.markAlertsDispatched(workspaceId, deps.now());
    }
  }
  await deps.store.finishSampleDataBuild(workspaceId);
  deps.log.info("sample_data.built", { jobId: job.id, workspaceId, connections: connectionIds.length, days: SAMPLE_DATA_HISTORY_DAYS });
  return { status: "succeeded" };
}
