import { timingSafeEqual } from "node:crypto";

import { runAlertDispatchJob, runDigestJob } from "@/lib/notifications/dispatch";

import { backoffDelayMs } from "./backoff";
import { runDailySummaryJob } from "./daily-summary";
import type { TickRecorder } from "./heartbeat";
import { runRetention } from "./retention";
import { runSampleDataJob } from "./sample-data";
import { scheduleDueJobs, type ScheduleResult } from "./schedule";
import type { ClaimedJob, ConnectionKey } from "./store";
import { runSyncJob, settleSyncOverrun, type JobOutcome, type SyncDeps } from "./sync-connection";
import { evaluateDeliveredConnections, runWebhookJob } from "./webhook-delivery";

/*
 * One tick (#10, #44): schedule due work, claim a bounded batch, and run it within a time budget so
 * a tick always finishes inside the function's maximum duration. Hosted and self-hosted run this
 * same code; only the caller of POST /api/jobs/tick differs (pg_cron, or `npm run jobs:tick`).
 *
 * `webhook` jobs (#28) are claimed separately (claim_webhook_jobs) with their own allowance and
 * started first, but only within their share of the budget (WEBHOOK_TICK_BUDGET_MS); every other
 * kind shares TICK_CLAIM_LIMIT (claim_sync_jobs) and the rest of the budget. Neither can take the
 * other's claim or time, so a burst of deliveries never stops polling or email, and a backlog of
 * syncs never holds a delivery back behind it. Syncs the previous tick cut off (claim_sync_overruns,
 * #760) are settled after the webhook jobs and before the other kinds.
 */

export const TICK_CLAIM_LIMIT = 10;
// A webhook job makes no provider call, but its cost is not fixed: it reads its delivery, finds its
// targets, writes their events in one insert, and finishes the delivery
// (src/lib/jobs/webhook-delivery.ts), and once the tick's webhook jobs are done every connection
// they stored a new event for has its achievements evaluated once, which reads all retained events
// and readings of the pending rules' types in pages of 1,000 (src/lib/achievements/store.ts). This
// limit bounds how many deliveries one tick takes from the queue; WEBHOOK_TICK_BUDGET_MS bounds the
// time they take from the other kinds. Any the share does not reach are released without spending
// an attempt.
export const WEBHOOK_TICK_CLAIM_LIMIT = 50;
// Longer than the budget plus the slowest job's provider timeouts, so a job is never claimed
// twice while it is still running. A tick that dies mid-job leaves the lease to expire.
export const TICK_LEASE_SECONDS = 120;
// No job starts after this much of the tick has passed; the route's maxDuration leaves headroom
// for the jobs already running to finish.
export const TICK_BUDGET_MS = 50_000;
// No webhook job or achievement evaluation starts after this much of the tick, whatever one costs,
// so the other kinds always have the rest of the budget to start in. Half leaves deliveries enough
// to drain a full claim on a normal tick while a slow burst still cannot starve syncs and email.
export const WEBHOOK_TICK_BUDGET_MS = TICK_BUDGET_MS / 2;
export const TICK_CONCURRENCY = 3;
// The route's maxDuration (src/app/api/jobs/tick/route.ts states it as a literal, which Next.js
// reads at build time): the platform stops the tick, and every job still running in it, this long
// after the request started. A sync's deadline is measured against it, not against the lease, which
// starts later, at the claim.
export const TICK_MAX_DURATION_SECONDS = 120;
// What a sync keeps of the tick for its work after its last account (#760): writing the
// connection, evaluating the workspace's alerts and the connection's achievements (rounds of bounded
// reads, src/lib/alerts/run.ts and src/lib/achievements/run.ts, neither of which checks the time),
// and recording the job. Its size is a judgment, not a measurement: none of that work calls a
// provider, and every sync did it after its accounts before #760. A sync's deadline is this much
// before the tick's stop, and syncConnection starts no account unless the time left to the
// deadline is more than the longest account of the sync so far, and more than one adapter
// request's timeout (ADAPTER_TIMEOUT_MS in src/lib/adapters/registry.ts, 15 s). A sync stopped
// there keeps what it stored and resumes with the accounts it did not reach. One whose lease still
// expires (an account far slower than those before it, or a tick that died) is settled as an
// overrun by the next tick (settleSyncOverrun).
export const SYNC_DEADLINE_MARGIN_MS = 15_000;
// Generated with `openssl rand -hex 32`; anything shorter is treated as not configured.
export const CRON_SECRET_MIN_LENGTH = 32;

/**
 * Checks `Authorization: Bearer <secret>` in constant time. False when the secret is not
 * configured, so a missing CRON_SECRET can never open the route.
 */
export function isAuthorizedCronRequest(authorization: string | null, secret: string | undefined): boolean {
  if (secret === undefined || secret.length < CRON_SECRET_MIN_LENGTH) return false;
  if (authorization === null) return false;
  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const given = Buffer.from(authorization, "utf8");
  // timingSafeEqual throws on unequal lengths; the length itself is not secret.
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

export type TickResult = ScheduleResult & {
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
  released: number;
};

async function runJob(
  job: ClaimedJob,
  deps: SyncDeps,
  hasTime: () => boolean,
  delivered: Map<string, ConnectionKey>,
  syncDeadline: Date,
): Promise<JobOutcome> {
  if (job.kind === "sync") return runSyncJob(job, deps, syncDeadline);
  if (job.kind === "webhook") return runWebhookJob(job, deps, delivered);
  if (job.kind === "daily_summary") return runDailySummaryJob(job, deps);
  if (job.kind === "alert_dispatch") return runAlertDispatchJob(job, deps.notifications());
  if (job.kind === "digest") return runDigestJob(job, deps.notifications());
  if (job.kind === "sample_data") return runSampleDataJob(job, deps);
  if (job.kind === "retention") {
    const result = await runRetention(deps.store, deps.now(), hasTime);
    deps.log.info("retention.finished", { jobId: job.id, ...result });
    return { status: "succeeded" };
  }
  // A kind this runner does not know (a row written by a newer version). Failing without retry
  // keeps it visible instead of looping.
  return { status: "failed", errorCode: "unsupported_kind", errorReference: null };
}

/** Records the outcome on the job row: the only place a job leaves `running`. */
async function recordOutcome(job: ClaimedJob, outcome: JobOutcome, deps: SyncDeps): Promise<void> {
  switch (outcome.status) {
    case "succeeded":
      await deps.store.completeJob(job.id, deps.now());
      break;
    case "retry":
      await deps.store.retryJob(job.id, outcome.runAfter, outcome);
      break;
    case "failed":
      await deps.store.failJob(job.id, deps.now(), outcome);
      break;
  }
}

/**
 * The outcome of a job whose own code threw. Only store failures get here: provider failures are
 * outcomes. Retried like any transient failure while the job has attempts left, so its attempt
 * limit still applies.
 */
function crashOutcome(job: ClaimedJob, error: unknown, deps: SyncDeps): JobOutcome {
  const errorReference = deps.logError("job.crashed", error, { jobId: job.id, kind: job.kind, attempt: job.attempts });
  return job.attempts < job.max_attempts
    ? {
        status: "retry",
        runAfter: new Date(deps.now().getTime() + backoffDelayMs(job.attempts, deps.random)),
        errorCode: "internal_error",
        errorReference,
      }
    : { status: "failed", errorCode: "internal_error", errorReference };
}

async function settle(
  job: ClaimedJob,
  deps: SyncDeps,
  hasTime: () => boolean,
  delivered: Map<string, ConnectionKey>,
  syncDeadline: Date,
): Promise<JobOutcome> {
  let outcome: JobOutcome;
  try {
    outcome = await runJob(job, deps, hasTime, delivered, syncDeadline);
  } catch (error) {
    outcome = crashOutcome(job, error, deps);
  }
  await recordOutcome(job, outcome, deps);
  return outcome;
}

/**
 * Settles a sync the previous tick cut off (claimSyncOverruns): it makes no provider call. A
 * settlement that throws is a crashed attempt like any other, so the job always leaves `running`
 * and its attempt limit applies: left running, claim_sync_overruns would hand it over again on
 * every tick, and its open job would keep the connection out of the queue.
 */
async function settleOverrun(job: ClaimedJob, deps: SyncDeps): Promise<JobOutcome> {
  let outcome: JobOutcome;
  if (job.workspace_id === null || job.connection_id === null) {
    // claim_sync_overruns reads only `sync` rows, which the table requires a connection for.
    outcome = { status: "failed", errorCode: "invalid_job", errorReference: null };
  } else {
    try {
      outcome = await settleSyncOverrun({ job, key: { workspaceId: job.workspace_id, connectionId: job.connection_id }, deps });
    } catch (error) {
      outcome = crashOutcome(job, error, deps);
    }
  }
  await recordOutcome(job, outcome, deps);
  return outcome;
}

export type TickOptions = Readonly<{
  // Sets claim_sync_jobs only: every kind but `webhook`, which always claims WEBHOOK_TICK_CLAIM_LIMIT.
  claimLimit?: number;
  leaseSeconds?: number;
  budgetMs?: number;
  concurrency?: number;
}>;

export async function runTick(deps: SyncDeps, options: TickOptions = {}): Promise<TickResult> {
  const budgetMs = options.budgetMs ?? TICK_BUDGET_MS;
  const startedAt = deps.now().getTime();
  const hasTime = () => deps.now().getTime() - startedAt < budgetMs;
  const hasWebhookTime = () => deps.now().getTime() - startedAt < Math.min(budgetMs, WEBHOOK_TICK_BUDGET_MS);

  const scheduled = await scheduleDueJobs(deps.store, new Date(startedAt));
  const leaseSeconds = options.leaseSeconds ?? TICK_LEASE_SECONDS;
  // The route stops the tick TICK_MAX_DURATION_SECONDS after its request started. Before startedAt
  // come the bearer check and the heartbeat's start record (runRecordedTick), which gives up after
  // TICK_RECORD_TIMEOUT_MS (./heartbeat, 3 s), so from this deadline to the stop is the margin less
  // at most that: a sync's accounts end by the deadline, and what the sync does after them takes
  // the rest (#760).
  const syncDeadline = new Date(startedAt + TICK_MAX_DURATION_SECONDS * 1000 - SYNC_DEADLINE_MARGIN_MS);
  const webhookJobs = await deps.store.claimWebhookJobs(WEBHOOK_TICK_CLAIM_LIMIT, leaseSeconds);
  const otherJobs = await deps.store.claimJobs(options.claimLimit ?? TICK_CLAIM_LIMIT, leaseSeconds);
  // Syncs the previous tick cut off: settled here as failed attempts, with no provider call (#760).
  const overrunJobs = await deps.store.claimSyncOverruns(options.claimLimit ?? TICK_CLAIM_LIMIT, leaseSeconds);
  const claimed = webhookJobs.length + otherJobs.length + overrunJobs.length;

  const result: TickResult = {
    ...scheduled,
    claimed,
    succeeded: 0,
    retried: 0,
    failed: 0,
    released: 0,
  };

  const release = async (job: ClaimedJob) => {
    try {
      // Never started, so it goes back without spending an attempt.
      await deps.store.releaseJob(job.id);
      result.released += 1;
    } catch (error) {
      // Its started_at is still null, so once its lease expires the claims return it to the queue
      // with the attempt this claim took (20261202150000_sync_time_limit.sql). The caller goes on
      // releasing the rest.
      deps.logError("job.release_failed", error, { jobId: job.id, kind: job.kind });
      result.failed += 1;
    }
  };
  const delivered = new Map<string, ConnectionKey>();
  const tally = (outcome: JobOutcome) => {
    if (outcome.status === "succeeded") result.succeeded += 1;
    else if (outcome.status === "retry") result.retried += 1;
    else result.failed += 1;
  };
  const run = async (job: ClaimedJob) => {
    // Marked started before any of its work, and awaited, so a lease that expires mid-run reads as
    // a job cut off, not one its tick never reached: the claims tell the two apart by started_at
    // (#760). A start that cannot be recorded leaves the job not started, so it is not run.
    try {
      await deps.store.startJob(job.id, deps.now());
    } catch (error) {
      deps.logError("job.start_failed", error, { jobId: job.id, kind: job.kind });
      await release(job);
      return;
    }
    try {
      tally(await settle(job, deps, hasTime, delivered, syncDeadline));
    } catch (error) {
      // Recording the outcome failed, so the job stays running until its lease expires. Then a
      // sync is settled as an overrun by the next tick (claim_sync_overruns): its connection
      // records lease_expired and the job is retried with backoff, even one that finished and
      // wrote its recovery. A job of any other kind is claimed again, or failed with lease_expired
      // on its final attempt.
      deps.logError("job.settle_failed", error, { jobId: job.id, kind: job.kind });
      result.failed += 1;
    }
  };
  const runOverrun = async (job: ClaimedJob) => {
    try {
      tally(await settleOverrun(job, deps));
    } catch (error) {
      // Recording the outcome failed; its fresh lease expires and the next tick settles it again.
      deps.logError("job.settle_failed", error, { jobId: job.id, kind: job.kind });
      result.failed += 1;
    }
  };
  // Claimed webhook jobs not yet run or released. The worker that brings it to zero evaluates the
  // connections they delivered to, once each, however many deliveries a connection had.
  let webhookJobsOpen = webhookJobs.length;
  const webhookJobsDone = async (count: number) => {
    webhookJobsOpen -= count;
    if (webhookJobsOpen === 0) await evaluateDeliveredConnections(delivered, deps, hasWebhookTime);
  };

  // Webhook jobs first, so every delivery the share reaches starts before any job of another kind
  // and never waits behind a slow sync. Once the share is spent, the first worker to see it hands
  // every unstarted webhook job back while the others go straight on to the other kinds.
  const worker = async () => {
    for (;;) {
      if (webhookJobs.length > 0 && !hasWebhookTime()) {
        const unstarted = webhookJobs.splice(0);
        for (const job of unstarted) await release(job);
        await webhookJobsDone(unstarted.length);
        continue;
      }
      const webhookJob = webhookJobs.shift();
      if (webhookJob !== undefined) {
        await run(webhookJob);
        await webhookJobsDone(1);
        continue;
      }
      // Overruns next, before any sync starts: settling one makes no provider call, and each one
      // left unsettled keeps its connection out of the queue for another lease. For the same
      // reason they are settled whether or not the budget is left.
      const overrun = overrunJobs.shift();
      if (overrun !== undefined) {
        await runOverrun(overrun);
        continue;
      }
      const job = otherJobs.shift();
      if (job === undefined) return;
      if (hasTime()) await run(job);
      else await release(job);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? TICK_CONCURRENCY, claimed) }, worker));
  return result;
}

/**
 * The tick every scheduler runs (#762): POST /api/jobs/tick, and `npm run jobs:tick` with its watch
 * loop. runTick with its start and finish recorded in the scheduler's heartbeat (./heartbeat), so
 * the instance overview and GET /api/health tell a scheduler that stopped calling from one with
 * nothing to do. The start is recorded before any of the tick's work, so a tick that dies or throws
 * part way still shows that it ran; only a tick whose work completed records a finish. A record
 * that fails, or that the database does not answer within TICK_RECORD_TIMEOUT_MS, is logged and
 * the tick goes on: the heartbeat is a record of the work, never a reason to skip it, and the next
 * tick writes it again.
 */
export async function runRecordedTick(deps: SyncDeps, recorder: TickRecorder, options: TickOptions = {}): Promise<TickResult> {
  const startedAt = deps.now();
  try {
    await recorder.started(startedAt);
  } catch (error) {
    deps.logError("jobs.tick.start_not_recorded", error);
  }
  const result = await runTick(deps, options);
  try {
    await recorder.finished(startedAt, deps.now());
  } catch (error) {
    deps.logError("jobs.tick.finish_not_recorded", error);
  }
  return result;
}
