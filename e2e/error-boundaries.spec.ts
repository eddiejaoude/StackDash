import { test } from "@playwright/test";

import { createSyntheticUser, expect, removeSyntheticUser, type SyntheticUser } from "./fixtures/auth";
import { expectNoAxeViolations } from "./fixtures/axe";
import { adminClient } from "./fixtures/db";
import { expectHydrated } from "./fixtures/hydration";
import { tabTo } from "./fixtures/keyboard";
import { isRenderRequest } from "./fixtures/realtime";
import { EVIDENCE, HIDE_DEV_INDICATOR } from "./fixtures/webhook-panel";

/*
 * The error boundaries outside /w/ (#763). The account page plans an account deletion from every
 * membership, and past 200 of them it fails closed rather than plan from a shortened list
 * (MAX_MEMBERSHIPS in src/lib/data/account.ts). That is a real failed read a test can cause with
 * data alone, so the account boundary stands in for the others: /app, /account/messages,
 * /account/deleted, /sign-in, /docs, and the root boundary render the same component (RouteError
 * in src/components/app/error-panel.tsx) with their own copy.
 */

// With the personal workspace every account gets, one more than MAX_MEMBERSHIPS, which lives in a
// server-only module this spec cannot import.
const EXTRA_WORKSPACES = 200;

async function joinExtraWorkspaces(user: SyntheticUser): Promise<void> {
  const admin = adminClient();
  const { data, error } = await admin
    .from("workspaces")
    .insert(Array.from({ length: EXTRA_WORKSPACES }, (_, index) => ({ name: `Error boundary ${index + 1}`, created_by: user.id })))
    .select("id");
  if (error) throw new Error(`Creating the extra workspaces failed (code ${error.code}).`);
  const { error: memberError } = await admin
    .from("workspace_members")
    .insert(data.map(({ id }) => ({ workspace_id: id, user_id: user.id, role: "owner" as const })));
  if (memberError) throw new Error(`Joining the extra workspaces failed (code ${memberError.code}).`);
}

/** Deletes every workspace the user created except the personal one, and their memberships by cascade. */
async function leaveExtraWorkspaces(user: SyntheticUser): Promise<void> {
  const { error } = await adminClient().from("workspaces").delete().eq("created_by", user.id).eq("is_personal", false);
  if (error) throw new Error(`Deleting the extra workspaces failed (code ${error.code}).`);
}

test.describe("error boundaries outside the workspace", () => {
  // Evidence (PW_PR_EVIDENCE=1): one size, reduced motion, so the base commit and this branch compare.
  test.use(EVIDENCE ? { viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" } : {});

  test("a failed read on the account page shows the error with a reference, takes focus, and its retry shows it ran and recovers", async ({ browser }) => {
    const user = await createSyntheticUser("error-boundary");
    const context = await browser.newContext({ storageState: { cookies: user.cookies, origins: [] } });
    try {
      await joinExtraWorkspaces(user);
      const page = await context.newPage();
      await page.goto("/account");

      if (EVIDENCE) {
        // Taken before any assertion, so the same scenario captures the page before this change too.
        await page.waitForLoadState("networkidle");
        await page.screenshot({ path: "pr-evidence/account-read-failed.png", animations: "disabled", style: HIDE_DEV_INDICATOR });
      }

      const heading = page.getByRole("heading", { level: 1, name: "Your account could not be loaded" });
      await expect(heading).toBeVisible();
      const alert = page.getByRole("alert").filter({ has: heading });
      // The digest Next.js logs with the server error, never the error's own message.
      await expect(alert.getByRole("code")).toHaveText(/^\S+$/);
      await expect(alert).not.toContainText("Too many memberships");
      await expectHydrated(page);
      await expect(heading).toBeFocused();
      // Next's development tools (`nextjs-portal`, dev server only) add a docs link ahead of the
      // page's content once a page has an error. axe takes it for the page's first link, ahead of
      // the skip link, and then reports the skip link as content outside a landmark. The production
      // server CI runs has no such element, so this only keeps a local dev run scanning the app.
      await page.locator("nextjs-portal").evaluateAll((portals) => portals.forEach((portal) => portal.remove()));
      await expectNoAxeViolations(page);

      // Keyboard only: one Tab from the focused heading reaches the retry.
      const retry = alert.getByRole("button", { name: "Try again" });
      const retryStatus = page.getByRole("main").getByRole("status");
      await tabTo(page, retry, 1);

      // A retry that fails again. The read is held while the pending state is checked, then fails
      // as before, so the panel that comes back is the same one and only the pending state shows
      // that the retry ran.
      const held = Promise.withResolvers<void>();
      await page.route(
        (url) => url.pathname === "/account",
        async (route) => {
          if (!isRenderRequest(route.request(), "/account")) return route.fallback();
          await held.promise;
          return route.continue();
        },
      );
      await page.keyboard.press("Enter");
      await expect(retry).toHaveAttribute("aria-disabled", "true");
      await expect(retryStatus).toHaveText("Trying again");
      if (EVIDENCE) {
        await page.screenshot({ path: "pr-evidence/account-retrying.png", animations: "disabled", style: HIDE_DEV_INDICATOR });
      }
      held.resolve();
      await expect(retryStatus).toHaveText("");
      await expect(retry).not.toHaveAttribute("aria-disabled");
      await expect(heading).toBeVisible();

      // With the extra memberships gone, the next retry reads the account. Focus stays on the
      // retry, or is back on the heading if the boundary mounted the panel again: one Tab at most.
      await leaveExtraWorkspaces(user);
      await tabTo(page, retry, 1);
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 2, name: "Sign-in details" })).toBeVisible();
      await expect(heading).toHaveCount(0);
    } finally {
      await context.close();
      await leaveExtraWorkspaces(user);
      await removeSyntheticUser(user);
    }
  });
});
