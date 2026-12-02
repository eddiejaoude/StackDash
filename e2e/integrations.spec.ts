import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

import { polarAdapter } from "../src/lib/adapters/polar";
import { SIMULATED_SCOPE } from "../src/lib/adapters/simulated/marker";
import { liveProviderIds } from "../src/lib/adapters/types";
import { vercelAdapter } from "../src/lib/adapters/vercel";
import { PROVIDER_NAMES } from "../src/lib/providers";
import { tabTo } from "./fixtures/keyboard";
import { EVIDENCE, HIDE_DEV_INDICATOR } from "./fixtures/webhook-panel";

// The public integration pages (#542), signed out, as a visitor from a search result sees them. The
// web server simulates every provider and, in CI, enables the example provider
// (playwright.config.ts, .github/workflows/ci.yml): neither may change what these pages say.

// More Tab stops than the landing page's integrations section, the index, or a provider page has
// before the link each step looks for, footer included.
const MAX_TAB_PRESSES = 60;

const SECTIONS = ["What StackDash reads", "Timeline events", "Figures and alerts", "Webhooks and sync", "Access StackDash asks for"];

test.use({ reducedMotion: "reduce", ...(EVIDENCE ? { viewport: { width: 1280, height: 900 } } : {}) });

// The sticky header would cover the top of an element taller than the viewport; it is not part of
// the captured element.
const ELEMENT_STYLE = `header.sticky { visibility: hidden !important; } ${HIDE_DEV_INDICATOR}`;

/** A named screenshot for the pull request (PW_PR_EVIDENCE=1): the viewport, or the whole page. */
async function evidence(page: Page, name: string, fullPage = false): Promise<void> {
  if (!EVIDENCE) return;
  await page.screenshot({ path: `pr-evidence/after/${name}.png`, animations: "disabled", style: HIDE_DEV_INDICATOR, fullPage });
}

/** A named element screenshot for the pull request (PW_PR_EVIDENCE=1). */
async function capture(of: Locator, name: string): Promise<void> {
  if (!EVIDENCE) return;
  await of.screenshot({ path: `pr-evidence/after/${name}.png`, animations: "disabled", style: ELEMENT_STYLE });
}

/** The absolute address of `path` on the test server. */
function absolute(baseURL: string | undefined, path: string): string {
  if (baseURL === undefined) throw new Error("baseURL is not configured");
  return new URL(path, baseURL).href;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test.describe("integration pages", () => {
  test("the index lists every live provider with what StackDash reads, and never the example provider", async ({ page }) => {
    const response = await page.goto("/integrations");
    expect(response?.status()).toBe(200);
    await expect(page).toHaveTitle("Integrations · StackDash");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Integrations");

    const main = page.getByRole("main");
    const cards = main.getByRole("listitem");
    await expect(cards).toHaveCount(liveProviderIds.length);
    await expect(main.getByRole("heading", { level: 2 })).toHaveText(liveProviderIds.map((id) => PROVIDER_NAMES[id]));
    for (const id of liveProviderIds) {
      await expect(main.getByRole("link", { name: PROVIDER_NAMES[id], exact: true })).toHaveAttribute("href", `/integrations/${id}`);
    }
    // One line each, from the provider's docs page.
    for (const card of await cards.all()) {
      await expect(card.getByRole("paragraph").first()).toHaveText(/^StackDash reads /);
    }
    // A provider in beta says so in words, and the reason describes its link.
    for (const card of await cards.filter({ has: page.getByText("Beta", { exact: true }) }).all()) {
      const reason = await card.getByRole("paragraph").nth(1).textContent();
      expect(reason).toBeTruthy();
      await expect(card.getByRole("link")).toHaveAccessibleDescription(reason ?? "");
    }
    await expect(page.getByText(PROVIDER_NAMES.fake)).toHaveCount(0);
    await evidence(page, "integrations-index", true);
  });

  test("a provider page shows what its live adapter declares and leads to its docs and sign in", async ({ page }) => {
    const response = await page.goto("/integrations/vercel");
    expect(response?.status()).toBe(200);
    await expect(page).toHaveTitle("Vercel integration · StackDash");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("Vercel integration");
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    // The lead paragraph is the docs page's own description, not a second copy, and the page says
    // how far that page's claims were checked.
    await expect(main.getByText(/^StackDash reads your Vercel /)).toBeVisible();
    await expect(main.getByText(/[Tt]ested with a real Vercel account\.$/)).toBeVisible();

    for (const name of [...SECTIONS, "Connect Vercel"]) {
      await expect(page.getByRole("region", { name, exact: true })).toBeVisible();
    }
    await expect(page.getByRole("region", { name: "What StackDash reads" }).getByRole("listitem")).toHaveText([
      ...vercelAdapter.dataCollected,
    ]);
    const events = page.getByRole("region", { name: "Timeline events" });
    await expect(events.getByRole("term")).toHaveText(vercelAdapter.eventTypes.map((type) => new RegExp(`${escapeRegExp(type.label)}$`)));
    await expect(events.getByRole("definition")).toHaveText(vercelAdapter.eventTypes.map((type) => type.description));

    // The server simulates Vercel, whose twin asks for a made-up scope and syncs every minute: the
    // page still describes the live adapter.
    const access = page.getByRole("region", { name: "Access StackDash asks for" });
    await expect(access.getByRole("listitem")).toHaveCount(vercelAdapter.permissions.length);
    for (const permission of vercelAdapter.permissions) {
      await expect(access.getByText(permission.scope, { exact: true })).toBeVisible();
    }
    await expect(access.getByText(SIMULATED_SCOPE)).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Webhooks and sync" })).not.toContainText("every minute");
    await expect(main.getByText(/simulated/i)).toHaveCount(0);

    const connect = page.getByRole("region", { name: "Connect Vercel" });
    await expect(connect.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/sign-in");
    await expect(main.getByRole("link", { name: "All integrations", exact: true })).toHaveAttribute("href", "/integrations");
    await evidence(page, "integration-vercel", true);

    await connect.getByRole("link", { name: "Read the Vercel page in the docs", exact: true }).click();
    await expect(page).toHaveURL("/docs/providers/vercel");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Vercel");
  });

  test("a provider whose webhooks StackDash can add lists the access that asks for separately", async ({ page }) => {
    const registration = polarAdapter.webhooks?.registration;
    const extra = registration?.kind === "connection" ? (registration.setup.automatic?.extraPermissions ?? []) : [];
    expect(extra.length).toBeGreaterThan(0);

    await page.goto("/integrations/polar");
    const access = page.getByRole("region", { name: "Access StackDash asks for" });
    await expect(access.getByRole("heading", { level: 3, name: "Only if StackDash sets up webhooks for you" })).toBeVisible();
    const onlyIfAutomatic = access.getByRole("list").last();
    await expect(onlyIfAutomatic.getByRole("listitem")).toHaveCount(extra.length);
    for (const permission of extra) {
      await expect(onlyIfAutomatic.getByText(permission.scope, { exact: true })).toBeVisible();
    }
    await expect(onlyIfAutomatic.getByText("Full access", { exact: true })).toHaveCount(extra.length);
    await expect(page.getByRole("region", { name: "Webhooks and sync" })).toContainText("keep StackDash read-only");
    await capture(access, "integration-polar-access");
  });

  for (const path of ["/integrations/not-a-provider", "/integrations/fake", "/integrations/Vercel", "/integrations/constructor"]) {
    test(`answers 404 for ${path}`, async ({ page }) => {
      const response = await page.goto(path);

      expect(response?.status()).toBe(404);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("We could not find that integration");
      if (path === "/integrations/not-a-provider") await evidence(page, "integration-not-found");
      await page.getByRole("link", { name: "Browse all integrations" }).click();
      await expect(page).toHaveURL("/integrations");
    });
  }

  test("each page has its own title, description, canonical address, social image, and sitemap entry", async ({ page, baseURL, request }) => {
    const descriptions = new Map<string, string | null>();
    for (const { path, title } of [
      { path: "/integrations", title: "Integrations" },
      { path: "/integrations/vercel", title: "Vercel integration" },
      { path: "/docs/providers/vercel", title: "Vercel" },
    ]) {
      const response = await page.goto(path);
      expect(response?.status(), path).toBe(200);
      await expect(page.locator('meta[property="og:title"]'), path).toHaveAttribute("content", title);
      await expect(page.locator('link[rel="canonical"]'), path).toHaveAttribute("href", absolute(baseURL, path));
      await expect(page.locator('meta[property="og:url"]'), path).toHaveAttribute("content", absolute(baseURL, path));
      await expect(page.locator('meta[property="og:image"]'), path).toHaveAttribute("content", absolute(baseURL, "/opengraph-image"));
      descriptions.set(path, await page.locator('meta[name="description"]').getAttribute("content"));
    }
    expect(descriptions.get("/integrations")).toMatch(/^The providers StackDash connects to with OAuth\./);
    expect(descriptions.get("/integrations/vercel")).toMatch(/^StackDash reads your Vercel /);
    // Its own description: the first sentence, where the docs page uses its whole lead paragraph.
    expect(new Set(descriptions.values()).size).toBe(descriptions.size);

    const sitemap = await request.get("/sitemap.xml");
    expect(sitemap.status()).toBe(200);
    const locations = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
    expect(locations.filter((location) => location?.startsWith(absolute(baseURL, "/integrations")))).toEqual(
      ["/integrations", ...liveProviderIds.map((id) => `/integrations/${id}`)].map((path) => absolute(baseURL, path)),
    );
  });

  for (const path of ["/integrations", "/integrations/vercel", "/integrations/resend", "/integrations/polar", "/integrations/not-a-provider"]) {
    test(`${path} has no automatically detectable accessibility violations`, async ({ page }) => {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

      const scan = await new AxeBuilder({ page }).analyze();
      expect(scan.violations).toEqual([]);
      if (path === "/integrations/resend") await evidence(page, "integration-resend");
    });
  }

  test("the landing page's integrations section and the footer lead to the index", async ({ page }) => {
    await page.goto("/");
    const section = page.getByRole("region", { name: "A few reliable integrations beat a long list of shaky ones" });
    // Centered on the provider groups, the place the before capture shows too.
    await section.getByRole("region", { name: "Available" }).evaluate((element) => element.scrollIntoView({ block: "center" }));
    await evidence(page, "landing-integrations-section");
    await capture(page.getByRole("contentinfo"), "footer");

    await expect(page.getByRole("contentinfo").getByRole("link", { name: "All integrations", exact: true })).toHaveAttribute(
      "href",
      "/integrations",
    );
    await section.getByRole("link", { name: "Browse all integrations", exact: true }).click();
    await expect(page).toHaveURL("/integrations");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Integrations");
  });

  test("keyboard focus follows the landing page and the footer to the index, a provider page, and its docs", async ({ page }) => {
    // The fragment makes the integrations section the starting point of sequential focus navigation.
    await page.goto("/#integrations");
    const browse = page
      .getByRole("region", { name: "A few reliable integrations beat a long list of shaky ones" })
      .getByRole("link", { name: "Browse all integrations", exact: true });
    await tabTo(page, browse, MAX_TAB_PRESSES);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/integrations");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Integrations");

    const vercel = page.getByRole("main").getByRole("link", { name: "Vercel", exact: true });
    await tabTo(page, vercel, MAX_TAB_PRESSES);
    await evidence(page, "integrations-index-keyboard-focus");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/integrations/vercel");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Vercel integration");

    const docs = page.getByRole("main").getByRole("link", { name: "Read the Vercel page in the docs", exact: true });
    await tabTo(page, docs, MAX_TAB_PRESSES);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/docs/providers/vercel");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Vercel");

    // The footer of every integration page leads back to the index.
    await page.goto("/integrations/vercel");
    const allIntegrations = page.getByRole("contentinfo").getByRole("link", { name: "All integrations", exact: true });
    await tabTo(page, allIntegrations, MAX_TAB_PRESSES);
    await evidence(page, "footer-keyboard-focus");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/integrations");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Integrations");
  });
});
