import type { Metadata } from "next";
import Link from "next/link";

import { BetaBadge } from "@/components/connections/beta-badge";
import { ProviderMark } from "@/components/ui/provider-mark";
import { integrationSummaries } from "@/lib/adapters/registry";
import { providerDoc } from "@/lib/docs";
import { integrationHref, leadSentence } from "@/lib/integrations";
import { integrationsLink, site } from "@/lib/site";
import { socialMetadata } from "@/lib/site-metadata";

const title = "Integrations";
const intro = `The providers ${site.name} connects to with OAuth. Each page lists what ${site.name} reads, the events it shows, the alerts you can set, and the access it asks for.`;

export const metadata: Metadata = {
  title,
  description: intro,
  ...socialMetadata({ title, description: intro, path: integrationsLink.href }),
};

// Prerendered from the adapters and docs/ at build time. 'navigation' makes the build fail if the
// page ever needs request-time rendering (node_modules/next/dist/docs/01-app/02-guides/keeping-pages-static.md).
export const ensureStatic = "navigation";

/**
 * Every live provider, in catalog order, with the first sentence of its docs page: what StackDash
 * reads from it. The fake provider never has a page, and simulation changes nothing here
 * (`integrationSummaries`).
 */
export default function IntegrationsPage() {
  return (
    <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-6 py-16 sm:py-24">
      <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
      <p className="mt-4 max-w-2xl text-base leading-7 text-muted">{intro}</p>

      <ul className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {integrationSummaries().map((integration) => {
          // Visible text and the link's description, as on the connections catalog.
          const betaReasonId = integration.beta === undefined ? undefined : `integration-${integration.id}-beta-reason`;
          return (
            <li
              key={integration.id}
              className="relative flex flex-col rounded-xl border border-line bg-panel p-5 transition-colors hover:border-line-strong"
            >
              <div className="flex flex-wrap items-center gap-3">
                <ProviderMark provider={integration.id} />
                <h2 className="font-semibold">
                  {/* The link stretches over the whole card, so the card is one large target. */}
                  <Link
                    href={integrationHref(integration.id)}
                    aria-describedby={betaReasonId}
                    className="after:absolute after:inset-0 after:rounded-xl"
                  >
                    {integration.displayName}
                  </Link>
                </h2>
                {integration.beta === undefined ? null : <BetaBadge />}
              </div>
              <p className="mt-3 text-sm leading-6 text-muted">{leadSentence(providerDoc(integration.id).description)}</p>
              {integration.beta === undefined ? null : (
                <p id={betaReasonId} className="mt-2 text-sm leading-6 text-muted">
                  {integration.beta.reason}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </main>
  );
}
