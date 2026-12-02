import { test, type Browser, type Page } from "@playwright/test";

import { createSyntheticUser, expect, ownerTest, removeSyntheticUser, STORAGE_STATE } from "./fixtures/auth";
import { expectNoAxeViolations } from "./fixtures/axe";
import { adminClient, createTestWorkspace, deleteTestWorkspace, personalWorkspace, type TestWorkspace } from "./fixtures/db";
import { expectHydrated } from "./fixtures/hydration";
import { tabTo } from "./fixtures/keyboard";
import { combobox, openWith, option, palette, trigger } from "./fixtures/palette";
import { claimHandle } from "./fixtures/public-pages";
import { markAsDemoAccount, standInForGitHub } from "./fixtures/sign-in";

// Workspace addresses in the signed-in app (#703): /w/<handle> once a workspace has claimed a
// handle, /w/<workspace ID> otherwise, and every older address of the workspace answers its members
// with a 307 to the current one. Each test creates its own workspaces, and handles are built from
// their random slugs, so tests run in any order and never claim each other's handles.

const VIEWPORT = { width: 1366, height: 900 };

/**
 * The status and Location (path and query) of a GET of `path` in the page's session, not followed.
 * Without `headers` it sends no Sec-Fetch-Dest, as curl and link checkers do.
 */
async function readRedirect(
  page: Page,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; location: string | null }> {
  const response = await page.request.get(path, { maxRedirects: 0, headers });
  const location = response.headers()["location"];
  if (location === undefined) return { status: response.status(), location: null };
  const target = new URL(location, "http://localhost");
  return { status: response.status(), location: `${target.pathname}${target.search}` };
}

/** Removes a member, so the workspace's other members stay and this one is an outsider. */
async function removeMember(workspace: TestWorkspace, userId: string): Promise<void> {
  const { error } = await adminClient().from("workspace_members").delete().eq("workspace_id", workspace.id).eq("user_id", userId);
  if (error) throw new Error(`Removing the member failed (code ${error.code}).`);
}

async function removeHandle(workspace: TestWorkspace): Promise<void> {
  const { data, error } = await adminClient().rpc("remove_workspace_handle", {
    p_workspace_id: workspace.id,
    p_actor_id: workspace.ownerId,
  });
  if (error) throw new Error(`Removing the handle failed (code ${error.code}).`);
  if (data !== "removed") throw new Error(`Removing the handle answered ${data}.`);
}

/**
 * Opens `path` and expects every visible link into a workspace to use `address`. The workspace
 * switcher's list is hidden until opened, so other workspaces' links are not counted.
 */
async function expectLinksAt(page: Page, path: string, heading: string | RegExp, address: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
  const nav = page.getByRole("navigation", { name: "Workspace" });
  await expect(nav.getByRole("link", { name: "Timeline" })).toHaveAttribute("href", `/w/${address}/timeline`);
  const hrefs = await page.getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));
  const workspaceLinks = hrefs.filter((href) => href.startsWith("/w/"));
  expect(workspaceLinks.length).toBeGreaterThan(0);
  const atAddress = new RegExp(`^/w/${address}(?:[/?#]|$)`);
  expect(workspaceLinks.filter((href) => !atAddress.test(href))).toEqual([]);
}

/** The workspace the switcher names as current. */
function switcher(page: Page) {
  return page.getByRole("button", { name: /^Workspace: / });
}

async function asViewer(browser: Browser, check: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ storageState: STORAGE_STATE.viewer, viewport: VIEWPORT });
  try {
    await check(await context.newPage());
  } finally {
    await context.close();
  }
}

ownerTest.describe("workspace addresses as a member", () => {
  ownerTest.use({ viewport: VIEWPORT });

  ownerTest("a workspace without a handle answers at its ID and links with it", async ({ page }) => {
    const workspace = await createTestWorkspace("Address without handle");
    try {
      expect(await readRedirect(page, `/w/${workspace.slug}/timeline`)).toEqual({ status: 200, location: null });
      await expectLinksAt(page, `/w/${workspace.slug}/timeline`, "Timeline", workspace.slug);
      await expectLinksAt(page, `/w/${workspace.slug}/settings`, "Settings", workspace.slug);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("claiming a handle moves Settings and every link in the app to it", async ({ page }) => {
    const workspace = await createTestWorkspace("Address claim");
    try {
      const handle = `labs-${workspace.slug}`;
      await page.goto(`/w/${workspace.slug}/settings`);
      const section = page.getByRole("region", { name: "Public handle" });
      const field = section.getByRole("textbox", { name: "Handle" });
      await expectHydrated(page);

      // Keyboard only: Tab to the field, type, Tab to Save handle, and press Enter.
      await page.locator("body").focus();
      await tabTo(page, field, 40);
      await page.keyboard.type(handle);
      await page.keyboard.press("Tab");
      await expect(section.getByRole("button", { name: "Save handle" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(`/w/${handle}/settings`);
      await expect(field).toBeFocused();
      await expectNoAxeViolations(page);

      const year = new Date().getUTCFullYear();
      for (const [section, heading] of [
        ["timeline", "Timeline"],
        ["dashboard", "Dashboard"],
        ["connections", "Connections"],
        ["alerts", "Alerts"],
        ["alerts/settings", "Alert settings"],
        ["projects", "Projects"],
        ["settings", "Settings"],
        [`year/${year}`, new RegExp(String(year))],
      ] as const) {
        await expectLinksAt(page, `/w/${handle}/${section}`, heading, handle);
      }

      // The switcher marks this workspace at its handle address.
      await page.goto(`/w/${handle}/timeline`);
      await expectHydrated(page);
      await switcher(page).click();
      await expect(page.getByRole("link", { name: `${workspace.name} Current` })).toHaveAttribute("href", `/w/${handle}/timeline`);
      await page.keyboard.press("Escape");

      // The command palette's pages go to the handle address.
      await openWith(palette(page), () => trigger(page).click());
      await combobox(page).fill("Year in review");
      await expect(option(page, "Year in review", "Page")).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(`/w/${handle}/year/${year}`);

      // The account page links to the workspace that needs another owner at its handle address.
      await page.goto("/account");
      await expect(
        page.getByRole("list", { name: "Workspaces that need another owner" }).getByRole("link", { name: workspace.name, exact: true }),
      ).toHaveAttribute("href", `/w/${handle}/settings`);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("the ID address and released handles answer 307 to the current address", async ({ page }) => {
    const workspace = await createTestWorkspace("Address redirects");
    try {
      const first = `labs-${workspace.slug}`;
      const second = `two-${workspace.slug}`;
      await claimHandle(workspace, first);

      // The alert emails link every alert email carries (emailPreferenceUrl) uses the workspace ID.
      // The query moves with it, the browser keeps the fragment, and the page lands on the section.
      expect(await readRedirect(page, `/w/${workspace.slug}/alerts/settings?rulesAfter=x`)).toEqual({
        status: 307,
        location: `/w/${first}/alerts/settings?rulesAfter=x`,
      });
      await page.goto(`/w/${workspace.slug}/alerts/settings?rulesAfter=x#alert-emails`);
      await expect(page).toHaveURL(`/w/${first}/alerts/settings?rulesAfter=x#alert-emails`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Alert settings");
      await expect(page.getByRole("heading", { name: "Alert emails" })).toBeInViewport();
      await expectHydrated(page);
      await expectNoAxeViolations(page);

      // Keyboard only on the page the redirect reached: the nav leads on at the current address.
      await page.locator("body").focus();
      const alerts = page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Alerts" });
      await tabTo(page, alerts, 30);
      await expect(alerts).toHaveAttribute("href", `/w/${first}/alerts`);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(`/w/${first}/alerts`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Alerts");

      // Timeline, alerts, and connections links in channel messages (workspaceLinks) use the ID too.
      for (const section of ["timeline", "alerts", "connections"]) {
        expect(await readRedirect(page, `/w/${workspace.slug}/${section}`)).toEqual({ status: 307, location: `/w/${first}/${section}` });
      }

      // The proxy reads Sec-Fetch-Dest, which Next passes through (it strips `rsc`): a document load
      // gets the 307, and a client navigation or prefetch (`empty`) skips the lookup and opens the
      // page at the address it asked for.
      expect(await readRedirect(page, `/w/${workspace.slug}/timeline`, { "Sec-Fetch-Dest": "document" })).toEqual({
        status: 307,
        location: `/w/${first}/timeline`,
      });
      expect(await readRedirect(page, `/w/${workspace.slug}/timeline`, { "Sec-Fetch-Dest": "empty" })).toEqual({
        status: 200,
        location: null,
      });

      // A changed handle sends its old address to the new one.
      await claimHandle(workspace, second);
      expect(await readRedirect(page, `/w/${first}/timeline`)).toEqual({ status: 307, location: `/w/${second}/timeline` });
      expect(await readRedirect(page, `/w/${second}/timeline`)).toEqual({ status: 200, location: null });

      // Without a handle, both old handles send members back to the workspace ID address.
      await removeHandle(workspace);
      for (const old of [first, second]) {
        expect(await readRedirect(page, `/w/${old}/timeline`)).toEqual({ status: 307, location: `/w/${workspace.slug}/timeline` });
      }
      expect(await readRedirect(page, `/w/${workspace.slug}/timeline`)).toEqual({ status: 200, location: null });
      await page.goto(`/w/${first}/timeline`);
      await expect(page).toHaveURL(`/w/${workspace.slug}/timeline`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Timeline");
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("a non-member and an unknown address get the same not found, with no redirect", async ({ page }) => {
    // A workspace the viewer owns and the e2e owner has left.
    const outside = await createTestWorkspace("Address outside");
    try {
      const handle = `outside-${outside.slug}`;
      await claimHandle(outside, handle);
      const { error } = await adminClient()
        .from("workspace_members")
        .update({ role: "owner" })
        .eq("workspace_id", outside.id)
        .eq("user_id", outside.viewerId);
      if (error) throw new Error(`Making the viewer an owner failed (code ${error.code}).`);
      await removeMember(outside, outside.ownerId);

      const answers: { status: number; location: string | null }[] = [];
      for (const path of [`/w/${handle}/timeline`, `/w/${outside.slug}/timeline`, `/w/nobody-${outside.slug}/timeline`]) {
        answers.push(await readRedirect(page, path));
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("We could not find that workspace");
        await expect(page).toHaveURL(path);
      }
      // The same answer for all three, whatever status the streamed not found page has, and no
      // Location, so the answer never tells a held address from one nobody holds.
      expect(answers[0]?.location).toBeNull();
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
      await expectNoAxeViolations(page);
    } finally {
      await deleteTestWorkspace(outside);
    }
  });

  ownerTest("a released handle another workspace claimed opens the workspace each member belongs to", async ({ page, browser }) => {
    const released = await createTestWorkspace("Address released");
    const claimed = await createTestWorkspace("Address claimed");
    try {
      // The viewer belongs to the workspace that released the handle only; the owner to both.
      await removeMember(claimed, claimed.viewerId);
      const handle = `shared-${released.slug}`;
      const moved = `moved-${released.slug}`;
      await claimHandle(released, handle);
      await claimHandle(released, moved);
      await claimHandle(claimed, handle);

      await page.goto(`/w/${handle}`);
      await expect(page).toHaveURL(`/w/${handle}/timeline`);
      await expect(switcher(page)).toHaveAccessibleName(`Workspace: ${claimed.name}`);

      await asViewer(browser, async (viewerPage) => {
        expect(await readRedirect(viewerPage, `/w/${handle}`)).toEqual({ status: 307, location: `/w/${moved}` });
        await viewerPage.goto(`/w/${handle}`);
        await expect(viewerPage).toHaveURL(`/w/${moved}/timeline`);
        await expect(switcher(viewerPage)).toHaveAccessibleName(`Workspace: ${released.name}`);
      });
    } finally {
      await deleteTestWorkspace(released);
      await deleteTestWorkspace(claimed);
    }
  });

  ownerTest("a form rendered before a handle change still saves after it", async ({ page, context }) => {
    const workspace = await createTestWorkspace("Address stale form");
    try {
      const first = `labs-${workspace.slug}`;
      const second = `two-${workspace.slug}`;
      await claimHandle(workspace, first);
      await page.goto(`/w/${first}/settings`);
      await expectHydrated(page);

      // A second tab changes the handle while this one still shows the old address.
      const other = await context.newPage();
      await other.goto(`/w/${first}/settings`);
      const section = other.getByRole("region", { name: "Public handle" });
      await section.getByRole("textbox", { name: "Handle" }).fill(second);
      await section.getByRole("button", { name: "Save handle" }).click();
      await other.getByRole("dialog", { name: `Change the handle to ${second}?` }).getByRole("button", { name: "Change handle" }).click();
      await expect(other).toHaveURL(`/w/${second}/settings`);
      await other.close();

      const renamed = `${workspace.name} renamed`;
      await page.getByRole("textbox", { name: "Workspace name" }).fill(renamed);
      await page.getByRole("button", { name: "Save name" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Workspace renamed." })).toBeVisible();
      const { data, error } = await adminClient().from("workspaces").select("name").eq("id", workspace.id).single();
      if (error) throw new Error(`Reading the workspace failed (code ${error.code}).`);
      expect(data.name).toBe(renamed);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });
});

test.describe("workspace addresses signed out", () => {
  test.use({ viewport: VIEWPORT });

  test("a handle address asks to sign in and then opens the workspace at its current address", async ({ page }) => {
    const user = await createSyntheticUser("handle-sign-in");
    try {
      await markAsDemoAccount(user);
      const workspace = await personalWorkspace(user.id);
      const setHandle = async (handle: string) => {
        const { data, error } = await adminClient().rpc("set_workspace_handle", {
          p_workspace_id: workspace.id,
          p_actor_id: user.id,
          p_handle: handle,
        });
        if (error) throw new Error(`Claiming the handle failed (code ${error.code}).`);
        if (data !== "saved") throw new Error(`Claiming the handle answered ${data}.`);
      };
      const first = `home-${workspace.slug}`;
      const second = `home-two-${workspace.slug}`;
      await setHandle(first);
      const sent = await standInForGitHub(page, user);

      await page.goto(`/w/${first}/timeline`);
      await expect(page).toHaveURL(`/sign-in?next=${encodeURIComponent(`/w/${first}/timeline`)}`);
      await expectHydrated(page);

      // The handle changes while the visitor is signing in, so the address they asked for is old.
      await setHandle(second);
      await page.getByRole("button", { name: "Continue with GitHub" }).click();
      await expect(page).toHaveURL(`/w/${second}/timeline`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Timeline");
      expect(sent).toEqual([`/w/${first}/timeline`]);
    } finally {
      await removeSyntheticUser(user);
    }
  });
});
