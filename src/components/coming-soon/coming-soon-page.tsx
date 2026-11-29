import Image from "next/image";
import Link from "next/link";

import { LaunchListForm } from "@/components/coming-soon/launch-list-form";
import { PlatformLogo } from "@/components/icons";
import { HERO_FOOTNOTE, HeroFrame, HeroHeading, HeroSummary } from "@/components/sections/hero";
import { onVercel } from "@/lib/env";
import { legalLinks } from "@/lib/legal";
import { comingSoon, site } from "@/lib/site";

/**
 * The coming soon page (#683, first #438 on its own branch): the home page while
 * STACKDASH_COMING_SOON is 1. The landing page's hero, with a launch note, the launch list, and a
 * repository link in place of its actions. Links to nothing that leads to /launch-preview.
 */
export function ComingSoonPage() {
  const legal = legalLinks();
  return (
    <>
      <header className="relative z-10 mx-auto flex w-full max-w-6xl items-center px-6 pt-8">
        <Image
          src="/brand/stackdash-logo-dark-domain.svg"
          alt={comingSoon.logoAlt}
          width={377}
          height={76}
          className="h-9 w-auto sm:h-12"
          loading="eager"
          unoptimized
        />
      </header>

      <main id="main" className="flex-1">
        <HeroFrame>
          <HeroHeading badge={comingSoon.badge} />

          <div className="rise mx-auto mt-6 max-w-xl rounded-xl border border-accent/40 bg-accent-soft px-6 py-5 lg:mx-0">
            <p className="text-base font-medium">{site.name} is coming soon.</p>
            <p className="mt-2 text-sm leading-6 text-muted">
              It is open source, so you can read the code, contribute, and host it yourself. A hosted version is planned
              too.
            </p>
            <LaunchListForm purpose="Get the launch email and occasional progress updates" />
            <p className="mt-3 text-left text-xs leading-5 text-muted">
              Your email address is kept with Resend, our email provider, and used only for these emails. Every email
              has an unsubscribe link.
            </p>
          </div>

          {/* Below the form: the launch list stays the page's first action (#471). */}
          <p className="rise mt-4">
            <a
              href={site.githubUrl}
              className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-foreground/40 px-4 text-sm font-medium text-foreground transition-colors hover:border-accent hover:text-accent"
            >
              <PlatformLogo platform="GitHub" />
              Star {site.name} on GitHub
            </a>
          </p>

          <HeroSummary />

          <p className="rise-late mt-4 font-mono text-xs text-muted">{HERO_FOOTNOTE}</p>
        </HeroFrame>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto w-full max-w-6xl px-6 py-8 text-sm text-muted">
          <p>
            {site.name} by{" "}
            <a href={site.founder.url} className="text-foreground underline underline-offset-4 hover:text-accent">
              {site.founder.name}
            </a>
            .
          </p>
          {legal.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
              {legal.map((link) => (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    className="inline-flex min-h-6 items-center text-foreground underline underline-offset-4 hover:text-accent"
                  >
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {onVercel() && <p className="mt-2 text-xs">This page counts visits with Vercel Web Analytics, which sets no cookies.</p>}
        </div>
      </footer>
    </>
  );
}
