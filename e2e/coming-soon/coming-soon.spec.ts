import { expect, test, type Page } from "@playwright/test";

import { expectNoAxeViolations } from "../fixtures/axe";
import { tabTo } from "../fixtures/keyboard";
import { EVIDENCE, HIDE_DEV_INDICATOR } from "../fixtures/webhook-panel";

// The coming soon page (#683), against an app built with STACKDASH_COMING_SOON=1
// (playwright.coming-soon.config.ts). The launch list variables are unset there, so a submit never
// reaches Resend: the action's save path is covered by src/app/actions.test.ts.

const HEADLINE = "One timeline and one alert for your whole developer stack";
const GITHUB_URL = "https://github.com/eddiejaoude/StackDash";

// The hero fades its parts in and the live feed slides rows in: an axe scan mid-animation reads
// blended colors as low contrast. Reduced motion shows every part settled from the first frame,
// as e2e/data-flow.spec.ts does for the same hero.
test.use({ reducedMotion: "reduce", ...(EVIDENCE ? { viewport: { width: 1280, height: 900 } } : {}) });

/** A named screenshot of the viewport for the pull request (PW_PR_EVIDENCE=1). */
async function evidence(page: Page, name: string): Promise<void> {
  if (!EVIDENCE) return;
  await page.screenshot({ path: `pr-evidence/after/${name}.png`, animations: "disabled", style: HIDE_DEV_INDICATOR });
}

/**
 * Opens the home page as a person who loaded it a minute ago: the form stamps its load time from the
 * browser clock, and the action takes a submit within two seconds of it for a bot.
 */
async function openAsVisitor(page: Page): Promise<void> {
  await page.clock.setFixedTime(new Date(Date.now() - 60_000));
  await page.goto("/");
}

test.describe("coming soon page", () => {
  test("is the home page: the promise, the launch list first, and the repository, with no way to the landing page", async ({ page }) => {
    const response = await page.goto("/");
    expect(response?.status()).toBe(200);

    await expect(page).toHaveTitle("StackDash: coming soon");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${HEADLINE}.`);
    await expect(page.getByText("Coming soon · Open source", { exact: true })).toBeVisible();
    await expect(page.getByRole("banner").getByRole("img", { name: "StackDash, stackda.sh" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Get the launch email and occasional progress updates" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Star StackDash on GitHub" })).toHaveAttribute("href", GITHUB_URL);

    // Unlisted: no link on the page leads to the landing page, sign in, or the docs.
    const hrefs = await page.getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    expect(hrefs.filter((href) => href !== null && /launch-preview|sign-in|\/docs/.test(href))).toEqual([]);
    // The synthetic operator publishes the legal pages, which the footer links.
    await expect(page.getByRole("contentinfo").getByRole("link", { name: "Privacy policy" })).toHaveAttribute("href", "/privacy");

    await expectNoAxeViolations(page);
    await evidence(page, "coming-soon-home");
  });

  test("a keyboard reaches the email field, the button, and the repository link in order", async ({ page }) => {
    await page.goto("/");
    const field = page.getByRole("textbox", { name: "Get the launch email and occasional progress updates" });

    await tabTo(page, field, 5);
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Join the list" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Star StackDash on GitHub" })).toBeFocused();
  });

  test("an address it cannot use is refused, with the message tied to the field and focus on it", async ({ page }) => {
    await openAsVisitor(page);
    const field = page.getByRole("textbox", { name: "Get the launch email and occasional progress updates" });

    await field.fill("not-an-address");
    await page.getByRole("button", { name: "Join the list" }).click();

    const message = "Enter an email address like name@example.com.";
    await expect(page.getByText(message)).toBeVisible();
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toHaveAccessibleDescription(message);
    await expect(field).toHaveValue("not-an-address");
  });

  test("a save that fails says so with a reference and keeps the address", async ({ page }) => {
    await openAsVisitor(page);
    const field = page.getByRole("textbox", { name: "Get the launch email and occasional progress updates" });

    await field.fill("visitor@example.com");
    await page.getByRole("button", { name: "Join the list" }).click();

    const message = page.getByText(/^We could not save your email address\. Try again in a few minutes\. Reference \S+\.$/);
    await expect(message).toBeVisible();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("visitor@example.com");
    await expectNoAxeViolations(page);
    await evidence(page, "coming-soon-form-error");
  });

  test("its social preview says coming soon", async ({ page, request }) => {
    await page.goto("/");

    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", "StackDash: coming soon");
    await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute("content", `StackDash, coming soon: ${HEADLINE}`);
    const image = await page.locator('meta[property="og:image"]').getAttribute("content");
    if (image === null) throw new Error("The home page has no og:image");
    const response = await request.get(image);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toBe("image/png");
  });

  test("the privacy policy describes the launch list", async ({ page }) => {
    await page.goto("/privacy");
    await expect(page.getByRole("heading", { name: "The launch list" })).toBeVisible();
  });
});

test.describe("launch preview", () => {
  test("shows the landing page and asks not to be indexed", async ({ page }) => {
    const response = await page.goto("/launch-preview");
    expect(response?.status()).toBe(200);

    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${HEADLINE}.`);
    await expect(page.getByText("Open source · Early MVP", { exact: true })).toBeVisible();
    await expect(page.getByRole("banner").getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/sign-in");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");

    await expectNoAxeViolations(page);
    await evidence(page, "launch-preview");
  });
});
