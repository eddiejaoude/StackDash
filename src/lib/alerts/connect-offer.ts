import type { AdapterCapabilities } from "@/lib/adapters/types";
import { ANOMALY_MIN_HISTORY_DAYS, ANOMALY_WINDOW_DAYS } from "@/lib/alerts/anomaly";
import type { AlertRuleKind, AlertScope, ProviderId } from "@/lib/alerts/rule-schema";

/**
 * The alert a provider is offered on its connection page once it connects (#702, decision B):
 * read from what the adapter declares, never from synced metrics, so the offer is there on the
 * success state before the first sync has stored anything. Pure: the caller reads the rules.
 *
 * - `allowance`: the 75, 90, and 100 percent allowance rules (`insertSuggestedAllowanceRules`).
 * - `spend`: one provider scope spend amount rule, in the adapter's declared spend currency, or in
 *   a currency the member picks when the provider declares none (Stripe).
 * - `none`: nothing to watch with a rule (Sentry); unusual day detection still covers it.
 *
 * A `budget_percent` rule needs a budget first, so spend is offered as a spend amount rule: one row
 * with the same effect for one provider.
 */

export type OfferedRule = "allowance" | "spend" | "none";

/** What deciding coverage reads from a stored rule. */
export type CoverageRule = Readonly<{
  kind: AlertRuleKind;
  scope: AlertScope;
  provider: ProviderId | null;
  connection_id: string | null;
  currency: string | null;
}>;

export type ConnectAlertOffer<Rule extends CoverageRule> = Readonly<{
  rule: OfferedRule;
  /** The first existing rule that already watches this provider for the offered kind, or null. */
  coveredBy: Rule | null;
  /** The spend rule's fixed currency; null when the member chooses it, or no spend rule is offered. */
  currency: string | null;
}>;

/**
 * What the offer says about unusual day detection while it is on, which needs no rule: every
 * provider reports usage or spend, the kinds it reads (`ANOMALY_KINDS`).
 */
export const UNUSUAL_DAY_ON = `Unusual day detection is already on: StackDash flags a day of spend or usage far above the ${ANOMALY_WINDOW_DAYS} days before it, once there are ${ANOMALY_MIN_HISTORY_DAYS} days to compare.`;

const COVERING_KINDS: Readonly<Record<Exclude<OfferedRule, "none">, readonly AlertRuleKind[]>> = {
  allowance: ["allowance_percent"],
  spend: ["spend_amount", "budget_percent"],
};

export function connectAlertOffer<Rule extends CoverageRule>({
  provider,
  connectionId,
  capabilities,
  spendCurrency,
  rules,
}: {
  provider: ProviderId;
  connectionId: string;
  capabilities: Pick<AdapterCapabilities, "allowance" | "spending">;
  spendCurrency: string | null;
  rules: readonly Rule[];
}): ConnectAlertOffer<Rule> {
  const rule: OfferedRule = capabilities.allowance ? "allowance" : capabilities.spending ? "spend" : "none";
  if (rule === "none") return { rule, coveredBy: null, currency: null };
  const kinds = COVERING_KINDS[rule];
  // The scopes alert settings' suggested alerts treat as covering a provider: the whole workspace,
  // the provider, or this connection.
  const watches = (candidate: Rule) =>
    kinds.includes(candidate.kind) &&
    (candidate.scope === "workspace" ||
      (candidate.scope === "provider" && candidate.provider === provider) ||
      (candidate.scope === "connection" && candidate.connection_id === connectionId)) &&
    // A spend amount rule counts spend in its own currency only (`src/lib/alerts/evaluate.ts`), so
    // one in another currency never sees a provider whose spend has a fixed currency.
    !(candidate.kind === "spend_amount" && spendCurrency !== null && candidate.currency !== spendCurrency);
  return { rule, coveredBy: rules.find(watches) ?? null, currency: rule === "spend" ? spendCurrency : null };
}
