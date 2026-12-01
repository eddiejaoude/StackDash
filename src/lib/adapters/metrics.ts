import { z } from "zod";
import {
  AdapterScopedKeySchema,
  issuesFromZod,
  type BatchValidation,
  type ValidationIssue,
} from "./types";

/**
 * Normalized metric model. The zod schemas are the single source of truth;
 * every type below is inferred from them.
 */

export const CurrencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, "must be an ISO 4217 code of three uppercase letters");

// z.int() only accepts safe integers, so a float or an overflowed amount fails here.
const nonNegativeMoneyShape = {
  amountMinor: z.int().nonnegative(),
  currency: CurrencySchema,
};

// Revenue nets refunds and a credit balance can be owed, so both may go below zero.
const signedMoneyShape = {
  amountMinor: z.int(),
  currency: CurrencySchema,
};

// Exported so an adapter that maps a provider's unit can test it against the same rule.
export const UnitSchema = z
  .string()
  .max(32)
  .regex(/^[A-Za-z][A-Za-z0-9_/-]*(?: [A-Za-z0-9_/-]+)*$/, "must be a unit like emails, minutes, GB");

const quantityShape = {
  // z.number() already rejects NaN and Infinity.
  value: z.number().nonnegative(),
  unit: UnitSchema,
};

export const TimeframeSchema = z.discriminatedUnion("type", [
  z
    .strictObject({ type: z.literal("period"), start: z.date(), end: z.date() })
    .refine((period) => period.end.getTime() > period.start.getTime(), {
      message: "period end must be after start",
      path: ["end"],
    }),
  z.strictObject({ type: z.literal("point"), at: z.date() }),
]);

export const ProvenanceSchema = z.strictObject({
  source: z.enum(["provider_api", "derived"]),
  endpoint: z.string().min(1).optional(),
  pricingSource: z.string().trim().min(1).optional(),
});

// An estimate is calculated by StackDash, so it is always derived and must name its price list.
const EstimatedProvenanceSchema = z.strictObject({
  source: z.literal("derived"),
  endpoint: z.string().min(1).optional(),
  pricingSource: z.string().trim().min(1),
});

const baseShape = {
  metricKey: AdapterScopedKeySchema,
  label: z.string().trim().min(1).max(120),
  timeframe: TimeframeSchema,
  externalAccountId: z.string().min(1),
  retrievedAt: z.date(),
  provenance: ProvenanceSchema,
  resetsAt: z.date().optional(),
  // The UTC day a past reading is for, stated only on an account's first sync (#706): stored as
  // that day's snapshot instead of the day it was read. The shapes it may take are checked by
  // `validateAdapterMetrics` and documented in docs/adapters.md, "Past days on the first sync".
  forDate: z.iso.date().optional(),
};

const VerifiedSpendSchema = z.strictObject({
  ...baseShape,
  ...nonNegativeMoneyShape,
  kind: z.literal("verified_spend"),
});

const EstimatedSpendSchema = z.strictObject({
  ...baseShape,
  ...nonNegativeMoneyShape,
  kind: z.literal("estimated_spend"),
  provenance: EstimatedProvenanceSchema,
});

const IncludedAllowanceSchema = z.strictObject({
  ...baseShape,
  ...quantityShape,
  kind: z.literal("included_allowance"),
});

const RemainingAllowanceSchema = z.strictObject({
  ...baseShape,
  ...quantityShape,
  kind: z.literal("remaining_allowance"),
});

const UsageSchema = z.strictObject({
  ...baseShape,
  ...quantityShape,
  kind: z.literal("usage"),
});

const CreditBalanceSchema = z.strictObject({
  ...baseShape,
  ...signedMoneyShape,
  kind: z.literal("credit_balance"),
});

const RevenueSchema = z.strictObject({
  ...baseShape,
  ...signedMoneyShape,
  kind: z.literal("revenue"),
});

// A run rate at a point in time (Polar MRR and ARR), not money earned in a period. Its own kind so
// it can never be summed into revenue or spend, which the dashboard selects by kind (#114).
const RecurringRevenueSchema = z.strictObject({
  ...baseShape,
  ...nonNegativeMoneyShape,
  kind: z.literal("recurring_revenue"),
});

// Set by a user in StackDash. Part of the model so budgets compare against spend, never adapter output.
const BudgetSchema = z.strictObject({
  ...baseShape,
  ...nonNegativeMoneyShape,
  kind: z.literal("budget"),
});

const adapterMetricSchemas = [
  VerifiedSpendSchema,
  EstimatedSpendSchema,
  IncludedAllowanceSchema,
  RemainingAllowanceSchema,
  UsageSchema,
  CreditBalanceSchema,
  RevenueSchema,
  RecurringRevenueSchema,
] as const;

export const MetricSchema = z.discriminatedUnion("kind", [...adapterMetricSchemas, BudgetSchema]);
export const AdapterMetricSchema = z.discriminatedUnion("kind", adapterMetricSchemas);

export type Metric = z.infer<typeof MetricSchema>;
export type AdapterMetric = z.infer<typeof AdapterMetricSchema>;
export type MetricKind = Metric["kind"];
export type Timeframe = z.infer<typeof TimeframeSchema>;
export type Provenance = z.infer<typeof ProvenanceSchema>;

export type MetricValidationOptions = Readonly<{
  /**
   * The first UTC date (`YYYY-MM-DD`) a past day may be stated for (`backfillFrom`,
   * src/lib/adapters/backfill.ts). Set only on an account's first sync: without it, a metric with
   * `forDate` fails the batch.
   */
  backfillFrom?: string | undefined;
}>;

const DAY_MS = 86_400_000;

type PastDayShape = "daily_amount" | "finished_day" | "point";

/**
 * Which of the three past day shapes a metric for `forDate` takes, or null for none:
 * - a daily amount, a running total's past day: what the total gained on `forDate`, over exactly
 *   that UTC day;
 * - a finished day, a reading whose live form is already one finished UTC day stored the day
 *   after (PostHog's daily signups): stated as the live reading would have been on `forDate`, so
 *   over the UTC day before it;
 * - a point, a gauge read at an instant inside `forDate` (a star count).
 */
function pastDayShape(metric: AdapterMetric, forDate: string): PastDayShape | null {
  const start = Date.parse(`${forDate}T00:00:00.000Z`);
  const { timeframe } = metric;
  if (timeframe.type === "point") {
    const at = timeframe.at.getTime();
    return at >= start && at < start + DAY_MS ? "point" : null;
  }
  const from = timeframe.start.getTime();
  const to = timeframe.end.getTime();
  if (from === start && to === start + DAY_MS) return "daily_amount";
  if (from === start - DAY_MS && to === start) return "finished_day";
  return null;
}

/** Kind plus currency or unit: what a past day must share with its key's live reading. */
function measureOf(metric: AdapterMetric): string {
  return "currency" in metric ? `${metric.kind} ${metric.currency}` : `${metric.kind} ${metric.unit}`;
}

/**
 * The rules a past day (`forDate`) must keep, so every reader of the history can tell it from a
 * live reading (docs/adapters.md, "Past days on the first sync"). A daily amount and a point need
 * their key's live reading in the same batch, which is what keeps the current value live: a past
 * day is never the latest row. A daily amount's running total starts on a UTC month's first day,
 * where the trends sum its days from. Nothing a past day says may raise an allowance reset event.
 */
function pastDayIssues(entries: readonly Readonly<{ index: number; metric: AdapterMetric }>[], backfillFrom: string | undefined): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const live = entries.flatMap(({ metric }) => (metric.forDate === undefined ? [metric] : []));
  for (const { index, metric } of entries) {
    const { forDate } = metric;
    if (forDate === undefined) continue;
    if (backfillFrom === undefined) {
      issues.push({ index, path: "forDate", message: "a past day is stated only on an account's first sync" });
      continue;
    }
    if (forDate < backfillFrom || forDate >= metric.retrievedAt.toISOString().slice(0, 10)) {
      issues.push({ index, path: "forDate", message: `must fall from ${backfillFrom} to the UTC day before retrievedAt` });
    }
    if (metric.resetsAt !== undefined) issues.push({ index, path: "resetsAt", message: "a past day never sets resetsAt" });
    if (metric.kind === "included_allowance" || metric.kind === "remaining_allowance") {
      issues.push({ index, path: "kind", message: "an allowance is never stated for a past day" });
    }
    const shape = pastDayShape(metric, forDate);
    if (shape === null) {
      issues.push({
        index,
        path: "timeframe",
        message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, or a point inside it",
      });
      continue;
    }
    if (shape === "finished_day") continue;
    const counterpart = live.find((other) => other.metricKey === metric.metricKey && measureOf(other) === measureOf(metric));
    if (counterpart === undefined) {
      issues.push({ index, path: "metricKey", message: "has no live reading of the same kind and currency or unit in this batch" });
      continue;
    }
    const total = counterpart.timeframe;
    if (shape === "daily_amount" && !(total.type === "period" && total.start.getTime() % DAY_MS === 0 && total.start.getUTCDate() === 1)) {
      issues.push({ index, path: "timeframe", message: "a daily amount's live running total must start on the first day of a UTC month" });
    }
  }
  return issues;
}

/**
 * Gate between an adapter's `sync` output and storage. All or nothing: a
 * batch with one malformed metric points at an adapter bug, and storing the
 * rest would show a dashboard that looks complete but is not.
 * `providerId` is the adapter's id, registered or not (`ProviderAdapter`), so
 * the contract harness applies the same gate to an adapter before it is registered.
 */
export function validateAdapterMetrics(
  providerId: string,
  candidates: readonly unknown[],
  options: MetricValidationOptions = {},
): BatchValidation<AdapterMetric> {
  const entries: { index: number; metric: AdapterMetric }[] = [];
  const issues: ValidationIssue[] = [];
  const keyPrefix = `${providerId}.`;

  candidates.forEach((candidate, index) => {
    // Checked before parsing so a budget is reported as a budget, not as a generic shape error.
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      "kind" in candidate &&
      candidate.kind === "budget"
    ) {
      issues.push({ index, path: "kind", message: "budget is set in StackDash and never comes from a provider" });
      return;
    }
    const parsed = AdapterMetricSchema.safeParse(candidate);
    if (!parsed.success) {
      issues.push(...issuesFromZod(index, parsed.error));
      return;
    }
    if (!parsed.data.metricKey.startsWith(keyPrefix)) {
      issues.push({ index, path: "metricKey", message: `must start with ${keyPrefix}` });
      return;
    }
    entries.push({ index, metric: parsed.data });
  });
  issues.push(...pastDayIssues(entries, options.backfillFrom));

  return issues.length === 0 ? { ok: true, items: entries.map(({ metric }) => metric) } : { ok: false, issues };
}
