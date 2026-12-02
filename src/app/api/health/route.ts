import { connection } from "next/server";

import { loadTickHeartbeat, schedulerState, type SchedulerState } from "@/lib/jobs/heartbeat";
import { logError } from "@/lib/log/logger";

/*
 * GET /api/health (#762), for an uptime monitor (#91): 200 when the database answers and the
 * scheduler is running, 503 otherwise: no job tick started in the last 5 minutes, or ticks start
 * and none finished in the 5 minutes before the last start (schedulerState in
 * src/lib/jobs/heartbeat.ts). Public, like any monitor's target, so the body says those two things
 * and nothing else: no counts, ids, times, versions, or error details. A failed read is logged
 * with a reference id the body leaves out. Never cached, so a monitor always sees the state now.
 * Next.js answers HEAD from this handler too, without the body.
 *
 * One primary key read per call, so it gets no rate limit: counting requests would write a row
 * per call, more work than answering one.
 */

const NO_STORE = { "Cache-Control": "no-store" };

// A monitor waits tens of seconds at most. This answers sooner, even when the database hangs, and
// still leaves room for supabase-js's retries of a read answered 503 (1, 2, then 4 seconds apart;
// an aborted read is never retried).
const READ_TIMEOUT_MS = 10_000;

export async function GET(): Promise<Response> {
  // Every answer reads the database at request time, never at build time.
  await connection();
  let scheduler: SchedulerState;
  try {
    scheduler = schedulerState(await loadTickHeartbeat(AbortSignal.timeout(READ_TIMEOUT_MS)), new Date());
  } catch (error) {
    logError("health.database_unavailable", error);
    return Response.json({ database: "unavailable", scheduler: "unknown" }, { status: 503, headers: NO_STORE });
  }
  return Response.json({ database: "ok", scheduler }, { status: scheduler === "running" ? 200 : 503, headers: NO_STORE });
}
