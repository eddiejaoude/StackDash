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
  // PostHog's daily signups for 2026-10-29, as read live on 2026-10-30, and stated as that past day.
  const liveSignups: AdapterMetric = {
    kind: "usage",
    metricKey: "resend.signups.daily",
    label: "Signups",
    value: 4,
    unit: "signups",
    timeframe: dayOf("2026-10-29"),
    externalAccountId: "team_1",
    retrievedAt,
    provenance,
  };
  const finishedDay: AdapterMetric = { ...liveSignups, forDate: "2026-10-30" };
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
  // A sync on 2026-11-02, in November's first 3 days, reads October again for late usage: October's
  // final month to date, a finished month stated on October's last day, beside November's live one.
  const rolloverAt = new Date("2026-11-02T08:00:00Z");
  const liveNovember: AdapterMetric = { ...verifiedSpend, retrievedAt: rolloverAt, timeframe: { type: "period", start: day("2026-11-01"), end: day("2026-12-01") } };
  const finishedMonth: AdapterMetric = { ...verifiedSpend, retrievedAt: rolloverAt, forDate: "2026-10-31", amountMinor: 2_300 };
  // February 2028 has 29 days.
  const leapFebruary = { type: "period", start: day("2028-02-01"), end: day("2028-03-01") } as const;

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
    {
      name: "a daily amount whose running total ends the instant it was read (boundary: still open)",
      metrics: [{ ...verifiedSpend, timeframe: { type: "period", start: day("2026-10-01"), end: retrievedAt } }, dailyAmount],
    },
    {
      name: "a daily amount of a breakdown whose total the batch does not report",
      metrics: [
        { ...verifiedSpend, metricKey: "resend.spend.monthly.emails" },
        { ...dailyAmount, metricKey: "resend.spend.monthly.emails" },
      ],
    },
    {
      name: "a daily amount of a breakdown whose total is another account's",
      metrics: [
        { ...verifiedSpend, externalAccountId: "team_2" },
        { ...verifiedSpend, metricKey: "resend.spend.monthly.emails" },
        { ...dailyAmount, metricKey: "resend.spend.monthly.emails" },
      ],
    },
    {
      name: "a finished month on a first sync, beside its key's live running total and a daily amount of another day",
      metrics: [liveNovember, { ...dailyAmount, retrievedAt: rolloverAt }, finishedMonth],
    },
  ])("accepts $name", ({ metrics }) => {
    expect(validateAdapterMetrics("resend", metrics, backfill)).toEqual({ ok: true, items: metrics });
  });

  it.each([
    // The live reading of a sync on 2026-10-31 is the 30th, so the finished day it restates is the 29th.
    { name: "a finished day on a later sync, beside its live reading", metrics: [{ ...liveSignups, timeframe: dayOf("2026-10-30") }, finishedDay] },
    { name: "a finished day on a later sync, 62 days back (boundary)", metrics: [{ ...finishedDay, forDate: "2026-08-30", timeframe: dayOf("2026-08-29") }] },
    { name: "a finished day on a later sync, the day before it was read (boundary)", metrics: [finishedDay] },
    { name: "a finished month on a later sync, beside its key's live running total", metrics: [liveNovember, finishedMonth] },
    { name: "a finished month with no live reading of its key", metrics: [finishedMonth] },
    {
      name: "a finished month beside its breakdown's finished month",
      metrics: [liveNovember, finishedMonth, { ...finishedMonth, metricKey: "resend.spend.monthly.emails", amountMinor: 1_000 }],
    },
    {
      name: "a finished month of a leap February, stated on the 29th (boundary: month length)",
      metrics: [{ ...finishedMonth, retrievedAt: new Date("2028-03-02T08:00:00Z"), forDate: "2028-02-29", timeframe: leapFebruary }],
    },
  ])("accepts $name, with no backfillFrom", ({ metrics }) => {
    expect(validateAdapterMetrics("resend", metrics)).toEqual({ ok: true, items: metrics });
  });

  it.each([
    {
      name: "a daily amount when backfillFrom is unset (not the account's first sync)",
      metrics: [verifiedSpend, dailyAmount],
      options: {},
      path: "forDate",
      message: "only a finished day or a finished month is stated after an account's first sync",
    },
    {
      name: "a point when backfillFrom is unset (not the account's first sync)",
      metrics: [liveStars, pastStars],
      options: {},
      path: "forDate",
      message: "only a finished day or a finished month is stated after an account's first sync",
    },
    {
      name: "a finished day on a later sync, 63 days back (boundary)",
      metrics: [{ ...finishedDay, forDate: "2026-08-29", timeframe: dayOf("2026-08-28") }],
      options: {},
      path: "forDate",
      message: "must fall from 2026-08-30 to the UTC day before retrievedAt",
    },
    {
      name: "a finished day on a later sync, for the day it was read (boundary: not a past day)",
      metrics: [{ ...finishedDay, forDate: "2026-10-31", timeframe: dayOf("2026-10-30") }],
      options: {},
      path: "forDate",
      message: "must fall from 2026-08-30 to the UTC day before retrievedAt",
    },
    {
      name: "a finished day on a later sync, beside a live running total of its key",
      metrics: [verifiedSpend, { ...verifiedSpend, forDate: "2026-10-29", timeframe: dayOf("2026-10-28") }],
      options: {},
      path: "timeframe",
      message: "after an account's first sync, a finished day's live reading must be a finished day of the same kind and currency or unit",
    },
    {
      name: "a finished day on a later sync, beside a live reading of its key that is not the day before it was read",
      metrics: [liveSignups, { ...finishedDay, forDate: "2026-10-29", timeframe: dayOf("2026-10-28") }],
      options: {},
      path: "timeframe",
      message: "after an account's first sync, a finished day's live reading must be a finished day of the same kind and currency or unit",
    },
    {
      name: "a finished day on a later sync, beside a live finished day of its key in another unit",
      metrics: [{ ...liveSignups, timeframe: dayOf("2026-10-30"), unit: "users" }, finishedDay],
      options: {},
      path: "timeframe",
      message: "after an account's first sync, a finished day's live reading must be a finished day of the same kind and currency or unit",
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
      name: "a timeframe of two days, which is none of the four shapes",
      metrics: [verifiedSpend, { ...dailyAmount, timeframe: dayOf("2026-10-29", 2) }],
      options: backfill,
      path: "timeframe",
      message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, exactly the UTC month that ends with it, or a point inside it",
    },
    {
      name: "a point on the next day (boundary: 00:00 after forDate)",
      metrics: [liveStars, { ...pastStars, timeframe: { type: "point", at: day("2026-10-31") } }],
      options: backfill,
      path: "timeframe",
      message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, exactly the UTC month that ends with it, or a point inside it",
    },
    {
      name: "a finished month stated on a day before its month's last (boundary: the 28th of a leap February)",
      metrics: [{ ...finishedMonth, retrievedAt: new Date("2028-03-02T08:00:00Z"), forDate: "2028-02-28", timeframe: leapFebruary }],
      options: { backfillFrom: "2028-01-01" },
      path: "timeframe",
      message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, exactly the UTC month that ends with it, or a point inside it",
    },
    {
      name: "a finished month whose period starts after its month's first day (boundary: from the 2nd)",
      metrics: [liveNovember, { ...finishedMonth, timeframe: { type: "period", start: day("2026-10-02"), end: day("2026-11-01") } }],
      options: backfill,
      path: "timeframe",
      message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, exactly the UTC month that ends with it, or a point inside it",
    },
    {
      name: "a finished month read on its own last day (boundary: the month has not ended)",
      metrics: [{ ...finishedMonth, retrievedAt: new Date("2026-10-31T23:59:59Z") }],
      options: {},
      path: "forDate",
      message: "must fall from 2026-08-30 to the UTC day before retrievedAt",
    },
    {
      name: "a finished month for the day its key's live reading is stored on, across midnight",
      metrics: [{ ...verifiedSpend, retrievedAt: new Date("2026-10-31T23:59:00Z") }, { ...finishedMonth, retrievedAt: new Date("2026-11-01T00:00:30Z") }],
      options: {},
      path: "forDate",
      message: "is the UTC day a live reading of the same account and key is stored on",
    },
    {
      name: "a finished month and a daily amount for the same key and day",
      metrics: [liveNovember, { ...dailyAmount, retrievedAt: rolloverAt, forDate: "2026-10-31", timeframe: dayOf("2026-10-31") }, finishedMonth],
      options: backfill,
      path: "forDate",
      message: "is stated twice for the same account and key in this batch",
    },
    {
      name: "a finished month whose key's live reading is a finished day",
      metrics: [{ ...verifiedSpend, retrievedAt: rolloverAt, timeframe: dayOf("2026-11-01") }, finishedMonth],
      options: {},
      path: "timeframe",
      message:
        "a finished month's live reading must be a running total of the same kind and currency or unit: a period from the first day of a UTC month, still open when it was read",
    },
    {
      name: "a finished month whose key's live running total is in another currency",
      metrics: [{ ...liveNovember, currency: "EUR" }, finishedMonth],
      options: {},
      path: "timeframe",
      message:
        "a finished month's live reading must be a running total of the same kind and currency or unit: a period from the first day of a UTC month, still open when it was read",
    },
    {
      name: "a finished month that sets resetsAt",
      metrics: [liveNovember, { ...finishedMonth, resetsAt: day("2026-11-01") }],
      options: {},
      path: "resetsAt",
      message: "a past day never sets resetsAt",
    },
    {
      name: "a daily amount with no live reading in the batch",
      metrics: [dailyAmount],
      options: backfill,
      path: "metricKey",
      message: "has no live reading of the same account, kind, and currency or unit in this batch",
    },
    {
      name: "a daily amount whose live reading is another account's",
      metrics: [{ ...verifiedSpend, externalAccountId: "team_2" }, dailyAmount],
      options: backfill,
      path: "metricKey",
      message: "has no live reading of the same account, kind, and currency or unit in this batch",
    },
    {
      name: "a daily amount whose live reading is in another currency",
      metrics: [{ ...verifiedSpend, currency: "EUR" }, dailyAmount],
      options: backfill,
      path: "metricKey",
      message: "has no live reading of the same account, kind, and currency or unit in this batch",
    },
    {
      name: "a point whose live reading is another kind",
      metrics: [{ ...liveStars, kind: "remaining_allowance" }, pastStars],
      options: backfill,
      path: "metricKey",
      message: "has no live reading of the same account, kind, and currency or unit in this batch",
    },
    {
      name: "a daily amount for the day its live total was read, across midnight (boundary: read at 23:59, stated at 00:00)",
      metrics: [
        { ...verifiedSpend, retrievedAt: new Date("2026-10-30T23:59:00Z") },
        { ...dailyAmount, retrievedAt: new Date("2026-10-31T00:00:30Z") },
      ],
      options: backfill,
      path: "forDate",
      message: "must be before the UTC day its live reading was read",
    },
    {
      name: "a point for the day its live reading was read, across midnight",
      metrics: [
        { ...liveStars, retrievedAt: new Date("2026-10-30T23:59:00Z"), timeframe: { type: "point", at: new Date("2026-10-30T23:59:00Z") } },
        { ...pastStars, retrievedAt: new Date("2026-10-31T00:00:30Z") },
      ],
      options: backfill,
      path: "forDate",
      message: "must be before the UTC day its live reading was read",
    },
    {
      name: "a finished day stored on the day its live reading is, across midnight",
      metrics: [
        { ...liveSignups, retrievedAt: new Date("2026-10-30T23:59:00Z") },
        { ...finishedDay, retrievedAt: new Date("2026-10-31T00:00:30Z") },
      ],
      options: backfill,
      path: "forDate",
      message: "is the UTC day a live reading of the same account and key is stored on",
    },
    {
      name: "the same key and day stated twice",
      metrics: [verifiedSpend, dailyAmount, { ...dailyAmount, amountMinor: 80 }],
      options: backfill,
      path: "forDate",
      message: "is stated twice for the same account and key in this batch",
    },
    {
      name: "a finished day and a daily amount for the same key and day",
      metrics: [verifiedSpend, dailyAmount, { ...dailyAmount, timeframe: dayOf("2026-10-29") }],
      options: backfill,
      path: "forDate",
      message: "is stated twice for the same account and key in this batch",
    },
    {
      name: "a daily amount whose live running total starts mid-month",
      metrics: [{ ...verifiedSpend, timeframe: { type: "period", start: day("2026-10-15"), end: day("2026-11-15") } }, dailyAmount],
      options: backfill,
      path: "timeframe",
      message: "a daily amount's live reading must be a running total: a period from the first day of a UTC month, still open when it was read",
    },
    {
      name: "a daily amount whose live reading is a finished day that starts on the 1st (boundary: read on the 2nd)",
      metrics: [
        { ...verifiedSpend, timeframe: dayOf("2026-10-01"), retrievedAt: new Date("2026-10-02T12:00:00Z") },
        { ...dailyAmount, forDate: "2026-10-01", timeframe: dayOf("2026-10-01"), retrievedAt: new Date("2026-10-02T12:00:00Z") },
      ],
      options: backfill,
      path: "timeframe",
      message: "a daily amount's live reading must be a running total: a period from the first day of a UTC month, still open when it was read",
    },
    {
      name: "a daily amount whose live reading is a finished billing period (last month's invoice)",
      metrics: [{ ...verifiedSpend, timeframe: { type: "period", start: day("2026-09-01"), end: day("2026-10-01") } }, dailyAmount],
      options: backfill,
      path: "timeframe",
      message: "a daily amount's live reading must be a running total: a period from the first day of a UTC month, still open when it was read",
    },
    {
      name: "a daily amount whose live running total starts after it was read",
      metrics: [{ ...verifiedSpend, timeframe: { type: "period", start: day("2026-11-01"), end: day("2026-12-01") } }, dailyAmount],
      options: backfill,
      path: "timeframe",
      message: "a daily amount's live reading must be a running total: a period from the first day of a UTC month, still open when it was read",
    },
    {
      name: "a daily amount of a breakdown beside its live total (one segment up)",
      metrics: [verifiedSpend, { ...verifiedSpend, metricKey: "resend.spend.monthly.emails" }, { ...dailyAmount, metricKey: "resend.spend.monthly.emails" }],
      options: backfill,
      path: "metricKey",
      message: "a daily amount is never stated for a breakdown of resend.spend.monthly, which this batch reports live",
    },
    {
      name: "a daily amount of a part beside its live <prefix>.total",
      metrics: [
        { ...verifiedSpend, metricKey: "resend.spend.total" },
        { ...verifiedSpend, metricKey: "resend.spend.emails" },
        { ...dailyAmount, metricKey: "resend.spend.emails" },
      ],
      options: backfill,
      path: "metricKey",
      message: "a daily amount is never stated for a breakdown of resend.spend, which this batch reports live",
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
