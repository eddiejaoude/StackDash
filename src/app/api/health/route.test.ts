import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as HeartbeatModule from "@/lib/jobs/heartbeat";
import { SCHEDULER_STOPPED_AFTER_MS, type TickHeartbeat } from "@/lib/jobs/heartbeat";

import { GET } from "./route";

// vi.mock factories run before the imports above, so the mocks they share are hoisted with them.
const { loadTickHeartbeat, logError } = vi.hoisted(() => ({
  loadTickHeartbeat: vi.fn<(signal?: AbortSignal) => Promise<TickHeartbeat | null>>(),
  logError: vi.fn<(event: string, error: unknown) => string>(() => "REF-HEALTH01"),
}));

// Only the read is replaced: the threshold and the comparison are the shipped ones.
vi.mock("@/lib/jobs/heartbeat", async (importOriginal) => ({ ...(await importOriginal<typeof HeartbeatModule>()), loadTickHeartbeat }));
vi.mock("@/lib/log/logger", () => ({ logError }));
// Outside a Next.js request there is no request scope to wait for.
vi.mock("next/server", () => ({ connection: async () => {} }));

const NOW = new Date("2026-12-02T12:00:00.000Z");

function startedAgo(ms: number): TickHeartbeat {
  return { lastStartedAt: new Date(NOW.getTime() - ms), lastFinishedAt: new Date(NOW.getTime() - ms + 3_000) };
}

/** Ticks that start, the last one 20 seconds ago, whose last finish came `ms` before that start. */
function finishedBeforeLastStart(ms: number): TickHeartbeat {
  const lastStartedAt = new Date(NOW.getTime() - 20_000);
  return { lastStartedAt, lastFinishedAt: new Date(lastStartedAt.getTime() - ms) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  loadTickHeartbeat.mockReset();
  logError.mockClear();
});

describe("GET /api/health", () => {
  it.each([
    ["a tick that started just now", 200, "running", startedAgo(0)],
    ["a tick that started exactly 5 minutes ago (boundary: running)", 200, "running", startedAgo(SCHEDULER_STOPPED_AFTER_MS)],
    ["a tick that started 5 minutes and 1 ms ago (boundary: stopped)", 503, "stopped", startedAgo(SCHEDULER_STOPPED_AFTER_MS + 1)],
    ["no tick ever", 503, "stopped", null],
    ["ticks that start, none finished yet", 200, "running", { lastStartedAt: NOW, lastFinishedAt: null }],
    ["ticks whose last finish came exactly 5 minutes before the last start (boundary: running)", 200, "running", finishedBeforeLastStart(SCHEDULER_STOPPED_AFTER_MS)],
    ["ticks whose last finish came 5 minutes and 1 ms before the last start (boundary: failing)", 503, "failing", finishedBeforeLastStart(SCHEDULER_STOPPED_AFTER_MS + 1)],
  ])("answers %s with %i and the scheduler %s, saying nothing else", async (_title, status, scheduler, heartbeat) => {
    loadTickHeartbeat.mockResolvedValue(heartbeat);

    const response = await GET();

    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ database: "ok", scheduler });
    expect(logError).not.toHaveBeenCalled();
  });

  it("answers 503 when the database does not answer, logging the failure and leaving the detail and reference out", async () => {
    const failure = new Error("Loading the scheduler heartbeat failed (code PGRST002).");
    loadTickHeartbeat.mockRejectedValue(failure);

    const response = await GET();

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ database: "unavailable", scheduler: "unknown" });
    expect(logError).toHaveBeenCalledWith("health.database_unavailable", failure);
  });
});
