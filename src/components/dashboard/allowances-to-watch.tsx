import type { AllowanceToWatch } from "@/lib/dashboard/aggregate";
import type { AllowanceProjection } from "@/lib/dashboard/projection";

import { AllowanceCard } from "./provider-card";

/**
 * The allowances closest to their limit (#675), each the same card the provider's own card shows,
 * named with its provider. Lifted out of its provider card, a simulated connection's allowance
 * carries its own "Simulated" badge unless the page says so once (`markSimulated` false, #269).
 * One column below `lg`, where a card's quantities sit four to a row, and three from `lg`, where
 * they sit two to a row, as they do when provider cards share a row.
 */
export function AllowancesToWatch({
  entries,
  quotaProjections,
  now,
  markSimulated,
}: {
  entries: readonly AllowanceToWatch[];
  /** Keyed like `Allowance.key`. */
  quotaProjections: ReadonlyMap<string, AllowanceProjection>;
  now: Date;
  markSimulated: boolean;
}) {
  return (
    <ul className="grid gap-4 lg:grid-cols-3">
      {entries.map(({ provider, simulated, allowance }) => (
        <AllowanceCard
          key={allowance.key}
          allowance={allowance}
          quota={quotaProjections.get(allowance.key)?.quota}
          now={now}
          standalone={{ provider, simulated: markSimulated && simulated }}
        />
      ))}
    </ul>
  );
}
