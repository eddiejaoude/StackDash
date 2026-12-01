import { describe, expect, it } from "vitest";

import type { ActivityEvent, EventType } from "@/lib/adapters/events";
import type { AdapterMetric } from "@/lib/adapters/metrics";

import { buildFirstSyncSummary, FIRST_SYNC_SUMMARY_TYPE_ID } from "./first-sync-summary";

const connection = { id: "conn-1", workspace_id: "ws-1" };
const account = { id: "acct-row-1", display_name: "Example team" };
const now = new Date("2026-11-20T12:00:00.000Z");

const eventTypes: readonly Pick<EventType, "id" | "category">[] = [
  { id: "example.deploy.succeeded", category: "deploy_succeeded" },
  { id: "example.deploy.failed", category: "deploy_failed" },
  { id: "example.signup", category: "signup" },
  { id: "example.domain.verified" },
];

function event(typeId: string, occurredAt: string, index: number): ActivityEvent {
  return {
    typeId,
    occurredAt: new Date(occurredAt),
    severity: "info",
    title: "Synthetic event",
    externalAccountId: "ext-1",
    dedupeKey: `${typeId}:${index}`,
  };
}

function events(typeId: string, count: number, from = "2026-11-18T09:00:00.000Z"): ActivityEvent[] {
  return Array.from({ length: count }, (_, index) => event(typeId, new Date(Date.parse(from) + index * 60_000).toISOString(), index));
}

function quantity(
  kind: "included_allowance" | "remaining_allowance" | "usage",
  metricKey: string,
  label: string,
  value: number,
  unit = "emails",
): AdapterMetric {
  return {
    kind,
    metricKey,
    label,
    value,
    unit,
    timeframe: { type: "period", start: new Date("2026-11-01T00:00:00.000Z"), end: new Date("2026-12-01T00:00:00.000Z") },
    externalAccountId: "ext-1",
    retrievedAt: now,
    provenance: { source: "provider_api" },
  };
}

const monthlyLimit = quantity("included_allowance", "example.emails.month.limit", "Monthly email quota", 3000);
const monthlyUsed = quantity("usage", "example.emails.month.used", "Emails used this month", 2040);
const monthlyQuota = [monthlyLimit, monthlyUsed];

function build(input: { events?: readonly ActivityEvent[]; metrics?: readonly AdapterMetric[] }) {
  return buildFirstSyncSummary({
    connection,
    account,
    providerName: "Example",
    eventTypes,
    events: input.events ?? [],
    metrics: input.metrics ?? [],
    projectedSpend: [],
    now,
  });
}

describe("buildFirstSyncSummary (#677)", () => {
  it("summarizes deploys with failures, signups, and the quota used, as one event for the account", () => {
    const summary = build({
      events: [
        ...events("example.deploy.succeeded", 21),
        // The oldest event of the sync is a failed deploy, out of order: the date is the earliest.
        event("example.deploy.failed", "2026-11-17T08:00:00.000Z", 100),
        event("example.deploy.failed", "2026-11-19T08:00:00.000Z", 101),
        ...events("example.signup", 1_234),
        ...events("example.domain.verified", 3),
      ],
      metrics: monthlyQuota,
    });

    expect(summary).toEqual({
      workspace_id: "ws-1",
      connection_id: "conn-1",
      external_account_id: "acct-row-1",
      provider: null,
      type_id: FIRST_SYNC_SUMMARY_TYPE_ID,
      severity: "info",
      title: "Example first sync summary for Example team",
      body: [
        "23 deploys since 2026-11-17 (2 failed).",
        "1,234 signups since 2026-11-18.",
        "Monthly email quota: 68% used, 2,040 emails of 3,000 emails.",
      ].join("\n"),
      url: null,
      occurred_at: "2026-11-20T12:00:00.000Z",
      dedupe_key: "first_sync_summary:acct-row-1",
    });
  });

  it.each([
    ["no failed deploys: never says 0 failed", events("example.deploy.succeeded", 5), "5 deploys since 2026-11-18."],
    ["one deploy, and it failed: singular", events("example.deploy.failed", 1), "1 deploy since 2026-11-18 (1 failed)."],
    ["one signup: singular, and no deploy line", events("example.signup", 1), "1 signup since 2026-11-18."],
  ])("%s (boundary)", (_case, found, body) => {
    expect(build({ events: found })?.body).toBe(body);
  });

  it("returns null when the sync found no counted events and no allowance reading (boundary: empty)", () => {
    expect(build({})).toBeNull();
    expect(build({ events: events("example.domain.verified", 4) })).toBeNull();
  });

  it("reports only the allowance for an adapter that declares no categories, as GitHub and Resend do (boundary)", () => {
    const summary = buildFirstSyncSummary({
      connection,
      account,
      providerName: "Resend",
      eventTypes: [{ id: "resend.domain.verified" }],
      events: events("resend.domain.verified", 2),
      metrics: monthlyQuota,
      projectedSpend: [],
      now,
    });
    expect(summary?.body).toBe("Monthly email quota: 68% used, 2,040 emails of 3,000 emails.");
  });

  it.each([
    ["an allowance of zero", [quantity("included_allowance", "example.emails.month.limit", "Monthly email quota", 0), monthlyUsed]],
    ["an allowance with no used amount", [monthlyLimit, quantity("remaining_allowance", "example.emails.month.left", "Emails left", 960)]],
    ["a used amount in another unit", [monthlyLimit, quantity("usage", "example.emails.month.used", "Data sent", 2, "GB")]],
    ["a used amount under another key prefix", [monthlyLimit, quantity("usage", "example.other.used", "Emails used", 2040)]],
  ] as const)("says nothing about %s (boundary)", (_case, metrics) => {
    expect(build({ metrics: [...metrics] })).toBeNull();
  });

  it("lists several allowances by label, and reports a quota used past its limit as is (boundary: over 100%)", () => {
    const summary = build({
      metrics: [
        ...monthlyQuota,
        quantity("included_allowance", "example.emails.day.limit", "Daily email quota", 100),
        quantity("usage", "example.emails.day.used", "Emails used today", 125),
      ],
    });
    expect(summary?.body).toBe(
      ["Daily email quota: 125% used, 125 emails of 100 emails.", "Monthly email quota: 68% used, 2,040 emails of 3,000 emails."].join("\n"),
    );
  });

  it("reads a used amount of zero as 0% used: a reading, not a missing value (boundary: zero used)", () => {
    const summary = build({ metrics: [monthlyLimit, quantity("usage", "example.emails.month.used", "Emails used this month", 0)] });
    expect(summary?.body).toBe("Monthly email quota: 0% used, 0 emails of 3,000 emails.");
  });
});

describe("buildFirstSyncSummary with past days (#706)", () => {
  it("reads the live reading of each metric, never a past day the same sync stated", () => {
    // What the month's usage gained on each day before the sync, far over the quota.
    const past: AdapterMetric[] = Array.from({ length: 19 }, (_, index) => {
      const start = new Date(Date.UTC(2026, 10, index + 1));
      return {
        ...monthlyUsed,
        value: 9_000,
        timeframe: { type: "period", start, end: new Date(start.getTime() + 86_400_000) },
        forDate: start.toISOString().slice(0, 10),
      };
    });
    const live = build({ metrics: monthlyQuota });
    expect(live?.body).toBe("Monthly email quota: 68% used, 2,040 emails of 3,000 emails.");
    expect(build({ metrics: [...past, ...monthlyQuota] })).toEqual(live);
  });
});
