import { z } from "zod";
import { backfillFrom as backfillStart } from "./backfill";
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
  // The UTC day a past reading is for (#706): stored as that day's snapshot instead of the day it
  // was read. Stated on an account's first sync, and a finished day or a finished month on any
  // sync. The shapes it may take are checked by `validateAdapterMetrics` and documented in
  // docs/adapters.md, "Past days on the first sync".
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
   * src/lib/adapters/backfill.ts). Set only on an account's first sync: without it, only a finished
   * day or a finished month may set `forDate`, from the same 62 days before its `retrievedAt`, and
   * any other past day fails the batch.
   */
  backfillFrom?: string | undefined;
}>;

const DAY_MS = 86_400_000;

type PastDayShape = "daily_amount" | "finished_day" | "finished_month" | "point";

/**
 * Which of the four past day shapes a metric for `forDate` takes, or null for none:
 * - a daily amount, a running total's past day: what the total gained on `forDate`, over exactly
 *   that UTC day;
 * - a finished day, a reading whose live form is already one finished UTC day stored the day
 *   after (PostHog's daily signups): stated as the live reading would have been on `forDate`, so
 *   over the UTC day before it;
 * - a finished month, a running total's final reading once its UTC month has ended (GitHub's
 *   previous month, read again for late usage): stated on the month's last day, over exactly that
 *   month, as a correction of the month to date the month's last live reading stored there;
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
  const day = new Date(start);
  const monthStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1);
  const nextMonthStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1);
  // `forDate` is the month's last day, and the period is that whole month.
  if (from === monthStart && to === nextMonthStart && to === start + DAY_MS) return "finished_month";
  return null;
}

/**
 * Whether a metric is a running total, as the readers define one: a period from the first day of a
 * UTC month that was still open when it was read (a month to date).
 */
function isRunningTotal(metric: AdapterMetric): boolean {
  const { timeframe } = metric;
  const read = metric.retrievedAt.getTime();
  return (
    timeframe.type === "period" &&
    timeframe.start.getTime() % DAY_MS === 0 &&
    timeframe.start.getUTCDate() === 1 &&
    timeframe.start.getTime() <= read &&
    timeframe.end.getTime() >= read
  );
}

/** Kind plus currency or unit: what a past day must share with its key's live reading. */
function measureOf(metric: AdapterMetric): string {
  return "currency" in metric ? `${metric.kind} ${metric.currency}` : `${metric.kind} ${metric.unit}`;
}

/**
 * The key `metricKey` totals, when it is a total: `<prefix>.total` totals `<prefix>`'s parts, and
 * any other key totals the keys one segment below it (GitHub's `github.spend` and
 * `github.spend.actions`). See `breakdownParentOf`.
 */
export function breakdownTotalOf(metricKey: string): string {
  return metricKey.endsWith(".total") ? metricKey.slice(0, -".total".length) : metricKey;
}

/**
 * The key whose total supersedes `metricKey` as a breakdown, within one account, kind, and
 * currency: the key one segment up, reported as itself or as `<it>.total`. Null for a
 * `<prefix>.total` key, which nothing supersedes. The dashboard drops a breakdown beside its total
 * by this rule (`dropSupersededBreakdowns`), so nothing is counted twice.
 */
export function breakdownParentOf(metricKey: string): string | null {
  return metricKey.endsWith(".total") ? null : metricKey.slice(0, metricKey.lastIndexOf("."));
}

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * The rules a past day (`forDate`) must keep, so every reader of the history can tell it from a
 * live reading (docs/adapters.md, "Past days on the first sync"):
 * - Only a first sync states a daily amount or a point. A finished day is the reading its live form
 *   stores on `forDate`, so any sync may state one again, as a correction of that day (GitHub's
 *   daily spend, which late usage changes). On a later sync, when the batch holds a live reading of
 *   the same account and key, that reading must be a finished day of the same kind and currency or
 *   unit too: a later sync's past day replaces a stored row, and this keeps that row of its own
 *   shape, never a running total's day replaced by one day's amount.
 * - A finished month is a running total's final reading, stated on its month's last day once the
 *   month has ended, so any sync may state it, as a correction of the month to date the month's
 *   last live reading stored there (GitHub's previous month, which late usage changes). When the
 *   batch holds a live reading of the same account and key, that reading must be a running total
 *   of the same kind and currency or unit: the key's live form is a month to date, so the row a
 *   finished month replaces belongs to the same running total.
 * - It is stored on its own day (`toSnapshotRow`), so no live reading of its account and key is
 *   stored on that day, and no other past day of the batch states the same account, key, and day:
 *   either would replace the other without a word.
 * - A daily amount and a point need their key's live reading in the same batch, read on a later
 *   UTC day, which is what keeps the current value live: a past day is never the latest row.
 * - A daily amount's live reading is a running total: a period from a UTC month's first day,
 *   still open when it was read, as the readers define one, so the trends can sum its days from
 *   the month's first day.
 * - A daily amount is never a breakdown of a total the batch reports live, so the headline never
 *   adds a breakdown's past days beside its total's month to date.
 * - Nothing a past day says may raise an allowance reset event.
 */
function pastDayIssues(entries: readonly Readonly<{ index: number; metric: AdapterMetric }>[], backfillFrom: string | undefined): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const live = entries.flatMap(({ metric }) => (metric.forDate === undefined ? [metric] : []));
  const storedOn = (metric: AdapterMetric, date: string) => `${metric.externalAccountId} ${metric.metricKey} ${date}`;
  const liveDays = new Set(live.map((metric) => storedOn(metric, utcDay(metric.retrievedAt))));
  const totalOf = (metric: AdapterMetric, key: string) => `${metric.externalAccountId} ${metric.kind} ${"currency" in metric ? metric.currency : ""} ${key}`;
  const liveTotals = new Set(live.map((metric) => totalOf(metric, breakdownTotalOf(metric.metricKey))));
  const pastDays = new Set<string>();
  for (const { index, metric } of entries) {
    const { forDate } = metric;
    if (forDate === undefined) continue;
    const shape = pastDayShape(metric, forDate);
    if (backfillFrom === undefined && shape !== "finished_day" && shape !== "finished_month") {
      issues.push({ index, path: "forDate", message: "only a finished day or a finished month is stated after an account's first sync" });
      continue;
    }
    const from = backfillFrom ?? backfillStart(metric.retrievedAt);
    if (forDate < from || forDate >= utcDay(metric.retrievedAt)) {
      issues.push({ index, path: "forDate", message: `must fall from ${from} to the UTC day before retrievedAt` });
    }
    const stored = storedOn(metric, forDate);
    if (liveDays.has(stored)) {
      issues.push({ index, path: "forDate", message: "is the UTC day a live reading of the same account and key is stored on" });
    }
    if (pastDays.has(stored)) issues.push({ index, path: "forDate", message: "is stated twice for the same account and key in this batch" });
    pastDays.add(stored);
    if (metric.resetsAt !== undefined) issues.push({ index, path: "resetsAt", message: "a past day never sets resetsAt" });
    if (metric.kind === "included_allowance" || metric.kind === "remaining_allowance") {
      issues.push({ index, path: "kind", message: "an allowance is never stated for a past day" });
    }
    if (shape === null) {
      issues.push({
        index,
        path: "timeframe",
        message: "a past day must be exactly forDate's UTC day, exactly the UTC day before it, exactly the UTC month that ends with it, or a point inside it",
      });
      continue;
    }
    if (shape === "finished_day") {
      if (backfillFrom === undefined) {
        const reading = live.find((other) => other.externalAccountId === metric.externalAccountId && other.metricKey === metric.metricKey);
        if (reading !== undefined && (measureOf(reading) !== measureOf(metric) || pastDayShape(reading, utcDay(reading.retrievedAt)) !== "finished_day")) {
          issues.push({
            index,
            path: "timeframe",
            message: "after an account's first sync, a finished day's live reading must be a finished day of the same kind and currency or unit",
          });
        }
      }
      continue;
    }
    if (shape === "finished_month") {
      const reading = live.find((other) => other.externalAccountId === metric.externalAccountId && other.metricKey === metric.metricKey);
      if (reading !== undefined && (measureOf(reading) !== measureOf(metric) || !isRunningTotal(reading))) {
        issues.push({
          index,
          path: "timeframe",
          message:
            "a finished month's live reading must be a running total of the same kind and currency or unit: a period from the first day of a UTC month, still open when it was read",
        });
      }
      continue;
    }
    const counterpart = live.find(
      (other) => other.externalAccountId === metric.externalAccountId && other.metricKey === metric.metricKey && measureOf(other) === measureOf(metric),
    );
    if (counterpart === undefined) {
      issues.push({ index, path: "metricKey", message: "has no live reading of the same account, kind, and currency or unit in this batch" });
      continue;
    }
    if (forDate >= utcDay(counterpart.retrievedAt)) {
      issues.push({ index, path: "forDate", message: "must be before the UTC day its live reading was read" });
    }
    if (shape === "point") continue;
    if (!isRunningTotal(counterpart)) {
      issues.push({
        index,
        path: "timeframe",
        message: "a daily amount's live reading must be a running total: a period from the first day of a UTC month, still open when it was read",
      });
    }
    const parent = breakdownParentOf(metric.metricKey);
    if (parent !== null && liveTotals.has(totalOf(metric, parent))) {
      issues.push({ index, path: "metricKey", message: `a daily amount is never stated for a breakdown of ${parent}, which this batch reports live` });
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
