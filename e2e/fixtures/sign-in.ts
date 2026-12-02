import type { Page } from "@playwright/test";

import { DEMO_USER_MARKER, demoSignInLink } from "../../src/lib/demo/sign-in";

import { authAdminClient, authEnv, type SyntheticUser } from "./auth";

/*
 * Signing in through the app's own sign-in page without GitHub (#358). GitHub cannot run here: the
 * local stack has no GitHub OAuth app, and Supabase Auth's code exchange runs on the server, out of
 * the test's reach. So the browser is stopped at Supabase Auth's authorize request, the `next` the
 * app put in its redirect_to is read, and GitHub and /auth/callback are stood in for by the
 * one-time sign-in link /auth/confirm consumes (#260), which checks `next` with safeNextPath and
 * redirects to it as /auth/callback does. That link only signs in an account with the demo marker
 * (`markAsDemoAccount`), so use it with a throwaway user removed afterwards. Every other step is
 * the app's own: the proxy redirect, the sign-in page, its form, and the landing page.
 */

/**
 * Answers Supabase Auth's authorize requests for GitHub, signing `user` in, and records the `next`
 * of each. With no user, the request stops at a stand-in page.
 */
export async function standInForGitHub(page: Page, user: SyntheticUser | null): Promise<string[]> {
  const sent: string[] = [];
  await page.route(
    (url) => url.pathname === "/auth/v1/authorize",
    async (route) => {
      const redirectTo = new URL(new URL(route.request().url()).searchParams.get("redirect_to") ?? "");
      const next = redirectTo.searchParams.get("next") ?? "";
      sent.push(next);
      if (user === null) {
        await route.fulfill({ status: 200, contentType: "text/plain", body: "GitHub stand-in" });
        return;
      }
      const location = await demoSignInLink(authAdminClient(authEnv()), { email: user.email, origin: redirectTo.origin, next });
      await route.fulfill({ status: 303, headers: { location } });
    },
  );
  return sent;
}

/** Lets the one-time sign-in link sign `user` in. */
export async function markAsDemoAccount(user: SyntheticUser): Promise<void> {
  const { error } = await authAdminClient(authEnv()).auth.admin.updateUserById(user.id, { app_metadata: { [DEMO_USER_MARKER]: true } });
  if (error) throw new Error(`Marking ${user.email} for the sign-in link failed: ${error.message}`);
}
