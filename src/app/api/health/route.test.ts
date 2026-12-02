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
    ["a tick that started just now", startedAgo(0), 200, "running"],
    ["a tick that started exactly 5 minutes ago (boundary: running)", startedAgo(SCHEDULER_STOPPED_AFTER_MS), 200, "running"],
    ["a tick that started 5 minutes and 1 ms ago (boundary: stopped)", startedAgo(SCHEDULER_STOPPED_AFTER_MS + 1), 503, "stopped"],
    ["no tick ever", null, 503, "stopped"],
  ])("answers %s with %i, saying only that the database answers and whether ticks arrive", async (_title, heartbeat, status, scheduler) => {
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
