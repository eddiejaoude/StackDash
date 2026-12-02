import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { KIND_LABELS } from "@/components/alerts/labels";
import { BetaBadge } from "@/components/connections/beta-badge";
import { PermissionDetails } from "@/components/connections/permission-details";
import { buttonClass } from "@/components/ui/button";
import { ProviderMark } from "@/components/ui/provider-mark";
import { integrationSummary, type IntegrationSummary } from "@/lib/adapters/registry";
import { liveProviderIds } from "@/lib/adapters/types";
import { unusualDayFlags } from "@/lib/alerts/connect-offer";
import { providerDoc, type DocVerification } from "@/lib/docs";
import { formatList } from "@/lib/format";
import { deliveryCopy, integrationFigures, integrationHref, leadSentence } from "@/lib/integrations";
import { integrationsLink, signInLink, site } from "@/lib/site";
import { socialMetadata } from "@/lib/site-metadata";

// One page per live provider, prerendered at build time from its adapter's declarations
// (`integrationSummary`) and the lead paragraph of its docs page. 'navigation' makes the build fail
// if the route ever needs request-time rendering, and makes an id that was not prerendered wait for
// its complete render ("Dynamic route parameters" in the ensureStatic reference).
export const ensureStatic = "navigation";

// As on a docs page (src/app/docs/[...slug]/page.tsx): the page awaits params outside any Suspense
// boundary, which keeps notFound() ahead of the first byte, so an unknown provider answers 404, and
// exempts the route from the non-empty static shell check that a top-level await would fail. A
// mis-cased id never reaches the route: on a case-insensitive file system the prerender cache
// would serve the lowercase page with a 200, so src/proxy.ts answers it first
// (MIS_CASED_INTEGRATION_PATH), as it does for docs.
export const instant = false;

export function generateStaticParams() {
  return liveProviderIds.map((provider) => ({ provider }));
}

function pageTitle(integration: IntegrationSummary): string {
  return `${integration.displayName} integration`;
}

export async function generateMetadata({ params }: PageProps<"/integrations/[provider]">): Promise<Metadata> {
  const { provider } = await params;
  const integration = integrationSummary(provider);
  if (integration === null) return {};
  const title = pageTitle(integration);
  // The first sentence, not the whole lead: the docs page already describes itself with the lead.
  const description = leadSentence(providerDoc(integration.id).description);
  return { title, description, ...socialMetadata({ title, description, path: integrationHref(integration.id) }) };
}

// Words, not a badge color, for how far the provider page's claims have been checked.
const VERIFICATION_NOTES: Readonly<Record<DocVerification, (name: string) => string>> = {
  documentation: (name) =>
    `Built from ${name}'s documentation and tested against sample responses taken from it. Not yet tested with a real ${name} account.`,
  "real-account": (name) => `Tested with a real ${name} account.`,
};

const LINK_CLASS =
  "inline-flex min-h-6 items-center underline decoration-line-strong underline-offset-4 transition-colors hover:text-accent";

function PageSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="mt-12 border-t border-line pt-10">
      <h2 id={id} className="text-xl font-semibold tracking-tight">
        {title}
      </h2>
      <div className="mt-4 text-sm leading-6 text-foreground/85">{children}</div>
    </section>
  );
}

function FiguresAndAlerts({ integration }: { integration: IntegrationSummary }) {
  const name = integration.displayName;
  const figures = integrationFigures(integration.capabilities);
  if (figures.shown.length === 0) {
    return <p>{site.name} shows no figures from {name}, only its events on the timeline.</p>;
  }
  return (
    <>
      <p>
        {site.name} shows {formatList(figures.shown)} from {name}.
        {figures.notShown.length === 0 ? null : ` It does not show these from ${name}: ${formatList(figures.notShown)}.`}
      </p>
      {figures.alertKinds.length === 0 ? (
        <p className="mt-3">There are no alert rules for {name}&apos;s figures.</p>
      ) : (
        <>
          <h3 className="mt-6 font-semibold text-foreground">Alert rules you can set</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {figures.alertKinds.map((kind) => (
              <li key={kind}>{KIND_LABELS[kind]}</li>
            ))}
          </ul>
        </>
      )}
      {figures.unusualDays.length === 0 ? null : (
        <p className="mt-3">
          Unusual day detection is on from the start: {unusualDayFlags(`${name} ${figures.unusualDays.join(" or ")}`)}
        </p>
      )}
    </>
  );
}

/**
 * A live provider's integration page (#542): what its adapter declares, in plain words, under the
 * lead paragraph of its docs page. Nothing here is written per provider, so a new event type,
 * figure, permission, or webhook reaches the page with no other edit.
 */
export default async function IntegrationPage({ params }: PageProps<"/integrations/[provider]">) {
  const { provider } = await params;
  const integration = integrationSummary(provider);
  if (integration === null) notFound();

  const name = integration.displayName;
  const doc = providerDoc(integration.id);
  const { webhooks } = integration;
  const webhookPermissions = webhooks.kind === "connection" ? (webhooks.automatic?.extraPermissions ?? []) : [];
  const delivery = deliveryCopy({
    name,
    webhooks,
    pollIntervalSeconds: integration.pollIntervalSeconds,
    readOnly: integration.permissions.every((permission) => permission.access === "read"),
  });

  return (
    <main id="main" className="mx-auto w-full max-w-3xl flex-1 px-6 py-16 sm:py-24">
      <article>
        <header>
          <p className="text-sm">
            <Link href={integrationsLink.href} className={LINK_CLASS}>
              {integrationsLink.label}
            </Link>
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-4">
            <ProviderMark provider={integration.id} />
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{pageTitle(integration)}</h1>
            {integration.beta === undefined ? null : <BetaBadge />}
          </div>
          <p className="mt-6 text-base leading-7 text-foreground/85">{doc.description}</p>
          {integration.beta === undefined ? null : (
            <p className="mt-3 text-sm leading-6 text-muted">
              <span className="font-medium text-foreground">In beta: </span>
              {integration.beta.reason}
            </p>
          )}
          {doc.verification === null ? null : (
            <p className="mt-3 text-sm leading-6 text-muted">{VERIFICATION_NOTES[doc.verification](name)}</p>
          )}
        </header>

        <PageSection id="reads" title={`What ${site.name} reads`}>
          <ul className="list-disc space-y-1 pl-5">
            {integration.dataCollected.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </PageSection>

        <PageSection id="events" title="Timeline events">
          {integration.eventTypes.length === 0 ? (
            <p>
              {site.name} puts no {name} events on the timeline.
            </p>
          ) : (
            <>
              <p>
                These {name} events appear on your {site.name} timeline.
              </p>
              <dl className="mt-4 divide-y divide-line rounded-xl border border-line bg-panel">
                {integration.eventTypes.map((type) => (
                  <div key={type.id} className="px-5 py-3">
                    <dt className="font-medium text-foreground">
                      <span aria-hidden="true" className="mr-2">
                        {type.emoji}
                      </span>
                      {type.label}
                    </dt>
                    <dd className="mt-1 text-muted">{type.description}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}
        </PageSection>

        <PageSection id="figures" title="Figures and alerts">
          <FiguresAndAlerts integration={integration} />
        </PageSection>

        <PageSection id="webhooks" title="Webhooks and sync">
          {delivery.map((paragraph, index) => (
            <p key={paragraph} className={index === 0 ? undefined : "mt-3"}>
              {paragraph}
            </p>
          ))}
        </PageSection>

        <PageSection id="access" title={`Access ${site.name} asks for`}>
          <p>
            When you connect {name}, {site.name} shows these permissions before {name} asks you to approve them.
          </p>
          <ul className="mt-4 divide-y divide-line rounded-xl border border-line bg-panel">
            {integration.permissions.map((permission) => (
              <li key={permission.scope} className="px-5 py-4">
                <PermissionDetails permission={permission} />
              </li>
            ))}
          </ul>
          {webhookPermissions.length === 0 ? null : (
            <>
              <h3 className="mt-6 font-semibold text-foreground">Only if {site.name} sets up webhooks for you</h3>
              <ul className="mt-3 divide-y divide-line rounded-xl border border-line bg-panel">
                {webhookPermissions.map((permission) => (
                  <li key={permission.scope} className="px-5 py-4">
                    <PermissionDetails permission={permission} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </PageSection>

        <PageSection id="connect" title={`Connect ${name}`}>
          <p>
            Sign in, then connect {name} from the Connections page of your workspace. The {name} page in the docs
            has the details, and the {name} documentation they were checked against.
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Link href={signInLink.href} className={buttonClass("primary")}>
              {signInLink.label}
            </Link>
            <Link href={doc.href} className={buttonClass("outline")}>
              Read the {name} page in the docs
            </Link>
          </div>
        </PageSection>
      </article>
    </main>
  );
}
