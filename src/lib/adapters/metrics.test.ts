import { describe, expect, it } from "vitest";
import { backfillFrom } from "./backfill";
import { validateAdapterMetrics, type AdapterMetric } from "./metrics";

const retrievedAt = new Date("2026-10-31T12:00:00Z");
const october = {
  type: "period",
  start: new Date("2026-10-01T00:00:00Z"),
  end: new Date("2026-11-01T00:00:00Z"),
} as const;

const usage: AdapterMetric = {
  kind: "usage",
  metricKey: "resend.emails.monthly",
  label: "Emails sent this month",
  timeframe: october,
  externalAccountId: "team_1",
  retrievedAt,
  provenance: { source: "provider_api", endpoint: "https://api.resend.com/emails" },
  value: 1250,
  unit: "emails",
  resetsAt: october.end,
};

const verifiedSpend: AdapterMetric = {
  kind: "verified_spend",
  metricKey: "resend.spend.monthly",
  label: "Spend this month",
  timeframe: october,
  externalAccountId: "team_1",
  retrievedAt,
  provenance: { source: "provider_api" },
  amountMinor: 2000,
  currency: "USD",
};

function omit(source: Readonly<Record<string, unknown>>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(source).filter(([name]) => name !== key));
}

describe("validateAdapterMetrics", () => {
  it.each([
    { name: "usage over a period", metric: usage },
    { name: "verified spend in minor units", metric: verifiedSpend },
    {
      name: "estimated spend with a pricing source",
      metric: {
        ...verifiedSpend,
        kind: "estimated_spend",
        provenance: { source: "derived", pricingSource: "https://resend.com/pricing" },
      },
    },
    {
      name: "remaining allowance of zero at a point in time",
      metric: { ...usage, kind: "remaining_allowance", value: 0, timeframe: { type: "point", at: retrievedAt } },
    },
    { name: "negative revenue after refunds", metric: { ...verifiedSpend, kind: "revenue", amountMinor: -500 } },
    {
      name: "recurring revenue of zero at a point in time",
      metric: { ...verifiedSpend, kind: "recurring_revenue", amountMinor: 0, timeframe: { type: "point", at: retrievedAt } },
    },
    { name: "largest safe integer amount", metric: { ...verifiedSpend, amountMinor: Number.MAX_SAFE_INTEGER } },
  ])("accepts $name", ({ metric }) => {
    const result = validateAdapterMetrics("resend", [metric]);
    expect(result).toEqual({ ok: true, items: [metric] });
  });

  it.each([
    { name: "missing unit", metric: omit(usage, "unit"), path: "unit" },
    { name: "empty unit", metric: { ...usage, unit: "" }, path: "unit" },
    { name: "missing provenance", metric: omit(usage, "provenance"), path: "provenance" },
    { name: "negative value", metric: { ...usage, value: -1 }, path: "value" },
    { name: "NaN value", metric: { ...usage, value: Number.NaN }, path: "value" },
    { name: "Infinity value", metric: { ...usage, value: Number.POSITIVE_INFINITY }, path: "value" },
    { name: "float amountMinor", metric: { ...verifiedSpend, amountMinor: 19.99 }, path: "amountMinor" },
    {
      name: "unsafe integer amountMinor",
      metric: { ...verifiedSpend, amountMinor: Number.MAX_SAFE_INTEGER + 1 },
      path: "amountMinor",
    },
    { name: "negative spend", metric: { ...verifiedSpend, amountMinor: -1 }, path: "amountMinor" },
    {
      name: "negative recurring revenue",
      metric: { ...verifiedSpend, kind: "recurring_revenue", amountMinor: -1 },
      path: "amountMinor",
    },
    {
      name: "recurring revenue as a quantity",
      metric: { ...usage, kind: "recurring_revenue" },
      path: "amountMinor",
    },
    { name: "lowercase currency", metric: { ...verifiedSpend, currency: "usd" }, path: "currency" },
    { name: "four letter currency", metric: { ...verifiedSpend, currency: "USDT" }, path: "currency" },
    {
      name: "period end equal to start",
      metric: { ...usage, timeframe: { type: "period", start: october.start, end: october.start } },
      path: "timeframe.end",
    },
    {
      name: "period end before start",
      metric: { ...usage, timeframe: { type: "period", start: october.end, end: october.start } },
      path: "timeframe.end",
    },
    {
      name: "estimated spend without a pricing source",
      metric: { ...verifiedSpend, kind: "estimated_spend", provenance: { source: "derived" } },
      path: "provenance.pricingSource",
    },
    { name: "adapter-emitted budget", metric: { ...verifiedSpend, kind: "budget" }, path: "kind" },
    { name: "adapter-emitted budget that is otherwise malformed", metric: { kind: "budget" }, path: "kind" },
    { name: "metric key owned by another provider", metric: { ...usage, metricKey: "vercel.emails.monthly" }, path: "metricKey" },
    { name: "undotted metric key", metric: { ...usage, metricKey: "resend" }, path: "metricKey" },
    { name: "unknown kind", metric: { ...usage, kind: "quota" }, path: "kind" },
    { name: "unnamed extra field", metric: { ...usage, ownerEmail: "someone@example.com" }, path: "" },
  ])("rejects $name", ({ metric, path }) => {
    const result = validateAdapterMetrics("resend", [metric]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toContainEqual(expect.objectContaining({ index: 0, path }));
  });

  it("rejects the whole batch when one metric of many is invalid", () => {
    const result = validateAdapterMetrics("resend", [usage, omit(usage, "unit"), verifiedSpend]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.index)).toEqual([1]);
  });

  it("accepts an empty batch", () => {
    expect(validateAdapterMetrics("resend", [])).toEqual({ ok: true, items: [] });
  });
});

describe("validateAdapterMetrics: past days on the first sync (#706)", () => {
  // Read on 2026-10-31, so past days may be stated from 2026-08-30 to 2026-10-30.
  const backfill = { backfillFrom: backfillFrom(retrievedAt) };
  const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
  const dayOf = (date: string, days = 1) => ({ type: "period", start: day(date), end: new Date(day(date).getTime() + days * 86_400_000) }) as const;

  // The live month to date spend, and what it gained on 2026-10-30.
  const dailyAmount: AdapterMetric = { ...verifiedSpend, forDate: "2026-10-30", timeframe: dayOf("2026-10-30"), amountMinor: 70 };
  const provenance = { source: "provider_api" } as const;
  // PostHog's daily signups for 2026-10-29, stated as the live reading of 2026-10-30 would have been.
  const finishedDay: AdapterMetric = {
    kind: "usage",
    metricKey: "resend.signups.daily",
    label: "Signups",
    value: 4,
    unit: "signups",
    timeframe: dayOf("2026-10-29"),
    externalAccountId: "team_1",
    retrievedAt,
    provenance,
    forDate: "2026-10-30",
  };
  // A star count read at an instant, live today and on 2026-10-30.
  const liveStars: AdapterMetric = {
    kind: "usage",
    metricKey: "resend.stars.count",
    label: "Stars",
    value: 12,
    unit: "stars",
    timeframe: { type: "point", at: retrievedAt },
    externalAccountId: "team_1",
    retrievedAt,
    provenance,
  };
  const pastStars: AdapterMetric = { ...liveStars, value: 10, forDate: "2026-10-30", timeframe: { type: "point", at: new Date("2026-10-30T12:00:00Z") } };

  it.each([
    { name: "a daily amount beside its live month to date reading", metrics: [verifiedSpend, dailyAmount] },
    { name: "a finished day with no live reading", metrics: [finishedDay] },
    { name: "a point beside its live reading", metrics: [liveStars, pastStars] },
    {
      name: "the first day the backfill reaches (boundary: backfillFrom)",
      metrics: [verifiedSpend, { ...dailyAmount, forDate: "2026-08-30", timeframe: dayOf("2026-08-30") }],
    },
    {
      name: "a point at the first instant of its day (boundary)",
      metrics: [liveStars, { ...pastStars, timeframe: { type: "point", at: day("2026-10-30") } }],
    },
  ])("accepts $name", ({ metrics }) => {
    expect(validateAdapterMetrics("resend", metrics, backfill)).toEqual({ ok: true, items: metrics });
  });

  it.each([
    {
      name: "a past day when backfillFrom is unset (not the account's first sync)",
      metrics: [verifiedSpend, dailyAmount],
      options: {},
      path: "forDate",
      message: "a past day is stated only on an account's first sync",
    },
    {
      name: "a day before backfillFrom (boundary: 63 days back)",
      metrics: [verifiedSpend, { ...dailyAmount, forDate: "2026-08-29", timeframe: dayOf("2026-08-29") }],
      options: backfill,
      path: "forDate",
      message: "must fall from 2026-08-30 to the UTC day before retrievedAt",
    },
    {
      name: "the day it was read (boundary: not a past day)",
      metrics: [verifiedSpend, { ...dailyAmount, forDate: "2026-10-31", timeframe: dayOf("2026-10-31") }],
      options: backfill,
      path: "forDate",
      message: "must fall from 2026-08-30 to the UTC day before retrievedAt",
    },
    {
      name: "a timeframe of two days, which is none of the three shapes",
      metrics: [verifiedSpend, { ...dailyAmount, timeframe: dayOf("2026-10-29", 2) }],
      options: backfill,
      path: "timeframe",
      message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, or a point inside it",
    },
    {
      name: "a point on the next day (boundary: 00:00 after forDate)",
      metrics: [liveStars, { ...pastStars, timeframe: { type: "point", at: day("2026-10-31") } }],
      options: backfill,
      path: "timeframe",
      message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, or a point inside it",
    },
    {
      name: "a daily amount with no live reading in the batch",
      metrics: [dailyAmount],
      options: backfill,
      path: "metricKey",
      message: "has no live reading of the same kind and currency or unit in this batch",
    },
    {
      name: "a daily amount whose live reading is in another currency",
      metrics: [{ ...verifiedSpend, currency: "EUR" }, dailyAmount],
      options: backfill,
      path: "metricKey",
      message: "has no live reading of the same kind and currency or unit in this batch",
    },
    {
      name: "a point whose live reading is another kind",
      metrics: [{ ...liveStars, kind: "remaining_allowance" }, pastStars],
      options: backfill,
      path: "metricKey",
      message: "has no live reading of the same kind and currency or unit in this batch",
    },
    {
      name: "a daily amount whose live running total starts mid-month",
      metrics: [{ ...verifiedSpend, timeframe: { type: "period", start: day("2026-10-15"), end: day("2026-11-15") } }, dailyAmount],
      options: backfill,
      path: "timeframe",
      message: "a daily amount's live running total must start on the first day of a UTC month",
    },
    {
      name: "a past day that sets resetsAt",
      metrics: [verifiedSpend, { ...dailyAmount, resetsAt: october.end }],
      options: backfill,
      path: "resetsAt",
      message: "a past day never sets resetsAt",
    },
    {
      name: "a past included allowance",
      metrics: [{ ...liveStars, kind: "included_allowance" }, { ...pastStars, kind: "included_allowance" }],
      options: backfill,
      path: "kind",
      message: "an allowance is never stated for a past day",
    },
    {
      name: "a past remaining allowance",
      metrics: [{ ...liveStars, kind: "remaining_allowance" }, { ...pastStars, kind: "remaining_allowance" }],
      options: backfill,
      path: "kind",
      message: "an allowance is never stated for a past day",
    },
  ])("rejects the whole batch for $name", ({ metrics, options, path, message }) => {
    const result = validateAdapterMetrics("resend", metrics, options);
    expect(result).toEqual({ ok: false, issues: expect.arrayContaining([{ index: metrics.length - 1, path, message }]) });
  });

  it("rejects a forDate that is not a calendar date", () => {
    const result = validateAdapterMetrics("resend", [verifiedSpend, { ...dailyAmount, forDate: "2026-10-30T00:00:00Z" }], backfill);
    expect(result).toEqual({ ok: false, issues: [expect.objectContaining({ index: 1, path: "forDate" })] });
  });
});
