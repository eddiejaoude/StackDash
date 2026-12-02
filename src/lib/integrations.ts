import type { IntegrationWebhooks } from "@/lib/adapters/registry";
import type { AdapterCapabilities, LiveProviderId } from "@/lib/adapters/types";
import { COVERING_KINDS } from "@/lib/alerts/connect-offer";
import type { AlertRuleKind } from "@/lib/alerts/rule-schema";
import { integrationsLink } from "@/lib/site";

/*
 * The public integration pages (#542): /integrations lists every live provider, and
 * /integrations/<id> describes one from what its adapter declares (`integrationSummary` in
 * src/lib/adapters/registry.ts), so a new event type, figure, or permission reaches its page with
 * no other edit. The words the pages build from those declarations live here, pure, so the pages
 * and the tests read one copy.
 */

/** The integration page of one live provider. */
export function integrationHref(provider: LiveProviderId): string {
  return `${integrationsLink.href}/${provider}`;
}

const SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });

/**
 * The first sentence of a provider page's description, "StackDash reads ...", for the index and
 * the page's own meta description; the whole text when it has one sentence.
 */
export function leadSentence(text: string): string {
  const first = SENTENCES.segment(text)[Symbol.iterator]().next();
  return first.done === true ? "" : first.value.segment.trim();
}

const MINUTE_SECONDS = 60;
const HOUR_SECONDS = 3_600;

/**
 * "every hour", "every 15 minutes": how often StackDash syncs a provider, from its declared poll
 * interval. An interval that is not a whole number of minutes rounds up, so a page never promises
 * fresher data than the schedule gives.
 */
export function syncFrequency(pollIntervalSeconds: number): string {
  if (pollIntervalSeconds % HOUR_SECONDS === 0) {
    const hours = pollIntervalSeconds / HOUR_SECONDS;
    return hours === 1 ? "every hour" : `every ${hours} hours`;
  }
  const minutes = Math.ceil(pollIntervalSeconds / MINUTE_SECONDS);
  return minutes === 1 ? "every minute" : `every ${minutes} minutes`;
}

/** The capabilities that declare a figure StackDash shows, rather than how a provider connects. */
type FigureCapability = Extract<keyof AdapterCapabilities, "spending" | "usage" | "allowance" | "credits" | "revenue">;

// In page order. `alertKinds`: the alert rules a member can set on the figure, the ones the
// connection page's alert offer counts as watching it (COVERING_KINDS in
// src/lib/alerts/connect-offer.ts). `unusualDays`: unusual day detection reads it, as ANOMALY_KINDS
// in src/lib/alerts/anomaly.ts reads spend and usage.
const FIGURES: readonly Readonly<{
  capability: FigureCapability;
  name: string;
  alertKinds: readonly AlertRuleKind[];
  unusualDays: boolean;
}>[] = [
  { capability: "spending", name: "spend", alertKinds: COVERING_KINDS.spend, unusualDays: true },
  { capability: "usage", name: "usage", alertKinds: [], unusualDays: true },
  { capability: "allowance", name: "plan allowances", alertKinds: COVERING_KINDS.allowance, unusualDays: false },
  { capability: "credits", name: "credit balance", alertKinds: [], unusualDays: false },
  { capability: "revenue", name: "revenue", alertKinds: [], unusualDays: false },
];

export type IntegrationFigures = Readonly<{
  /** The figures StackDash shows from the provider, in page order: "spend", "usage". */
  shown: readonly string[];
  /** The figures it does not show from this provider. */
  notShown: readonly string[];
  /** The alert rules a member can set on what it shows. */
  alertKinds: readonly AlertRuleKind[];
  /** The figures unusual day detection watches for this provider: its spend, its usage, or both. */
  unusualDays: readonly string[];
}>;

/** What the capabilities a provider declares give a member: figures, alert rules, and unusual days. */
export function integrationFigures(capabilities: Pick<AdapterCapabilities, FigureCapability>): IntegrationFigures {
  const shown = FIGURES.filter((figure) => capabilities[figure.capability]);
  return {
    shown: shown.map((figure) => figure.name),
    notShown: FIGURES.filter((figure) => !capabilities[figure.capability]).map((figure) => figure.name),
    alertKinds: shown.flatMap((figure) => figure.alertKinds),
    unusualDays: shown.filter((figure) => figure.unusualDays).map((figure) => figure.name),
  };
}

/**
 * How a provider's events reach StackDash, as its integration page says it: some by webhook as
 * they happen and who sets the webhooks up, then the scheduled sync that runs either way. No
 * adapter declares which event types arrive by which path (a webhook carries some, the sync the
 * rest), so the copy never says every event arrives by webhook. `readOnly` is true when every
 * permission the provider is asked for only reads, so adding webhooks by hand keeps StackDash
 * read-only; without it the page never claims so.
 */
export function deliveryCopy({
  name,
  webhooks,
  pollIntervalSeconds,
  readOnly,
}: Readonly<{ name: string; webhooks: IntegrationWebhooks; pollIntervalSeconds: number; readOnly: boolean }>): string[] {
  const frequency = syncFrequency(pollIntervalSeconds);
  const alsoSyncs = `StackDash also syncs ${name} ${frequency}, for figures, for the events that do not arrive by webhook, and for any a webhook missed.`;
  switch (webhooks.kind) {
    case "none":
      return [
        `StackDash syncs ${name} ${frequency}. It does not receive webhooks from ${name}, so a new event shows up after the next sync.`,
      ];
    case "app":
      return [`${name} sends some events to StackDash by webhook as they happen, with nothing for you to set up.`, alsoSyncs];
    case "connection": {
      const once = `${name} sends some events to StackDash by webhook as they happen once webhooks are set up from the connection's page in StackDash.`;
      const yourself = `you can add them in ${name} yourself`;
      const { automatic } = webhooks;
      const who =
        automatic === null
          ? `You add them in ${name} yourself.`
          : automatic.extraPermissions.length === 0
            ? `StackDash can add them for you with the access you already granted, or ${yourself}.`
            : readOnly
              ? `StackDash can add them for you, which asks ${name} for more access, or ${yourself} and keep StackDash read-only.`
              : `StackDash can add them for you, which asks ${name} for more access, or ${yourself}.`;
      return [`${once} ${who}`, alsoSyncs];
    }
  }
}
