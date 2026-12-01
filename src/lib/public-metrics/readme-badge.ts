import { badgeContent, renderBadgeSvg } from "./badge";
import type { MetricProvenance, MetricUnit, PublicMetricId, PublishedMetricDelay, PublishedMetricRounding } from "./definitions";
import { publishedValue } from "./display";
import type { ComputedMetric, MetricValue } from "./engine";
import type { ShareSource } from "./share";

/*
 * The one-step README badge (#705, plan step 11 of #411): which metric the setup checklist's badge
 * step offers, and what its preview shows before anything is public. Client-safe like `display.ts`
 * (`display.test.ts` walks the imports): the preview form re-rounds and redraws the badge in the
 * browser as the owner changes the rounding or the timing, with the same functions the badge route
 * uses, so the preview is the badge.
 */

/**
 * The metrics the step offers, in the order it prefers them (decision B on #705): a GitHub star
 * count, then deployments of every deployment provider, then Supabase signups, then Resend emails,
 * so a workspace without GitHub still gets a badge.
 */
export const README_BADGE_METRICS = [
  "github-stars",
  "vercel-deployments-30d",
  "supabase-signups-30d",
  "resend-emails-month",
] as const satisfies readonly PublicMetricId[];

export type ReadmeBadgeMetricId = (typeof README_BADGE_METRICS)[number];

/**
 * The metric the step preselects: the first of README_BADGE_METRICS whose value is available, zero
 * included, or null when none can show. `computed` holds each metric once, at the same moment.
 */
export function chooseReadmeBadgeMetric(computed: readonly ComputedMetric[]): ComputedMetric | null {
  for (const id of README_BADGE_METRICS) {
    const metric = computed.find((candidate) => candidate.metricId === id);
    if (metric?.result.status === "available") return metric;
  }
  return null;
}

/** One metric the preview offers: what it is, and its exact value now and 7 days ago. */
export type ReadmeBadgeChoice = Readonly<{
  metricId: ReadmeBadgeMetricId;
  label: string;
  unit: MetricUnit;
  provenance: MetricProvenance;
  /** Exact, as the engine computed it at each delay; the preview rounds it. */
  values: Readonly<Record<PublishedMetricDelay, MetricValue>>;
}>;

/** The value `choice` would publish with `rounding` and `delayDays`, as every share surface reads it. */
export function readmeBadgeValue(choice: ReadmeBadgeChoice, rounding: PublishedMetricRounding, delayDays: PublishedMetricDelay): ShareSource {
  return {
    label: choice.label,
    unit: choice.unit,
    provenance: choice.provenance,
    value: publishedValue({ result: choice.values[delayDays] }, choice.unit, rounding),
  };
}

/**
 * The badge of `metric` as a `data:` image, which the app's `img-src` allows, so the preview shows
 * the exact SVG the badge route will serve without a request or a publication.
 */
export function badgeDataUrl(metric: ShareSource): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderBadgeSvg(badgeContent(metric)))}`;
}
