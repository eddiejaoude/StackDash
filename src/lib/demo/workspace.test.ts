import { describe, expect, it } from "vitest";

import { DAY_MS, isLaunchDay } from "@/lib/adapters/simulated/simulation";
import { vercelProfile } from "@/lib/adapters/simulated/vercel";
import { recentAnomaliesFrom } from "@/lib/data/anomalies";
import { PUBLIC_METRICS } from "@/lib/public-metrics/definitions";

import { demoAccountSeed, historySteps, SAMPLE_DATA_HISTORY_DAYS } from "./history";
import { DEMO_USER_EMAIL, demoPublicMetricIds, memberEmails, sampleDataRefusal, sampleDataSeed } from "./workspace";

describe("memberEmails", () => {
  it("keeps each email once, in the order given", () => {
    expect(memberEmails(["ada@example.com", "grace@example.com", "ada@example.com"])).toEqual(["ada@example.com", "grace@example.com"]);
  });

  it("is empty when no member is given", () => {
    expect(memberEmails([])).toEqual([]);
  });

  it("refuses the demo account, even beside a real member", () => {
    expect(() => memberEmails(["ada@example.com", DEMO_USER_EMAIL])).toThrow(/is the demo account/);
  });
});

describe("demoPublicMetricIds", () => {
  it("lists every metric the project's providers can count, once each, in definition order", () => {
    const ids = demoPublicMetricIds(["vercel", "github", "vercel"]);
    expect(ids).toEqual(
      PUBLIC_METRICS.filter((definition) => definition.providers.some((provider) => provider === "vercel" || provider === "github")).map(
        (definition) => definition.id,
      ),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThan(0);
  });

  it("lists a metric that counts several providers for any one of them (boundary: Railway only)", () => {
    expect(demoPublicMetricIds(["railway"])).toEqual(["vercel-deployments-7d", "vercel-deployments-30d"]);
  });

  it("lists nothing for a project with no provider that has public metrics (boundary)", () => {
    expect(demoPublicMetricIds([])).toEqual([]);
    expect(demoPublicMetricIds(["fake", "posthog"])).toEqual([]);
  });
});

describe("sampleDataRefusal", () => {
  it("allows an empty workspace while simulation is on", () => {
    expect(sampleDataRefusal({ simulationEnabled: true, connectionCount: 0 })).toBeNull();
  });

  it.each([
    ["simulation off, empty workspace", false, 0, /simulation is on/],
    ["simulation off, with connections", false, 3, /simulation is on/],
    ["one connection (boundary)", true, 1, /already has connections/],
    ["many connections", true, 100, /already has connections/],
  ])("refuses with %s", (_title, simulationEnabled, connectionCount, message) => {
    expect(sampleDataRefusal({ simulationEnabled, connectionCount })).toMatch(message);
  });
});

describe("sampleDataSeed", () => {
  const WORKSPACES = ["67600000-0000-4000-8000-000000000001", "67600000-0000-4000-8000-000000000002", "67600000-0000-4000-8000-000000000003"];
  // Noon on every day of a month and the first days of the next, so the window meets a month's
  // first day in every position, plus a summer evening already the next day in London.
  const NOWS = [
    ...Array.from({ length: 34 }, (_, index) => new Date(Date.parse("2026-11-01T12:00:00.000Z") + index * DAY_MS)),
    new Date("2026-07-05T23:30:00.000Z"),
  ];

  it.each(NOWS.map((now) => [now.toISOString(), now] as const))(
    "puts the Vercel launch day on a summarized day in the dashboard's recent window, never a month's first, at %s",
    (_title, now) => {
      const recentFrom = recentAnomaliesFrom(now);
      const summarized = historySteps(now, SAMPLE_DATA_HISTORY_DAYS).flatMap(({ summaryDate }) => (summaryDate === null ? [] : [summaryDate]));
      for (const workspaceId of WORKSPACES) {
        const [team] = vercelProfile.accounts(demoAccountSeed(sampleDataSeed(workspaceId, now), "vercel"));
        if (team === undefined) throw new Error("expected a simulated Vercel team");
        const launches = summarized.filter((day) => isLaunchDay(team.externalId, Date.parse(`${day}T12:00:00Z`)));
        expect(launches.filter((day) => day >= recentFrom && !day.endsWith("-01")), workspaceId).toHaveLength(1);
      }
    },
  );
});
