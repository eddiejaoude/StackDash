import type { z } from "zod";
import { addDecimals, toMinorUnits, type Decimal } from "@/lib/money";
import { InvalidResponseError, PermissionMissingError } from "../errors";
import type { AdapterMetric, Provenance, Timeframe } from "../metrics";
import type { OAuthContext, Secret } from "../types";
import { getJson } from "./api";
import {
  AggregatedUsageSchema,
  BillingUsageSchema,
  type AccountType,
  type AggregatedUsageItem,
  type BillingUsageItem,
} from "./schemas";

/**
 * Billing usage for one organization or personal account, per docs/providers/github.md
 * ("Billing usage", "AI credits", "Premium requests", "Personal account equivalents").
 *
 * Money rule: GitHub returns USD amounts as JSON numbers with sub-cent precision. They are parsed
 * to exact decimals, summed at full precision per metric, and rounded once with `toMinorUnits`.
 */

// No currency field is returned; USD is the page's inference from GitHub's billing docs.
export const CURRENCY = "USD";
// Late usage for the previous month is still picked up during the first days of a new month, and
// stated on that month's last day (`collectBilling`).
const PREVIOUS_MONTH_GRACE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SLUG_LENGTH = 40;
const MAX_UNIT_LENGTH = 32;
const MAX_NAME_LENGTH = 40;

export type BillingTarget = Readonly<{
  accountType: AccountType;
  login: string;
  // Installation token for organizations, the user access token for personal accounts.
  token: Secret;
  externalAccountId: string;
}>;

export type BillingResult = {
  metrics: AdapterMetric[];
  partialErrors: PermissionMissingError[];
};

type Month = Readonly<{ year: number; month: number }>;

type Endpoint = Readonly<{ path: string; template: string }>;

function endpointsFor(target: BillingTarget) {
  const [base, template] =
    target.accountType === "Organization"
      ? [`/organizations/${encodeURIComponent(target.login)}/settings/billing`, "/organizations/{org}/settings/billing"]
      : [`/users/${encodeURIComponent(target.login)}/settings/billing`, "/users/{username}/settings/billing"];
  const endpoint = (suffix: string): Endpoint => ({ path: `${base}${suffix}`, template: `${template}${suffix}` });
  return {
    usage: endpoint("/usage"),
    summary: endpoint("/usage/summary"),
    aiCredit: endpoint("/ai_credit/usage"),
    premiumRequest: endpoint("/premium_request/usage"),
  };
}

export function monthsToSync(now: Date): Month[] {
  const current = { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
  if (now.getUTCDate() > PREVIOUS_MONTH_GRACE_DAYS) return [current];
  const previous =
    current.month === 1 ? { year: current.year - 1, month: 12 } : { year: current.year, month: current.month - 1 };
  return [previous, current];
}

/** Every month from the one `from` (a UTC date, `YYYY-MM-DD`) falls in to the one `now` falls in, oldest first. */
function monthsFrom(from: string, now: Date): Month[] {
  const months: Month[] = [];
  const last = now.getUTCFullYear() * 12 + now.getUTCMonth();
  for (let index = Number(from.slice(0, 4)) * 12 + Number(from.slice(5, 7)) - 1; index <= last; index += 1) {
    months.push({ year: Math.floor(index / 12), month: (index % 12) + 1 });
  }
  return months;
}

function monthTimeframe({ year, month }: Month): Timeframe {
  return {
    type: "period",
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 1)),
  };
}

/** The UTC date (`YYYY-MM-DD`) of `month`'s last day. */
function lastDayOf({ year, month }: Month): string {
  return new Date(Date.UTC(year, month, 1) - DAY_MS).toISOString().slice(0, 10);
}

/** Lowercase key segment: `Actions Linux` and `actions_linux` both become `actions_linux`. */
function slug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_SLUG_LENGTH);
  return cleaned.length === 0 ? "unknown" : cleaned;
}

/** Metric units must start with a letter and use a narrow alphabet; `unitType` is free text. */
function metricUnit(unitType: string): string {
  const cleaned = unitType
    .toLowerCase()
    .replace(/[^a-z0-9_/-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, MAX_UNIT_LENGTH);
  return cleaned.length === 0 ? "units" : cleaned;
}

function displayName(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > MAX_NAME_LENGTH ? `${trimmed.slice(0, MAX_NAME_LENGTH - 1)}…` : trimmed;
}

type MetricName = Readonly<{ metricKey: string; label: string }>;

/**
 * The billing metric vocabulary: one key and label per product, SKU, unit, and day. Exported for
 * the local simulator (#131), so its keys cannot drift from the ones synced here.
 */
export const billingMetricNames = {
  spend: (product: string): MetricName => ({
    metricKey: `github.spend.${slug(product)}`,
    label: `GitHub ${displayName(product)} spend`,
  }),
  skuSpend: (product: string, sku: string): MetricName => ({
    metricKey: `github.spend.${slug(product)}.${slug(sku)}`,
    label: `GitHub ${displayName(product)} spend (${displayName(sku)})`,
  }),
  usage: (product: string, unitType: string): MetricName & Readonly<{ unit: string }> => {
    const unit = metricUnit(unitType);
    return {
      metricKey: `github.usage.${slug(product)}.${slug(unit)}`,
      label: `GitHub ${displayName(product)} usage (${unit})`,
      unit,
    };
  },
  dailySpend: (product: string): MetricName => ({
    metricKey: `github.daily_spend.${slug(product)}`,
    label: `GitHub ${displayName(product)} daily spend`,
  }),
};

type Group = { label: string; values: Decimal[] };

function addTo(groups: Map<string, Group>, key: string, label: string, value: Decimal): void {
  const group = groups.get(key);
  if (group === undefined) groups.set(key, { label, values: [value] });
  else group.values.push(value);
}

type MetricBase = {
  externalAccountId: string;
  retrievedAt: Date;
  forDate?: string;
  provenance: Provenance;
  timeframe: Timeframe;
};

/** When a metric was read, and the past UTC day it is stored on when that is not the day it was read. */
type Reading = Readonly<{ retrievedAt: Date; forDate?: string }>;

class MetricCollector {
  readonly metrics: AdapterMetric[] = [];

  constructor(
    private readonly ctx: OAuthContext,
    private readonly target: BillingTarget,
  ) {}

  base(endpoint: Endpoint, timeframe: Timeframe, reading: Reading): MetricBase {
    return {
      externalAccountId: this.target.externalAccountId,
      ...reading,
      provenance: { source: "provider_api", endpoint: endpoint.template },
      timeframe,
    };
  }

  /**
   * Rounds each group's exact sum once. Credits and adjustments are netted into the total. Returns
   * the keys it stated: a group whose net is a credit is logged and left out.
   */
  spend(groups: Map<string, Group>, endpoint: Endpoint, timeframe: Timeframe, reading: Reading): string[] {
    const stated: string[] = [];
    for (const [metricKey, group] of groups) {
      const amountMinor = toMinorUnits(addDecimals(group.values), CURRENCY);
      if (amountMinor < 0) {
        // Spend cannot be below zero in the metric model; a net credit is reported, not stored.
        this.ctx.logger.warn("github.billing.negative_net_spend", {
          metricKey,
          endpoint: endpoint.template,
          ...(reading.forDate === undefined ? {} : { forDate: reading.forDate }),
        });
        continue;
      }
      this.metrics.push({
        ...this.base(endpoint, timeframe, reading),
        kind: "verified_spend",
        metricKey,
        label: group.label,
        amountMinor,
        currency: CURRENCY,
      });
      stated.push(metricKey);
    }
    return stated;
  }

  usage(groups: Map<string, Group & { unit: string }>, endpoint: Endpoint, timeframe: Timeframe, reading: Reading): void {
    for (const [metricKey, group] of groups) {
      const total = addDecimals(group.values);
      const value = Number(`${total.coefficient}e-${total.scale}`);
      if (value < 0) continue;
      this.metrics.push({
        ...this.base(endpoint, timeframe, reading),
        kind: "usage",
        metricKey,
        label: group.label,
        value,
        unit: group.unit,
      });
    }
  }
}

function addUsageTo(
  groups: Map<string, Group & { unit: string }>,
  key: string,
  label: string,
  unit: string,
  value: Decimal,
): void {
  const group = groups.get(key);
  if (group === undefined) groups.set(key, { label, unit, values: [value] });
  else group.values.push(value);
}

/**
 * Copilot is reported from the AI credit endpoints, so its summary and `/usage` rows are skipped to
 * avoid counting it twice. Product strings are in the page's Unverified list.
 */
function isCopilot(product: string): boolean {
  return /^copilot/i.test(product.trim());
}

/**
 * The month's total per product, read as `reading` says, for each product key `include` accepts.
 * Returns the keys it stated.
 */
function collectProductTotals(
  collector: MetricCollector,
  items: readonly AggregatedUsageItem[],
  endpoint: Endpoint,
  month: Month,
  reading: Reading,
  include: (metricKey: string) => boolean,
): ReadonlySet<string> {
  const spend = new Map<string, Group>();
  for (const item of items) {
    if (isCopilot(item.product)) continue;
    const name = billingMetricNames.spend(item.product);
    if (include(name.metricKey)) addTo(spend, name.metricKey, name.label, item.netAmount);
  }
  return new Set(collector.spend(spend, endpoint, monthTimeframe(month), reading));
}

/** The month's spend per SKU and its usage per product and unit, all read as `reading` says. */
function collectBreakdowns(collector: MetricCollector, items: readonly AggregatedUsageItem[], endpoint: Endpoint, month: Month, reading: Reading): void {
  const spend = new Map<string, Group>();
  const usage = new Map<string, Group & { unit: string }>();
  for (const item of items) {
    if (isCopilot(item.product)) continue;
    const skuName = billingMetricNames.skuSpend(item.product, item.sku);
    const usageName = billingMetricNames.usage(item.product, item.unitType);
    addTo(spend, skuName.metricKey, skuName.label, item.netAmount);
    addUsageTo(usage, usageName.metricKey, usageName.label, usageName.unit, item.grossQuantity);
  }
  collector.spend(spend, endpoint, monthTimeframe(month), reading);
  collector.usage(usage, endpoint, monthTimeframe(month), reading);
}

/**
 * `/usage` items summed per UTC day (`date`) and product, under the product's daily spend metric
 * name. Exact sums: `MetricCollector.spend` rounds each day's product once.
 */
function spendPerDay(items: readonly BillingUsageItem[]): Map<string, Map<string, Group>> {
  const byDay = new Map<string, Map<string, Group>>();
  for (const item of items) {
    const day = byDay.get(item.date) ?? new Map<string, Group>();
    byDay.set(item.date, day);
    const name = billingMetricNames.dailySpend(item.product);
    addTo(day, name.metricKey, name.label, item.netAmount);
  }
  return byDay;
}

/**
 * Daily spend per product, one row per UTC day. A day has ended once the next UTC day starts, so it
 * is a finished day (docs/adapters.md, "Past days on the first sync"): stored the day after, over
 * that day. Yesterday is the live reading. GitHub can still add late usage to a finished day, so
 * every earlier day of the months read is stated again on every sync, with `forDate` the day after
 * it: each day keeps its own row, and late usage replaces that row. Today is still running, so it is
 * first stored tomorrow. That `date` is a UTC day is an assumption (the page's Unverified list).
 */
function collectDaily(collector: MetricCollector, items: readonly BillingUsageItem[], endpoint: Endpoint, retrievedAt: Date): void {
  // One instant for every day, so the day each is stored on is decided against the day it is read
  // on, even when the sync crosses 00:00 UTC.
  const today = retrievedAt.toISOString().slice(0, 10);
  for (const [date, groups] of spendPerDay(items)) {
    const start = Date.parse(`${date}T00:00:00Z`);
    const storedOn = new Date(start + DAY_MS).toISOString().slice(0, 10);
    if (storedOn > today) continue;
    const timeframe: Timeframe = { type: "period", start: new Date(start), end: new Date(start + DAY_MS) };
    collector.spend(groups, endpoint, timeframe, storedOn === today ? { retrievedAt } : { retrievedAt, forDate: storedOn });
  }
}

/** A month's summary as it was read. */
type Summary = Readonly<{
  month: Month;
  items: readonly AggregatedUsageItem[];
  retrievedAt: Date;
}>;

/** This month's summary, as `collectPastDays` reads it: the running totals its past days belong to. */
type MonthToDate = Summary &
  Readonly<{
    /** The product keys whose month to date `collectProductTotals` stated. */
    stated: ReadonlySet<string>;
  }>;

/** One month's `/usage` line items, kept as GitHub answered them: each month is read once and never copied. */
type UsageMonth = Readonly<{ month: Month; items: readonly BillingUsageItem[] }>;

/** `YYYY-MM`, the prefix of every UTC date in `month`. */
function monthPrefix({ year, month }: Month): string {
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** A product's daily amount: the key of its month to date, labeled as one day of it. */
function pastDayName(product: string): MetricName {
  const name = billingMetricNames.spend(product);
  return { metricKey: name.metricKey, label: `${name.label} for one day` };
}

/**
 * An account's first sync (`backfillFrom`): what each product's month to date gained on each UTC
 * day from `backfillFrom` to the day before it was read, as daily amounts of `github.spend.<product>`
 * (docs/adapters.md, "Past days on the first sync"). A day's amount is its `/usage` line items of
 * that product summed exactly and rounded once, as the month to date is; a day whose net is a
 * credit is logged and left out, so a window holding it is unavailable, never smaller. Every day
 * is decided against the day the month to date was read and carries its `retrievedAt`, so a sync
 * that crosses 00:00 UTC never states a past day on its running total's own day.
 *
 * Each daily amount needs its running total in the batch. A product with days and no row in this
 * month's summary gets a live month to date of 0, which is true: nothing was billed for it this
 * month. A product whose month is a net credit has no month to date (`MetricCollector.spend`), so
 * its days are left out and logged.
 *
 * A day without a line item of a product that has a running total is still a day: it is stated
 * as 0, so the headline sees every day of the month covered (as Stripe's and Vercel's past days
 * are). Zero is true only where GitHub answered, so a day of a month whose `/usage` was refused
 * has no daily amount at all.
 *
 * Copilot has no days: its month to date comes from the AI credit report, which has none, and
 * whether `/usage` matches that report is unverified (the page's Unverified list). This month's
 * Copilot is held by its month to date, which spans every day since the 1st, so no window of
 * this month can leave it out. A day before this month that Copilot billed would be stored with
 * every product but Copilot, and a comparison with it would move by Copilot's spend alone. So when
 * a Copilot `/usage` line item with a net amount falls from `backfillFrom` to the end of last
 * month, no daily amount is stated, and the account compares once its own syncs reach back far
 * enough, as before past days.
 */
function collectPastDays(
  collector: MetricCollector,
  logger: OAuthContext["logger"],
  usageMonths: readonly UsageMonth[],
  usageEndpoint: Endpoint,
  summaryEndpoint: Endpoint,
  backfillFrom: string,
  monthToDate: MonthToDate,
): void {
  const monthStart = `${monthPrefix(monthToDate.month)}-01`;
  const billedCopilotBefore = usageMonths.some(({ items }) =>
    items.some((item) => isCopilot(item.product) && item.date >= backfillFrom && item.date < monthStart && item.netAmount.coefficient !== 0n),
  );
  if (billedCopilotBefore) {
    logger.warn("github.billing.past_days_skipped_for_copilot", { backfillFrom });
    return;
  }
  const { retrievedAt } = monthToDate;
  const readOn = retrievedAt.toISOString().slice(0, 10);

  // The label of one day of each product with a running total in this batch: a month to date this
  // month's summary stated, or the live 0 in `zero`.
  const dayLabels = new Map<string, string>();
  const inSummary = new Set<string>();
  for (const item of monthToDate.items) {
    if (isCopilot(item.product)) continue;
    const name = pastDayName(item.product);
    inSummary.add(name.metricKey);
    if (monthToDate.stated.has(name.metricKey)) dayLabels.set(name.metricKey, name.label);
  }
  const zero = new Map<string, Group>();
  const withoutTotal = new Set<string>();
  const byDay = new Map<string, Map<string, Group>>();
  for (const { items } of usageMonths) {
    for (const item of items) {
      if (isCopilot(item.product) || item.date < backfillFrom || item.date >= readOn) continue;
      const name = pastDayName(item.product);
      if (!inSummary.has(name.metricKey)) {
        if (!zero.has(name.metricKey)) zero.set(name.metricKey, { label: billingMetricNames.spend(item.product).label, values: [] });
        dayLabels.set(name.metricKey, name.label);
      } else if (!monthToDate.stated.has(name.metricKey)) {
        withoutTotal.add(name.metricKey);
        continue;
      }
      const day = byDay.get(item.date) ?? new Map<string, Group>();
      byDay.set(item.date, day);
      addTo(day, name.metricKey, name.label, item.netAmount);
    }
  }
  for (const metricKey of withoutTotal) logger.warn("github.billing.past_days_without_month_to_date", { metricKey });

  const answered = new Set(usageMonths.map(({ month }) => monthPrefix(month)));
  const endMs = Date.parse(`${readOn}T00:00:00Z`);
  for (let startMs = Date.parse(`${backfillFrom}T00:00:00Z`); startMs < endMs; startMs += DAY_MS) {
    const date = new Date(startMs).toISOString().slice(0, 10);
    if (!answered.has(date.slice(0, 7))) continue;
    const billed = byDay.get(date);
    const groups = new Map<string, Group>();
    for (const [metricKey, label] of dayLabels) groups.set(metricKey, billed?.get(metricKey) ?? { label, values: [] });
    const timeframe: Timeframe = { type: "period", start: new Date(startMs), end: new Date(startMs + DAY_MS) };
    collector.spend(groups, usageEndpoint, timeframe, { retrievedAt, forDate: date });
  }
  collector.spend(zero, summaryEndpoint, monthTimeframe(monthToDate.month), { retrievedAt });
}

function collectCopilot(collector: MetricCollector, items: readonly AggregatedUsageItem[], endpoint: Endpoint, month: Month, reading: Reading): void {
  const spend = new Map<string, Group>();
  const usage = new Map<string, Group & { unit: string }>();
  for (const item of items) {
    const spendName = billingMetricNames.spend("Copilot");
    const usageName = billingMetricNames.usage("Copilot", item.unitType);
    addTo(spend, spendName.metricKey, spendName.label, item.netAmount);
    addUsageTo(usage, usageName.metricKey, usageName.label, usageName.unit, item.grossQuantity);
  }
  collector.spend(spend, endpoint, monthTimeframe(month), reading);
  collector.usage(usage, endpoint, monthTimeframe(month), reading);
}

/**
 * Billing endpoints answer for accounts that cannot use them (no enhanced billing platform, a
 * missing permission) with 403, or with 400 or 404 (exact code is in the page's Unverified list).
 * Those become partial errors so stars and forks are still collected. 401, 429, 5xx, timeouts,
 * and schema drift propagate and fail the sync.
 */
async function optional<T>(
  read: () => Promise<T>,
  endpoint: Endpoint,
  permission: string,
): Promise<{ ok: true; value: T } | { ok: false; error: PermissionMissingError }> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    if (
      !(error instanceof PermissionMissingError) &&
      !(error instanceof InvalidResponseError && (error.status === 400 || error.status === 404))
    ) {
      throw error;
    }
    return {
      ok: false,
      error: new PermissionMissingError(
        `GitHub billing data from ${endpoint.template} is unavailable: it needs ${permission} and the enhanced billing platform`,
        [permission],
        { cause: error, ...(error.status === undefined ? {} : { status: error.status }), endpoint: endpoint.template },
      ),
    };
  }
}

/**
 * Every billing read of one sync. `backfillFrom` is set on an account's first sync only
 * (`SyncInput.backfillFrom`): `/usage` is then also read for every month back to the one it falls
 * in, each month once, and `collectPastDays` states the days before today from it. The summary,
 * AI credit, and premium request reads cover the months `monthsToSync` gives either way.
 *
 * The previous month, read again in a month's first 3 days for late usage, has ended, so what a
 * sync reads for it is its final reading: each of its summary and Copilot metrics is a finished
 * month, stated on the month's last day (docs/adapters.md, "Past days on the first sync"). It
 * never shares a key and a day with this month's readings, of which storage would keep one, and
 * it replaces the row of that day the month's last sync stored, so late usage reaches the month.
 * Whether a reading is live or final is decided by when it was read, not by when the sync began:
 * a sync that begins on a month's last day and reads its summary after 00:00 UTC has no month to
 * date of it, so it reads that month as finished and the new month as this month, as a sync begun
 * after 00:00 does (#751).
 */
export async function collectBilling(ctx: OAuthContext, target: BillingTarget, backfillFrom?: string): Promise<BillingResult> {
  const endpoints = endpointsFor(target);
  // Organization billing needs Organization Administration read; personal billing needs Account Plan read.
  const permission = target.accountType === "Organization" ? "organization_administration:read" : "plan:read";
  const collector = new MetricCollector(ctx, target);
  // One partial error per endpoint, however many months were read.
  const partialErrors = new Map<string, PermissionMissingError>();
  const read = <T>(endpoint: Endpoint, schema: z.ZodType<T>, month: Month) =>
    optional(
      () => getJson(ctx, endpoint.path, target.token, schema, { year: String(month.year), month: String(month.month) }),
      endpoint,
      permission,
    );

  const now = ctx.now();
  const synced = monthsToSync(now);
  const months = backfillFrom === undefined ? [...synced] : monthsFrom(backfillFrom, now);
  const usageMonths: UsageMonth[] = [];
  let monthToDate: MonthToDate | undefined;
  // The previous month's summary (a month's first 3 days): its product totals are stated once a
  // first sync's daily amounts are known, below.
  let previousMonth: Readonly<{ month: Month; items: readonly AggregatedUsageItem[]; reading: Reading }> | undefined;
  // A month appended below is read by this same loop, after the months before it.
  for (const month of months) {
    const isSynced = synced.some((other) => other.year === month.year && other.month === month.month);
    const end = new Date(Date.UTC(month.year, month.month, 1));
    // A reading taken once its month has ended is a finished month, stated on the month's last day:
    // the previous month's, and the month the sync began in when it reads it after its end.
    const readingAt = (retrievedAt: Date): Reading => (retrievedAt < end ? { retrievedAt } : { retrievedAt, forDate: lastDayOf(month) });
    if (isSynced) {
      const summary = await read(endpoints.summary, AggregatedUsageSchema, month);
      const reading = readingAt(ctx.now());
      if (reading.forDate !== undefined && month.year === now.getUTCFullYear() && month.month === now.getUTCMonth() + 1) {
        // The month the sync began in ended before its summary was read, so this month is the next
        // one: its month to date holds the days before it, as on a sync begun after 00:00 UTC.
        const next = { year: end.getUTCFullYear(), month: end.getUTCMonth() + 1 };
        synced.push(next);
        months.push(next);
      }
      if (summary.ok) {
        const { usageItems } = summary.value;
        collectBreakdowns(collector, usageItems, endpoints.summary, month, reading);
        if (reading.forDate === undefined) {
          const stated = collectProductTotals(collector, usageItems, endpoints.summary, month, reading, () => true);
          monthToDate = { month, items: usageItems, retrievedAt: reading.retrievedAt, stated };
        } else {
          previousMonth = { month, items: usageItems, reading };
        }
      } else {
        partialErrors.set(endpoints.summary.template, summary.error);
      }
    }

    const daily = await read(endpoints.usage, BillingUsageSchema, month);
    if (daily.ok) {
      if (isSynced) collectDaily(collector, daily.value.usageItems, endpoints.usage, ctx.now());
      if (backfillFrom !== undefined) usageMonths.push({ month, items: daily.value.usageItems });
    } else if (isSynced) {
      partialErrors.set(endpoints.usage.template, daily.error);
    } else {
      // This month's reads already report a missing permission. An earlier month GitHub refuses
      // (an account that joined the enhanced billing platform since) leaves its days unavailable.
      ctx.logger.warn("github.billing.past_month_unavailable", {
        endpoint: endpoints.usage.template,
        year: month.year,
        month: month.month,
        ...(daily.error.status === undefined ? {} : { status: daily.error.status }),
      });
    }
    if (!isSynced) continue;

    // Copilot is billed in AI credits since 2026-06-01; premium requests are the legacy fallback
    // for earlier months and for accounts that still have premium request rows.
    const aiCredit = await read(endpoints.aiCredit, AggregatedUsageSchema, month);
    if (aiCredit.ok && aiCredit.value.usageItems.length > 0) {
      collectCopilot(collector, aiCredit.value.usageItems, endpoints.aiCredit, month, readingAt(ctx.now()));
      continue;
    }
    const premium = await read(endpoints.premiumRequest, AggregatedUsageSchema, month);
    if (premium.ok) {
      collectCopilot(collector, premium.value.usageItems, endpoints.premiumRequest, month, readingAt(ctx.now()));
      if (premium.value.usageItems.length > 0) continue;
    } else {
      partialErrors.set(endpoints.premiumRequest.template, premium.error);
    }
    if (!aiCredit.ok) partialErrors.set(endpoints.aiCredit.template, aiCredit.error);
  }

  // Without this month's summary there is no running total for the days to belong to.
  if (backfillFrom !== undefined && monthToDate !== undefined) {
    collectPastDays(collector, ctx.logger, usageMonths, endpoints.usage, endpoints.summary, backfillFrom, monthToDate);
  }
  // A batch holds one row per key and day. On a first sync, a product's daily amount of the
  // previous month's last day already holds that day, so its final total is left out there. A
  // later sync in the month's first 3 days states it, and it replaces that daily amount: the
  // readers net the month's final reading against the daily amounts before it.
  if (previousMonth !== undefined) {
    const { items, month, reading } = previousMonth;
    const lastDay = lastDayOf(month);
    const held = new Set(collector.metrics.flatMap((metric) => (metric.forDate === lastDay ? [metric.metricKey] : [])));
    collectProductTotals(collector, items, endpoints.summary, month, reading, (metricKey) => !held.has(metricKey));
  }

  return { metrics: collector.metrics, partialErrors: [...partialErrors.values()] };
}
