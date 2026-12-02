import { describe, expect, it } from "vitest";

import type { JobHealth } from "@/lib/data/admin";
import { SCHEDULER_STOPPED_AFTER_MS, type TickHeartbeat } from "@/lib/jobs/heartbeat";

import { QUEUE_LAG_WARNING_MS, queueCheck, schedulerCheck } from "./scheduler";

const NOW = new Date("2026-12-02T12:00:00.000Z");

function ago(ms: number): Date {
  return new Date(NOW.getTime() - ms);
}

function heartbeat(startedMsAgo: number, finishedMsAgo: number | null = startedMsAgo): TickHeartbeat {
  return { lastStartedAt: ago(startedMsAgo), lastFinishedAt: finishedMsAgo === null ? null : ago(finishedMsAgo) };
}

/** One admin_job_health row with nothing queued, running, or finished. */
function jobRow(fields: Partial<JobHealth> = {}): JobHealth {
  return {
    kind: "sync",
    queued: 0,
    due: 0,
    retrying: 0,
    running: 0,
    stale: 0,
    succeeded_24h: 0,
    failed_24h: 0,
    oldest_due_at: null,
    last_finished_at: null,
    ...fields,
  };
}

describe("the instance overview's background job checks", () => {
  // #762: only a tick queues scheduled work, so with no tick the queue is empty and reads as fine.
  it("need attention when no tick has ever run, with an empty queue and no connections", () => {
    const scheduler = schedulerCheck(null, NOW);
    const queue = queueCheck([], false, NOW);

    expect(scheduler).toMatchObject({ name: "Scheduler", status: "attention", summary: "Not running" });
    expect(scheduler.detail).toContain("Check that pg_cron calls the tick every minute and that CRON_SECRET matches.");
    expect(queue).toMatchObject({ name: "Job queue", status: "ok", summary: "Keeping up" });
  });

  it("need attention when the last tick started over 5 minutes ago, with nothing queued", () => {
    const stale = heartbeat(SCHEDULER_STOPPED_AFTER_MS + 60_000);
    expect(schedulerCheck(stale, NOW)).toMatchObject({ status: "attention", summary: "Stopped" });
    expect(queueCheck([jobRow({ last_finished_at: ago(SCHEDULER_STOPPED_AFTER_MS).toISOString() })], false, NOW).status).toBe("ok");
  });

  // A tick that throws before it queues anything (scheduleDueJobs, a claim) leaves the queue empty
  // too, so only the heartbeat's last finish shows it.
  it("need attention when ticks start and none finished in the 5 minutes before the last one started, with nothing queued", () => {
    const failing = heartbeat(20_000, 20_000 + SCHEDULER_STOPPED_AFTER_MS + 60_000);
    expect(schedulerCheck(failing, NOW)).toMatchObject({ name: "Scheduler", status: "attention", summary: "Failing" });
    expect(queueCheck([], true, NOW)).toMatchObject({ name: "Job queue", status: "ok", summary: "Keeping up" });
  });
});

describe("schedulerCheck", () => {
  it.each([
    ["just now", "Running", 0],
    ["exactly 5 minutes ago (boundary: still running)", "Running", SCHEDULER_STOPPED_AFTER_MS],
    ["5 minutes and 1 ms ago (boundary: stopped)", "Stopped", SCHEDULER_STOPPED_AFTER_MS + 1],
    ["a day ago", "Stopped", 86_400_000],
    ["30 seconds from now, by a clock running ahead of this server's", "Running", -30_000],
  ])("reads a last tick that started %s as %s", (_title, summary, startedMsAgo) => {
    expect(schedulerCheck(heartbeat(startedMsAgo), NOW).summary).toBe(summary);
  });

  it("says when the last tick started and when the last one finished while ticks arrive", () => {
    expect(schedulerCheck(heartbeat(20_000, 15_000), NOW)).toEqual({
      name: "Scheduler",
      status: "ok",
      summary: "Running",
      detail: "Last tick started 20 seconds ago. Last tick finished 15 seconds ago.",
    });
  });

  it("says so when ticks arrive and none has finished yet", () => {
    expect(schedulerCheck(heartbeat(20_000, null), NOW).detail).toBe("Last tick started 20 seconds ago. No tick has finished yet.");
  });

  it("says when the last tick started, and what to check, once ticks stop", () => {
    const { detail } = schedulerCheck(heartbeat(3 * 3_600_000), NOW);
    expect(detail).toContain("No tick has started in the last 5 minutes");
    expect(detail).toContain("Last tick started 3 hours ago.");
    expect(detail).toContain("CRON_SECRET");
  });

  it.each([
    ["none yet, as while the first tick runs", "Running", null],
    ["exactly 5 minutes before it (boundary: still running)", "Running", 20_000 + SCHEDULER_STOPPED_AFTER_MS],
    ["5 minutes and 1 ms before it (boundary: failing)", "Failing", 20_000 + SCHEDULER_STOPPED_AFTER_MS + 1],
    ["a day before it", "Failing", 20_000 + 86_400_000],
  ])("reads a last tick that started 20 seconds ago, with the last finish %s, as %s", (_title, summary, finishedMsAgo) => {
    expect(schedulerCheck(heartbeat(20_000, finishedMsAgo), NOW).summary).toBe(summary);
  });

  it("reads ticks that stopped as stopped, however long before the last start the last one finished", () => {
    expect(schedulerCheck(heartbeat(SCHEDULER_STOPPED_AFTER_MS + 1, 86_400_000), NOW)).toMatchObject({ status: "attention", summary: "Stopped" });
  });

  it("says when the last tick started and finished, and where to look, once ticks stop finishing", () => {
    const { detail } = schedulerCheck(heartbeat(20_000, 600_000), NOW);
    expect(detail).toContain("Ticks start but do not finish: none has finished in the 5 minutes before the last one started");
    expect(detail).toContain("Last tick started 20 seconds ago. Last tick finished 10 minutes ago.");
    expect(detail).toContain("Search the server logs for jobs.tick.failed");
  });
});

describe("queueCheck", () => {
  it.each([
    ["exactly 10 minutes (boundary: keeping up)", "Keeping up", QUEUE_LAG_WARNING_MS],
    ["10 minutes and 1 ms (boundary: falling behind)", "Falling behind", QUEUE_LAG_WARNING_MS + 1],
  ])("reads a runnable job waiting %s as %s", (_title, summary, waitingMs) => {
    expect(queueCheck([jobRow({ queued: 1, due: 1, oldest_due_at: ago(waitingMs).toISOString() })], true, NOW).summary).toBe(summary);
  });

  it("judges by the oldest runnable job of any kind, comparing instants whatever their offsets", () => {
    const jobs = [
      jobRow({ kind: "sync", oldest_due_at: ago(60_000).toISOString() }),
      // 11 minutes ago, written with a +01:00 offset: later as text, earlier as an instant.
      jobRow({ kind: "digest", oldest_due_at: "2026-12-02T12:49:00+01:00" }),
    ];
    expect(queueCheck(jobs, true, NOW)).toMatchObject({ status: "attention", summary: "Falling behind" });
  });

  it("points at failed ticks while ticks arrive, and at the scheduler once they stop", () => {
    const jobs = [jobRow({ oldest_due_at: ago(3_600_000).toISOString() })];
    expect(queueCheck(jobs, true, NOW).detail).toContain("check the server logs for failed ticks and jobs");
    expect(queueCheck(jobs, false, NOW).detail).toContain("it waits for the scheduler");
  });

  it("says when the last job finished, or that none has in the last 30 days", () => {
    expect(queueCheck([jobRow({ last_finished_at: ago(120_000).toISOString() })], true, NOW).detail).toBe(
      "No job is waiting longer than 10 minutes. Last job finished 2 minutes ago.",
    );
    expect(queueCheck([], true, NOW).detail).toBe("No job is waiting longer than 10 minutes. No job has finished in the last 30 days.");
  });
});
