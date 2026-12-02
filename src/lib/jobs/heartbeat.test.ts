import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { createAdminClient } from "@/lib/supabase/admin";
import type { Database } from "@/lib/supabase/database.types";
import { fakeSupabase, type Intercept, type Row } from "@/lib/supabase/fake-postgrest";

import { createSupabaseTickRecorder, loadTickHeartbeat, TICK_RECORD_TIMEOUT_MS } from "./heartbeat";

/*
 * The heartbeat's reads and writes through the Data API, against the fake PostgREST
 * (src/lib/supabase/fake-postgrest.ts). What record_scheduler_tick does with a record, and who may
 * call it, is proved in pgTAP (supabase/tests/database/53_scheduler_heartbeat.test.sql).
 */

vi.mock("@/lib/supabase/admin");

// A query the database cancels. (supabase-js retries a read answered 503 for seconds first.)
const failed: Intercept = () => Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });

function database(rows: readonly Row[], intercept?: Intercept) {
  const { db, requests } = fakeSupabase({ scheduler_heartbeat: rows }, { record_scheduler_tick: () => [] }, intercept);
  vi.mocked(createAdminClient).mockReturnValue(db);
  return requests;
}

describe("loadTickHeartbeat", () => {
  it("is null while no tick has recorded itself", async () => {
    database([]);
    expect(await loadTickHeartbeat()).toBeNull();
  });

  it("reads the last start and the last finish as instants, whatever offset Postgres writes", async () => {
    database([{ id: true, last_tick_started_at: "2026-12-02T13:00:00+01:00", last_tick_finished_at: "2026-12-02T12:00:04.5+00:00" }]);
    expect(await loadTickHeartbeat()).toEqual({
      lastStartedAt: new Date("2026-12-02T12:00:00.000Z"),
      lastFinishedAt: new Date("2026-12-02T12:00:04.500Z"),
    });
  });

  it("reads a heartbeat whose ticks have not finished yet", async () => {
    database([{ id: true, last_tick_started_at: "2026-12-02T12:00:00+00:00", last_tick_finished_at: null }]);
    expect(await loadTickHeartbeat()).toEqual({ lastStartedAt: new Date("2026-12-02T12:00:00.000Z"), lastFinishedAt: null });
  });

  it("throws when the database fails the read, naming only its code", async () => {
    database([], failed);
    await expect(loadTickHeartbeat()).rejects.toThrow("Loading the scheduler heartbeat failed (code 57014).");
  });
});

describe("createSupabaseTickRecorder", () => {
  const startedAt = new Date("2026-12-02T12:00:00.000Z");
  const finishedAt = new Date("2026-12-02T12:00:07.000Z");

  // A start sent with a finish would show a tick that died part way as finished.
  it("records a start alone, and a finish together with its tick's start", async () => {
    const requests = database([]);
    const recorder = createSupabaseTickRecorder();

    await recorder.started(startedAt);
    await recorder.finished(startedAt, finishedAt);

    expect(requests.map(({ table, args }) => ({ table, args }))).toEqual([
      { table: "rpc/record_scheduler_tick", args: { p_started_at: "2026-12-02T12:00:00.000Z" } },
      { table: "rpc/record_scheduler_tick", args: { p_started_at: "2026-12-02T12:00:00.000Z", p_finished_at: "2026-12-02T12:00:07.000Z" } },
    ]);
  });

  it("throws when the database refuses a record, so the tick can log it", async () => {
    database([], failed);
    const recorder = createSupabaseTickRecorder();
    await expect(recorder.started(startedAt)).rejects.toThrow("Recording the tick failed (code 57014).");
    await expect(recorder.finished(startedAt, finishedAt)).rejects.toThrow("Recording the tick failed (code 57014).");
  });

  it("gives up on a record the database does not answer, so the tick can log it and go on (boundary: no answer)", async () => {
    // The record's AbortSignal.timeout, already fired, so the test needs no 3 second wait.
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")));
    // A database that never answers: the request ends only when its signal aborts.
    const unanswered: typeof fetch = (_input, init) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      const signal = init?.signal;
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason));
      return promise;
    };
    vi.mocked(createAdminClient).mockReturnValue(
      createClient<Database>("http://postgrest.test", "test-key", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: unanswered } }),
    );
    try {
      const recorder = createSupabaseTickRecorder();
      await expect(recorder.started(startedAt)).rejects.toThrow("Recording the tick failed");
      await expect(recorder.finished(startedAt, finishedAt)).rejects.toThrow("Recording the tick failed");
      expect(timeout).toHaveBeenCalledWith(TICK_RECORD_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
  });
});
