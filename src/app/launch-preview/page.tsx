import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { LandingPage } from "@/components/landing-page";
import { isComingSoon } from "@/lib/env";

/*
 * The landing page at an unlisted address while the home page is the coming soon page (#683), so the
 * operator can review it on the production host. Unlisted, not secret: the repository is public, and
 * sign-up stays invite only either way. Nothing links here, the sitemap leaves it out, and it asks
 * not to be indexed. robots.txt does not disallow it, because a crawler that may not fetch the page
 * never reads its noindex. Without the coming soon page it answers 404, so the landing page has one
 * address.
 *
 * Prerendered, like the home page, with the STACKDASH_COMING_SOON value the build saw. 'navigation'
 * makes the build fail if the page ever needs request-time rendering
 * (node_modules/next/dist/docs/01-app/02-guides/keeping-pages-static.md).
 */
export const ensureStatic = "navigation";

export function generateMetadata(): Metadata {
  if (!isComingSoon()) notFound();
  return { robots: { index: false, follow: false } };
}

export default function LaunchPreviewPage() {
  if (!isComingSoon()) notFound();
  return <LandingPage />;
}
