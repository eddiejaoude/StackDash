import { describe, expect, it } from "vitest";

import type { ComputedMetric, MetricValue, UnavailableReason } from "./engine";
import { badgeDataUrl, chooseReadmeBadgeMetric, README_BADGE_METRICS, readmeBadgeValue, type ReadmeBadgeChoice } from "./readme-badge";
import { metricSentence, shareableMetric } from "./share";

const AS_OF = new Date("2026-12-01T09:00:00Z");
const SYNCED = new Date("2026-12-01T08:55:00Z");

function available(value: number, simulated = false): MetricValue {
  return { status: "available", value, lowerBound: false, lastSyncedAt: SYNCED, simulated };
}

function unavailable(reason: UnavailableReason): MetricValue {
  return { status: "unavailable", reason };
}

/** Every metric of the order, unavailable as not connected unless `results` says otherwise. */
function computed(results: Partial<Record<(typeof README_BADGE_METRICS)[number], MetricValue>>): ComputedMetric[] {
  return README_BADGE_METRICS.map((metricId) => ({ metricId, asOf: AS_OF, result: results[metricId] ?? unavailable("not_connected"), providers: [] }));
}

describe("chooseReadmeBadgeMetric", () => {
  it.each(README_BADGE_METRICS.map((metricId, position) => ({ metricId, position })))(
    "chooses $metricId when it is the first that can show (boundary: position $position)",
    ({ metricId, position }) => {
      // Every metric from this position on has a value; the ones before it have none.
      const results = Object.fromEntries(README_BADGE_METRICS.slice(position).map((id) => [id, available(10)]));
      expect(chooseReadmeBadgeMetric(computed(results))?.metricId).toBe(metricId);
    },
  );

  it("chooses by the order, not by the order the values arrive in (boundary: reversed input)", () => {
    const all = computed({ "github-stars": available(1), "resend-emails-month": available(2) });
    expect(chooseReadmeBadgeMetric(all.toReversed())?.metricId).toBe("github-stars");
  });

  it("chooses a metric whose value is zero (boundary: zero)", () => {
    expect(chooseReadmeBadgeMetric(computed({ "vercel-deployments-30d": available(0) }))?.metricId).toBe("vercel-deployments-30d");
  });

  it.each<UnavailableReason>(["not_connected", "no_data", "not_enough_history", "stale", "too_many_accounts"])(
    "skips a metric that is unavailable as %s",
    (reason) => {
      const choice = chooseReadmeBadgeMetric(computed({ "github-stars": unavailable(reason), "supabase-signups-30d": available(3) }));
      expect(choice?.metricId).toBe("supabase-signups-30d");
    },
  );

  it("returns null when no metric can show (boundary: none)", () => {
    expect(chooseReadmeBadgeMetric(computed({ "vercel-deployments-30d": unavailable("not_enough_history") }))).toBeNull();
    expect(chooseReadmeBadgeMetric([])).toBeNull();
  });
});

function starsChoice(now: MetricValue, weekAgo: MetricValue): ReadmeBadgeChoice {
  return { metricId: "github-stars", label: "GitHub stars", unit: "stars", provenance: "verified", values: { 0: now, 7: weekAgo } };
}

function svgOf(dataUrl: string): string {
  const prefix = "data:image/svg+xml;charset=utf-8,";
  expect(dataUrl.startsWith(prefix)).toBe(true);
  return decodeURIComponent(dataUrl.slice(prefix.length));
}

describe("readmeBadgeValue and badgeDataUrl", () => {
  it("shows the exact current value by default, verified", () => {
    const value = readmeBadgeValue(starsChoice(available(1204), available(1150)), "exact", 0);
    expect(metricSentence(shareableMetric(value))).toBe("GitHub stars: 1,204 stars. Verified by StackDash, last synced 2026-12-01 08:55 GMT.");
    expect(svgOf(badgeDataUrl(value))).toContain(">1,204 verified</text>");
  });

  it("rounds down and says at least, so a rounded preview never reads as exact (boundary: rounding)", () => {
    const value = readmeBadgeValue(starsChoice(available(1204), available(1150)), "hundreds", 0);
    expect(value.value).toMatchObject({ status: "available", value: 1200, text: "at least 1,200 stars", atLeast: true });
    expect(svgOf(badgeDataUrl(value))).toContain(">1,200+ verified</text>");
  });

  it("shows the value of 7 days ago for the late timing (boundary: delay)", () => {
    const value = readmeBadgeValue(starsChoice(available(1204), available(1150)), "exact", 7);
    expect(value.value).toMatchObject({ status: "available", value: 1150 });
  });

  it("says why there is no value when the late timing has none (boundary: unavailable)", () => {
    const value = readmeBadgeValue(starsChoice(available(1204), unavailable("no_data")), "exact", 7);
    expect(value.value).toMatchObject({ status: "unavailable", text: "No data yet" });
    expect(svgOf(badgeDataUrl(value))).toContain(">No data yet</text>");
  });

  it("never calls simulated data verified (boundary: simulated)", () => {
    const value = readmeBadgeValue(starsChoice(available(1204, true), available(1150, true)), "exact", 0);
    const sentence = metricSentence(shareableMetric(value));
    expect(sentence).toContain("Simulated data, not verified");
    expect(sentence).not.toContain("Verified");
    expect(svgOf(badgeDataUrl(value))).toContain(">1,204 simulated</text>");
    expect(svgOf(badgeDataUrl(value))).not.toContain("verified<");
  });
});
