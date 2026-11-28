import { Faq } from "@/components/sections/faq";
import { Features } from "@/components/sections/features";
import { FinalCta } from "@/components/sections/final-cta";
import { Hero } from "@/components/sections/hero";
import { HowItWorks } from "@/components/sections/how-it-works";
import { Integrations } from "@/components/sections/integrations";
import { OpenSource } from "@/components/sections/open-source";
import { Problem } from "@/components/sections/problem";
import { Roadmap } from "@/components/sections/roadmap";
import { Security } from "@/components/sections/security";
import { ShareProgress } from "@/components/sections/share-progress";
import { SiteFooter } from "@/components/site-footer";
import { SiteNav } from "@/components/site-nav";

/**
 * The landing page: the home page, or /launch-preview while the home page is the coming soon page
 * (#683). One component, so the two addresses can never show different pages.
 */
export function LandingPage() {
  return (
    <>
      <SiteNav />
      <main id="main" className="flex-1">
        <Hero />
        <Problem />
        <HowItWorks />
        <Features />
        <Integrations />
        <Security />
        <OpenSource />
        <ShareProgress />
        <Roadmap />
        <Faq />
        <FinalCta />
      </main>
      <SiteFooter />
    </>
  );
}
