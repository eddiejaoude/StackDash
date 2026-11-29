import type { Metadata } from "next";

import { ComingSoonPage } from "@/components/coming-soon/coming-soon-page";
import { LandingPage } from "@/components/landing-page";
import { isComingSoon } from "@/lib/env";
import { comingSoon, site } from "@/lib/site";
import { LANDING_TITLE, socialMetadata } from "@/lib/site-metadata";

// Fully static: no request data, so the whole page prerenders at build time, with the
// STACKDASH_COMING_SOON value the build saw (#683).
export function generateMetadata(): Metadata {
  if (isComingSoon()) {
    return {
      title: { absolute: comingSoon.title },
      description: comingSoon.description,
      ...socialMetadata({ title: comingSoon.title, description: comingSoon.description, path: "/" }),
    };
  }
  // The title and description are the root layout's defaults; this adds the page's own address.
  return socialMetadata({ title: LANDING_TITLE, description: site.description, path: "/" });
}

export default function Home() {
  return isComingSoon() ? <ComingSoonPage /> : <LandingPage />;
}
