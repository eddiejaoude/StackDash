import Link from "next/link";

import { buttonClass } from "@/components/ui/button";
import { integrationsLink, site } from "@/lib/site";

// Shown for any /integrations/<provider> address with no live provider behind it, inside the
// integrations layout.
export default function IntegrationNotFound() {
  return (
    <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-6 py-16 sm:py-24">
      <div className="max-w-xl rounded-xl border border-line bg-panel px-6 py-10 sm:px-10">
        <p className="font-mono text-[11px] font-medium text-muted">Not found</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">We could not find that integration</h1>
        <p className="mt-3 text-sm leading-6 text-muted">
          The address may be mistyped, or {site.name} may not connect to that provider yet. Every integration
          is listed on the integrations page.
        </p>
        <div className="mt-6">
          <Link href={integrationsLink.href} className={buttonClass("primary")}>
            Browse all integrations
          </Link>
        </div>
      </div>
    </main>
  );
}
