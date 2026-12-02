import { test, type APIRequest, type Page } from "@playwright/test";

import type { Database } from "../src/lib/supabase/database.types";

import { E2E_USERS, createSyntheticUser, expect, ownerTest, removeSyntheticUser, viewerTest } from "./fixtures/auth";
import { expectNoAxeViolations } from "./fixtures/axe";
import { adminClient, createTestWorkspace, cronSecret, deleteTestWorkspace } from "./fixtures/db";
import { ADMIN_LINK_NAME, expectTopRowFits } from "./fixtures/header";
import { expectHydrated } from "./fixtures/hydration";
import { tabTo } from "./fixtures/keyboard";
import { combobox, openWith, option, optionsOfKind, palette, resultCount, trigger } from "./fixtures/palette";

// playwright.config.ts names the e2e owner, and only the owner, in STACKDASH_SUPER_ADMIN_EMAILS.

const OWNER_ACCOUNT = `Account: ${E2E_USERS.owner.userName}`;

function adminLink(page: Page) {
  return page.getByRole("banner").getByRole("link", { name: ADMIN_LINK_NAME });
}

function accountLink(page: Page) {
  return page.getByRole("banner").getByRole("link", { name: OWNER_ACCOUNT, exact: true });
}

/**
 * Opens the palette, searches "open admin", and takes the Admin page result to the overview. The
 * result is found by label and kind, not by counting: the owner belongs to every spec's test
 * workspace, and one named with "admin" also matches. The Admin page still comes first, because
 * ties keep the list's own order and pages come before workspaces.
 */
async function openAdminFromPalette(page: Page): Promise<void> {
  await openWith(palette(page), () => trigger(page).click());
  await combobox(page).fill("open admin");
  const admin = option(page, "Admin", "Page");
  await expect(admin).toHaveAccessibleDescription("Page");
  await expect(admin).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/app/admin");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Instance overview");
}

ownerTest.describe("the instance overview as a super admin", () => {
  ownerTest("shows each section, counts a new workspace's members and events, and never shows a secret", async ({ page }) => {
    const workspace = await createTestWorkspace("Instance overview");
    try {
      const { error } = await adminClient()
        .from("activity_events")
        .insert(
          [1, 2, 3].map((n) => ({
            workspace_id: workspace.id,
            type_id: "stackdash.daily_summary",
            severity: "info" as const,
            title: "Daily summary",
            occurred_at: new Date(Date.UTC(2026, 10, n)).toISOString(),
            dedupe_key: `admin-overview-${workspace.id}-${n}`,
          })),
        );
      if (error) throw new Error(`Seeding events failed (code ${error.code}).`);

      const response = await page.goto("/app/admin");
      expect(response?.status()).toBe(200);
      await expect(page).toHaveTitle("Instance overview · StackDash");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Instance overview");
      for (const section of ["Usage", "Activation", "Configuration", "Providers", "Background jobs", "Workspaces", "Deployment"]) {
        await expect(page.getByRole("heading", { level: 2, name: section })).toBeVisible();
      }

      // Newest first, so the workspace this test just made is on the first page: two members
      // (owner and viewer), no connections, three events.
      const row = page.getByRole("region", { name: "Workspace figures" }).getByRole("row").filter({ hasText: workspace.name });
      await expect(row.getByRole("cell")).toHaveText([/./, "2", "0", "3"]);

      const settings = page.getByRole("region", { name: "Settings" });
      await expect(settings.getByRole("row", { name: /Scheduler secret/ })).toContainText("Set");
      await expect(settings.getByRole("row", { name: /Simulated providers/ })).toContainText("On");
      expect(await page.content()).not.toContain(cronSecret());

      await expectNoAxeViolations(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("reaches the overview from the workspace header's Admin link, by keyboard", async ({ page }) => {
    const workspace = await createTestWorkspace("Header link");
    try {
      await page.goto(`/w/${workspace.slug}/timeline`);
      await expect(adminLink(page)).toHaveAttribute("href", "/app/admin");
      await expectNoAxeViolations(page);

      await expectHydrated(page);
      await tabTo(page, adminLink(page), 10);
      await expect(adminLink(page)).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL("/app/admin");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Instance overview");
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("reaches the overview from the command palette as \"open admin\"", async ({ page }) => {
    const workspace = await createTestWorkspace("Palette overview");
    try {
      await page.goto(`/w/${workspace.slug}/timeline`);
      await openAdminFromPalette(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("keeps the Admin link off a phone's header row, and the palette still reaches the overview there", async ({ page }) => {
    const workspace = await createTestWorkspace("Phone header");
    try {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(`/w/${workspace.slug}/timeline`);
      await expect(accountLink(page)).toBeVisible();
      await expect(adminLink(page)).toBeHidden();
      await expectTopRowFits(page, OWNER_ACCOUNT);
      await openAdminFromPalette(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  // The link starts at lg: below it, the role badge and the account name leave the workspace
  // switcher too little room beside it (#364).
  ownerTest("shows the Admin link from the lg breakpoint, with the workspace name still in full", async ({ page }) => {
    const workspace = await createTestWorkspace("Header breakpoint");
    try {
      const switcherName = page.getByRole("banner").getByRole("button", { name: /^Workspace: / }).getByText(workspace.name, { exact: true });
      const nameFits = () => switcherName.evaluate((element) => element.scrollWidth <= element.clientWidth);

      await page.setViewportSize({ width: 1023, height: 720 });
      await page.goto(`/w/${workspace.slug}/timeline`);
      await expect(accountLink(page)).toBeVisible();
      await expect(adminLink(page)).toBeHidden();
      await expectTopRowFits(page, OWNER_ACCOUNT);
      expect(await nameFits()).toBe(true);

      await page.setViewportSize({ width: 1024, height: 720 });
      await expect(adminLink(page)).toBeVisible();
      await expectTopRowFits(page, OWNER_ACCOUNT, { adminLink: true });
      expect(await nameFits()).toBe(true);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  // Exact figures are proved in pgTAP (46_admin_activation.test.sql): other specs create accounts
  // in parallel, so here only the shape, the period switch, and accessibility are checked.
  ownerTest("shows activation for both steps over 30 days, and switches to 7 days by keyboard", async ({ page }) => {
    // A brand new account, so someone signed up in every period whatever else the database holds.
    const newcomer = await createSyntheticUser("activation");
    try {
      await page.goto("/app/admin");
      const panel = page.getByRole("region", { name: "Activation", exact: true });
      const periods = panel.getByRole("navigation", { name: "Activation period" });
      const steps = page.getByRole("region", { name: "Time to first value" }).getByRole("rowheader");
      await expect(panel).toContainText("People who signed up in the last 30 days");
      await expect(periods.getByRole("link", { name: "Last 30 days" })).toHaveAttribute("aria-current", "true");
      await expect(steps).toHaveText(["First connection", "First alert rule"]);
      await expectNoAxeViolations(page);

      await expectHydrated(page);
      const sevenDays = periods.getByRole("link", { name: "Last 7 days" });
      await tabTo(page, sevenDays, 15);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL("/app/admin?period=7#activation");
      await expect(panel).toContainText("People who signed up in the last 7 days");
      await expect(sevenDays).toHaveAttribute("aria-current", "true");
      await expect(periods.getByRole("link", { name: "Last 30 days" })).not.toHaveAttribute("aria-current");
      await expect(steps).toHaveText(["First connection", "First alert rule"]);
      await expectNoAxeViolations(page);
    } finally {
      await removeSyntheticUser(newcomer);
    }
  });

  ownerTest("keeps the workspace page when the period changes, and the period when the page changes", async ({ page }) => {
    // Any `after` is kept in the links; one that is not a real cursor shows the first page.
    await page.goto("/app/admin?period=7&after=page-two");
    const periods = page.getByRole("navigation", { name: "Activation period" });
    await expect(periods.getByRole("link", { name: "Last 90 days" })).toHaveAttribute("href", "/app/admin?period=90&after=page-two#activation");
    await expect(page.getByRole("navigation", { name: "Workspace pages" }).getByRole("link", { name: "Show the newest workspaces" })).toHaveAttribute(
      "href",
      "/app/admin?period=7",
    );
  });
});

// The scheduler's heartbeat is one row for the whole instance (scheduler_heartbeat, #762), so the
// tests below set it in turn, in one worker, and put back what was there. Nothing else in the
// `chromium` project writes it: every spec that runs the tick is in `instance-wide`, which waits for
// this one (playwright.config.ts). A local tick watcher or pg_cron against the same database moves
// it forward meanwhile, which the stopped and failing states wait out.
type Heartbeat = Pick<Database["public"]["Tables"]["scheduler_heartbeat"]["Row"], "last_tick_started_at" | "last_tick_finished_at">;

async function readHeartbeat(): Promise<Heartbeat | null> {
  const { data, error } = await adminClient().from("scheduler_heartbeat").select("last_tick_started_at, last_tick_finished_at").maybeSingle();
  if (error) throw new Error(`Reading the scheduler heartbeat failed (code ${error.code}).`);
  return data;
}

/** Sets the heartbeat to exactly `heartbeat`, or removes it, which no tick can do: a tick only moves it forward. */
async function setHeartbeat(heartbeat: Heartbeat | null): Promise<void> {
  const { error } =
    heartbeat === null
      ? await adminClient().from("scheduler_heartbeat").delete().eq("id", true)
      : await adminClient().from("scheduler_heartbeat").upsert({ id: true, ...heartbeat });
  if (error) throw new Error(`Writing the scheduler heartbeat failed (code ${error.code}).`);
}

/** GET /api/health as an uptime monitor calls it: with no session. */
async function checkHealth(request: APIRequest): Promise<{ status: number; cacheControl: string | undefined; body: unknown }> {
  const monitor = await request.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const response = await monitor.get("/api/health");
    return { status: response.status(), cacheControl: response.headers()["cache-control"], body: await response.json() };
  } finally {
    await monitor.dispose();
  }
}

/** The Background jobs panel's checks: the scheduler's, then the queue's. */
function jobChecks(page: Page) {
  return page.getByRole("region", { name: "Background jobs" }).getByRole("definition");
}

/** The sentence above the panels: "Nothing needs attention." or "2 items need attention: A and B." */
function attentionSummary(page: Page) {
  return page.getByText(/^(Nothing needs attention|\d+ items? needs? attention: .+)\.$/);
}

ownerTest.describe("the scheduler on the instance overview and at /api/health", () => {
  ownerTest.describe.configure({ mode: "serial" });

  ownerTest("is stopped, and the health route answers 503, when no tick started in the last 5 minutes", async ({ page, playwright }) => {
    const original = await readHeartbeat();
    try {
      const startedAt = new Date(Date.now() - 60 * 60_000);
      // A tick from elsewhere between the write and the reads moves the heartbeat forward again, so
      // the attempt is repeated whole.
      await expect(async () => {
        await setHeartbeat({
          last_tick_started_at: startedAt.toISOString(),
          last_tick_finished_at: new Date(startedAt.getTime() + 3_000).toISOString(),
        });
        await page.goto("/app/admin");
        await expect(jobChecks(page).getByText("Needs attention: Stopped", { exact: true })).toBeVisible({ timeout: 2_000 });
        expect(await checkHealth(playwright.request)).toEqual({ status: 503, cacheControl: "no-store", body: { database: "ok", scheduler: "stopped" } });
      }).toPass({ timeout: 60_000 });

      await expect(jobChecks(page).filter({ hasText: "Stopped" })).toContainText("No tick has started in the last 5 minutes");
      await expect(attentionSummary(page)).toContainText("Scheduler");
      await expectNoAxeViolations(page);
    } finally {
      await setHeartbeat(original);
    }
  });

  ownerTest("is failing, and the health route answers 503, when ticks start and none finished in the 5 minutes before the last one", async ({ page, playwright }) => {
    const original = await readHeartbeat();
    try {
      // A tick from elsewhere that finishes between the write and the reads makes ticks finish
      // again, so the attempt is repeated whole.
      await expect(async () => {
        const startedAt = new Date(Date.now() - 20_000);
        await setHeartbeat({
          last_tick_started_at: startedAt.toISOString(),
          last_tick_finished_at: new Date(startedAt.getTime() - 10 * 60_000).toISOString(),
        });
        await page.goto("/app/admin");
        await expect(jobChecks(page).getByText("Needs attention: Failing", { exact: true })).toBeVisible({ timeout: 2_000 });
        expect(await checkHealth(playwright.request)).toEqual({ status: 503, cacheControl: "no-store", body: { database: "ok", scheduler: "failing" } });
      }).toPass({ timeout: 60_000 });

      await expect(jobChecks(page).filter({ hasText: "Failing" })).toContainText("Search the server logs for jobs.tick.failed");
      await expect(attentionSummary(page)).toContainText("Scheduler");
      await expectNoAxeViolations(page);
    } finally {
      await setHeartbeat(original);
    }
  });

  ownerTest("is running, and the health route answers 200, while ticks start and finish", async ({ page, playwright }) => {
    const original = await readHeartbeat();
    try {
      // What a tick records once it finished; one from elsewhere only moves it forward. A start
      // alone would keep whatever finish the row held, which may be far enough behind to fail.
      const finishedAt = new Date();
      const { error } = await adminClient().rpc("record_scheduler_tick", {
        p_started_at: new Date(finishedAt.getTime() - 3_000).toISOString(),
        p_finished_at: finishedAt.toISOString(),
      });
      if (error) throw new Error(`Recording a tick failed (code ${error.code}).`);

      await page.goto("/app/admin");
      const scheduler = jobChecks(page).filter({ hasText: "Last tick started" });
      await expect(scheduler.getByText("Running", { exact: true })).toBeVisible();
      await expect(attentionSummary(page)).not.toContainText("Scheduler");
      expect(await checkHealth(playwright.request)).toEqual({ status: 200, cacheControl: "no-store", body: { database: "ok", scheduler: "running" } });
      await expectNoAxeViolations(page);
    } finally {
      await setHeartbeat(original);
    }
  });
});

// Headers that would tell /app/admin apart from a missing path: a proxy rewrite shows in both (#374).
const REWRITE_HEADERS = ["x-middleware-rewrite", "x-nextjs-rewritten-path"] as const;

function rewriteHeaders(headers: Record<string, string>): Record<string, string | undefined> {
  return Object.fromEntries(REWRITE_HEADERS.map((name) => [name, headers[name]]));
}

viewerTest("a signed-in user who is not a super admin gets page not found", async ({ page }) => {
  const response = await page.goto("/app/admin");
  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle("Page not found · StackDash");
  await expect(page.getByRole("heading", { level: 1, name: "We could not find that page" })).toBeVisible();
  await expect(page.getByText("Instance overview")).toHaveCount(0);
});

viewerTest("a signed-in user who is not a super admin cannot tell the page from a missing one by its headers", async ({ page }) => {
  for (const headers of [{}, { RSC: "1" }]) {
    const admin = await page.request.get("/app/admin", { headers, maxRedirects: 0 });
    const missing = await page.request.get("/app/no-such-page", { headers, maxRedirects: 0 });
    expect(admin.status()).toBe(404);
    expect(missing.status()).toBe(404);
    expect(rewriteHeaders(admin.headers())).toEqual(rewriteHeaders(missing.headers()));
    expect(rewriteHeaders(admin.headers())).toEqual({ "x-middleware-rewrite": undefined, "x-nextjs-rewritten-path": undefined });
  }
});

ownerTest("the page's own route answers even a super admin as a missing path", async ({ page }) => {
  for (const headers of [{}, { RSC: "1" }]) {
    const route = await page.request.get("/super-admin", { headers, maxRedirects: 0 });
    const missing = await page.request.get("/super-admin/no-such-page", { headers, maxRedirects: 0 });
    expect(route.status()).toBe(404);
    expect(missing.status()).toBe(404);
    expect(rewriteHeaders(route.headers())).toEqual(rewriteHeaders(missing.headers()));
    expect(await route.text()).not.toContain("Instance overview");
  }
});

viewerTest("a signed-in user who is not a super admin is offered no way to the overview", async ({ page }) => {
  const workspace = await createTestWorkspace("Overview hidden");
  try {
    const response = await page.goto(`/w/${workspace.slug}/timeline`);
    // The whole streamed response, HTML and RSC payload, so a link hidden only by style would fail too.
    expect(await response?.text()).not.toContain("/app/admin");
    await expect(page.getByRole("banner").getByRole("link", { name: "Account" })).toBeVisible();
    await expect(adminLink(page)).toHaveCount(0);

    await openWith(palette(page), () => trigger(page).click());
    await combobox(page).fill("admin");
    // By kind: the viewer also belongs to other specs' workspaces, some named with "admin", and no
    // other page's label or keywords hold the word.
    await expect(resultCount(page)).toBeVisible();
    await expect(optionsOfKind(page, "Page")).toHaveCount(0);
  } finally {
    await deleteTestWorkspace(workspace);
  }
});

test("a signed-out visitor is sent to sign in and back", async ({ page }) => {
  await page.goto("/app/admin");
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fapp%2Fadmin$/);
});
