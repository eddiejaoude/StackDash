import { afterEach, describe, expect, it, vi } from "vitest";

import { DOCS_ROUTE } from "@/lib/docs";
import { site } from "@/lib/site";

import { LANDING_TITLE, robotsRules, ROBOTS_DISALLOW, siteMetadataBase, sitemapEntries, socialMetadata } from "./site-metadata";

afterEach(() => {
  vi.unstubAllEnvs();
});

// The root metadata image, src/app/opengraph-image.tsx.
const SITE_IMAGE = {
  url: "/opengraph-image",
  width: 1200,
  height: 630,
  alt: "StackDash: One timeline and one alert for your whole developer stack",
};

const ORIGIN = "https://stackdash.example";
const DOC_PATHS = ["/docs/providers/vercel", "/docs/operations/deploy"];
const INTEGRATION_PATHS = ["/integrations/vercel", "/integrations/github"];
const PROJECT_PAGE = { path: "/@acme/acme-web", lastModified: new Date("2026-11-01T09:00:00Z") };
const LEGAL_PAGES = [
  { path: "/privacy", lastModified: "2026-11-12" },
  { path: "/terms", lastModified: "2026-11-10" },
];

describe("sitemapEntries", () => {
  it("lists the static pages, then every docs page, every integration page, and the project pages, all absolute", () => {
    expect(
      sitemapEntries(ORIGIN, { docPaths: DOC_PATHS, integrationPaths: INTEGRATION_PATHS, legalPages: [], projectPages: [PROJECT_PAGE] }),
    ).toEqual([
      { url: `${ORIGIN}/` },
      { url: `${ORIGIN}/docs` },
      { url: `${ORIGIN}/integrations` },
      { url: `${ORIGIN}/docs/providers/vercel` },
      { url: `${ORIGIN}/docs/operations/deploy` },
      { url: `${ORIGIN}/integrations/vercel` },
      { url: `${ORIGIN}/integrations/github` },
      { url: `${ORIGIN}/@acme/acme-web`, lastModified: PROJECT_PAGE.lastModified },
    ]);
  });

  it("lists the legal pages after the static pages, each with the date it last changed", () => {
    expect(
      sitemapEntries(ORIGIN, { docPaths: DOC_PATHS, integrationPaths: INTEGRATION_PATHS, legalPages: LEGAL_PAGES, projectPages: [PROJECT_PAGE] }),
    ).toEqual([
      { url: `${ORIGIN}/` },
      { url: `${ORIGIN}/docs` },
      { url: `${ORIGIN}/integrations` },
      { url: `${ORIGIN}/privacy`, lastModified: "2026-11-12" },
      { url: `${ORIGIN}/terms`, lastModified: "2026-11-10" },
      { url: `${ORIGIN}/docs/providers/vercel` },
      { url: `${ORIGIN}/docs/operations/deploy` },
      { url: `${ORIGIN}/integrations/vercel` },
      { url: `${ORIGIN}/integrations/github` },
      { url: `${ORIGIN}/@acme/acme-web`, lastModified: PROJECT_PAGE.lastModified },
    ]);
  });

  it("still lists the landing page, /docs, and /integrations with no docs, integration, legal, or project pages", () => {
    expect(sitemapEntries(ORIGIN, { docPaths: [], integrationPaths: [], legalPages: [], projectPages: [] })).toEqual([
      { url: `${ORIGIN}/` },
      { url: `${ORIGIN}${DOCS_ROUTE}` },
      { url: `${ORIGIN}/integrations` },
    ]);
  });

  it("writes no double slash when the origin ends with a slash", () => {
    const urls = sitemapEntries(`${ORIGIN}/`, {
      docPaths: DOC_PATHS,
      integrationPaths: INTEGRATION_PATHS,
      legalPages: LEGAL_PAGES,
      projectPages: [PROJECT_PAGE],
    }).map((entry) => entry.url);
    expect(urls).toEqual([
      `${ORIGIN}/`,
      `${ORIGIN}/docs`,
      `${ORIGIN}/integrations`,
      `${ORIGIN}/privacy`,
      `${ORIGIN}/terms`,
      `${ORIGIN}/docs/providers/vercel`,
      `${ORIGIN}/docs/operations/deploy`,
      `${ORIGIN}/integrations/vercel`,
      `${ORIGIN}/integrations/github`,
      `${ORIGIN}/@acme/acme-web`,
    ]);
  });
});

describe("robotsRules", () => {
  it("allows the public pages, disallows the signed-in paths, and names the sitemap", () => {
    expect(robotsRules(ORIGIN)).toEqual({
      rules: { userAgent: "*", allow: "/", disallow: ["/w/", "/app", "/api/", "/auth/", "/account", "/oauth"] },
      sitemap: `${ORIGIN}/sitemap.xml`,
    });
  });

  it("names the sitemap without a double slash when the origin ends with a slash", () => {
    expect(robotsRules(`${ORIGIN}/`).sitemap).toBe(`${ORIGIN}/sitemap.xml`);
  });

  it("never disallows a public page, a badge, or a card", () => {
    for (const path of ["/", "/docs", "/docs/providers/vercel", "/integrations", "/integrations/vercel", "/@acme/acme-web", "/badge/x/y.svg", "/card/x/y.png", "/opengraph-image"]) {
      expect(ROBOTS_DISALLOW.some((prefix) => path.startsWith(prefix))).toBe(false);
    }
  });
});

describe("siteMetadataBase", () => {
  it("is the configured site URL", () => {
    expect(siteMetadataBase(`${ORIGIN}/`)?.href).toBe(`${ORIGIN}/`);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "  "],
  ])("is null when NEXT_PUBLIC_SITE_URL is %s", (_title, value) => {
    expect(siteMetadataBase(value)).toBeNull();
  });
});

describe("socialMetadata", () => {
  const page = { title: "Vercel", description: "StackDash reads deployments from Vercel.", path: "/docs/providers/vercel" };

  it("gives a page its own canonical address, cards, and the site image when the site URL is set", () => {
    vi.stubEnv("STACKDASH_COMING_SOON", "");
    expect(socialMetadata(page, ORIGIN)).toEqual({
      alternates: { canonical: page.path },
      openGraph: {
        type: "website",
        siteName: site.name,
        title: page.title,
        description: page.description,
        url: page.path,
        images: [SITE_IMAGE],
      },
      twitter: { card: "summary_large_image", title: page.title, description: page.description, images: [SITE_IMAGE] },
    });
  });

  it("uses the page's own images instead of the site image", () => {
    const card = { url: "/card/p/github_stars.png", width: 1200, height: 630, alt: "GitHub stars for Acme web" };
    const metadata = socialMetadata({ ...page, images: [card] }, ORIGIN);
    expect(metadata.openGraph?.images).toEqual([card]);
    expect(metadata.twitter?.images).toEqual([card]);
  });

  it.each([
    ["unset", undefined],
    ["blank", " "],
  ])("keeps the page's title and description but no absolute URL when the site URL is %s", (_title, value) => {
    expect(socialMetadata(page, value)).toEqual({
      openGraph: { type: "website", siteName: site.name, title: page.title, description: page.description, images: [] },
      twitter: { card: "summary", title: page.title, description: page.description, images: [] },
    });
  });

  it("has no canonical address or og:url without a path, as in the root layout", () => {
    vi.stubEnv("STACKDASH_COMING_SOON", "");
    const metadata = socialMetadata({ title: LANDING_TITLE, description: site.description }, ORIGIN);
    expect(metadata.alternates).toBeUndefined();
    expect(metadata.openGraph).not.toHaveProperty("url");
    expect(metadata.openGraph?.images).toEqual([SITE_IMAGE]);
  });

  it("says coming soon in the site image's alt text while the home page is the coming soon page (#683)", () => {
    vi.stubEnv("STACKDASH_COMING_SOON", "1");
    expect(socialMetadata(page, ORIGIN).openGraph?.images).toEqual([
      { ...SITE_IMAGE, alt: "StackDash, coming soon: One timeline and one alert for your whole developer stack" },
    ]);
  });
});
