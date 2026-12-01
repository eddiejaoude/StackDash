import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page, Route } from "@playwright/test";

import { MIN_PROJECTION_DAYS } from "../src/lib/dashboard/projection";

import { expect, ownerTest, viewerTest } from "./fixtures/auth";
import { expectNoAxeViolations } from "./fixtures/axe";
import { makeConnectionsNotDue } from "./fixtures/connections";
import { adminClient, createTestWorkspace, cronSecret, deleteTestWorkspace, notDueForAMonth } from "./fixtures/db";
import { EVIDENCE, HIDE_DEV_INDICATOR } from "./fixtures/webhook-panel";

/*
 * "Explore with sample data" (#257): the web server simulates providers (playwright.config.ts), so
 * an empty workspace's timeline offers it to owners and admins. The action connects every simulated
 * provider and queues the workspace's history as one `sample_data` job (#676), so the timeline opens
 * on "Events are on their way", and the spec runs the job tick (POST /api/jobs/tick) to build three
 * weeks of history. The tick is instance-wide, so this spec runs in the `instance-wide` project
 * (playwright.config.ts), where another spec's tick can claim any due job. While the spec checks
 * the building state, the build is parked a month out, so no tick can build the history or run an
 * initial sync under it; once it is released, another spec's tick may build the history before
 * this one, which changes nothing the spec checks after that. Once the history is in, the spec
 * makes the connections not due (#621). With simulation off the control is absent; the server
 * always simulates in end-to-end runs, so `sampleDataRefusal`'s unit tests cover that case. Two
 * tabs that submit at once connect one set and queue one history between them, and the other tab
 * says why it added nothing (#287). The refusal sits on its own line under the row of actions, so
 * it never pushes them apart (#666).
 */

const SAMPLE_BUTTON = "Explore with sample data";
const ALREADY_CONNECTED =
  "This workspace already has connections. Sample data is only added to a workspace with none, so it never mixes with real data.";

/** Ticks until the workspace's sample data history is built; other workspaces' jobs may share a tick. */
async function tickUntilBuilt(page: Page, workspaceId: string): Promise<void> {
  const authorization = `Bearer ${cronSecret()}`;
  await expect(async () => {
    const response = await page.request.post("/api/jobs/tick", { headers: { Authorization: authorization }, timeout: 120_000 });
    expect(response.status()).toBe(200);
    // The build deletes its request once it is done.
    const { count, error } = await adminClient()
      .from("sample_data_requests")
      .select("workspace_id", { count: "exact", head: true })
      .eq("workspace_id", workspaceId);
    if (error) throw new Error(`Reading the sample data request failed (code ${error.code}).`);
    expect(count).toBe(0);
  }).toPass({ timeout: 180_000 });
}

/**
 * Queues the workspace's sample data build before anyone asks for it, parked a month out, so no
 * tick can claim it while the spec checks the building state. Asking for sample data then hands
 * this build its request (enqueue_sample_data_build takes the request of an open build no tick has
 * attempted), and the parked build holds the connections' initial syncs as it would on its own.
 */
async function parkSampleDataBuild(workspaceId: string): Promise<void> {
  const { error } = await adminClient().from("sync_jobs").insert({ workspace_id: workspaceId, kind: "sample_data", run_after: notDueForAMonth() });
  if (error) throw new Error(`Parking the sample data build failed (code ${error.code}).`);
}

/** Makes the parked, unattempted build due now, so the next tick runs it. */
async function releaseSampleDataBuild(workspaceId: string): Promise<void> {
  const { data, error } = await adminClient()
    .from("sync_jobs")
    .update({ run_after: new Date().toISOString() })
    .eq("workspace_id", workspaceId)
    .eq("kind", "sample_data")
    .eq("status", "queued")
    .eq("attempts", 0)
    .select("id");
  if (error) throw new Error(`Releasing the sample data build failed (code ${error.code}).`);
  if (data.length !== 1) throw new Error(`Expected the one parked sample data build to release, found ${data.length}: a tick claimed it early.`);
}

/** A connection whose first sync has not finished, so the workspace's timeline is still empty. */
async function seedPendingConnection(workspaceId: string): Promise<void> {
  const { error } = await adminClient().from("connections").insert({
    workspace_id: workspaceId,
    provider: "vercel",
    status: "active",
    granted_at: new Date().toISOString(),
    display_name: "Vercel e2e connection",
    poll_interval_seconds: 3600,
    next_sync_at: notDueForAMonth(),
  });
  if (error) throw new Error(`Seeding a connection failed (code ${error.code}).`);
}

/**
 * Each locator's element box relative to the viewport, or null when it renders no box, all read in
 * one task in the page so they describe the same frame. Read one by one (a `boundingBox()` each),
 * they can come from different frames of a scroll still under way: focusing the sample data button
 * smooth-scrolls it into view (`scroll-behavior: smooth` in globals.css), the refusal can arrive
 * before that scroll ends, and its last frames move the page a few px each, which once read two
 * tops in one row 2 px apart (#713).
 */
async function boxesOf(page: Page, locators: Locator[]): Promise<({ left: number; right: number; top: number; bottom: number } | null)[]> {
  const elements = await Promise.all(locators.map((locator) => locator.elementHandle()));
  try {
    return await page.evaluate(
      (measured) =>
        measured.map((element) => {
          if (element.getClientRects().length === 0) return null;
          const { left, right, top, bottom } = element.getBoundingClientRect();
          return { left, right, top, bottom };
        }),
      elements,
    );
  } finally {
    await Promise.all(elements.map((element) => element.dispose()));
  }
}

/**
 * The empty state's two actions centered in the card, side by side when `layout` is "row" and one
 * above the other when "stacked", with the refusal on its own line under both, and nothing on the
 * page scrolling sideways (#666).
 */
async function expectActionsAboveRefusal(page: Page, layout: "row" | "stacked"): Promise<void> {
  const empty = page.getByRole("region", { name: "No activity yet" });
  const [card, connect, sample, refusal] = await boxesOf(page, [
    empty,
    empty.getByRole("link", { name: "Connect a provider" }),
    empty.getByRole("button", { name: SAMPLE_BUTTON }),
    empty.getByRole("alert").getByText(ALREADY_CONNECTED),
  ]);
  if (!card || !connect || !sample || !refusal) throw new Error("Expected the card, both actions, and the refusal to be visible to measure.");
  const centerOf = (box: { left: number; right: number }) => (box.left + box.right) / 2;
  const cardCenter = centerOf(card);
  if (layout === "row") {
    expect(Math.abs(connect.top - sample.top)).toBeLessThan(1);
    // Next to each other, with no more than a gap between them, and the pair centered as one.
    const gap = sample.left - connect.right;
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThan(32);
    expect(Math.abs(centerOf({ left: connect.left, right: sample.right }) - cardCenter)).toBeLessThan(2);
  } else {
    expect(sample.top).toBeGreaterThanOrEqual(connect.bottom);
    expect(Math.abs(centerOf(connect) - cardCenter)).toBeLessThan(2);
    expect(Math.abs(centerOf(sample) - cardCenter)).toBeLessThan(2);
  }
  expect(refusal.top).toBeGreaterThanOrEqual(Math.max(connect.bottom, sample.bottom));
  expect(refusal.left).toBeGreaterThanOrEqual(card.left);
  expect(refusal.right).toBeLessThanOrEqual(card.right);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
}

/**
 * Opens the empty timeline in `tab`, presses the sample data button from the keyboard, and holds
 * the submit (a POST with a Next-Action header) before it leaves, for the caller to release. The
 * tab's Realtime socket is answered by nobody, so live updates stay off and the tab keeps showing
 * its own submit's outcome, rather than re-rendering with the other tab's connections.
 */
async function holdSampleDataSubmit(tab: Page, timelinePath: string): Promise<Route> {
  const held = Promise.withResolvers<Route>();
  await tab.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
  await tab.route(
    (url) => url.pathname === timelinePath,
    async (route) => {
      const request = route.request();
      if (request.method() === "POST" && request.headers()["next-action"] !== undefined) held.resolve(route);
      else await route.continue();
    },
  );
  await tab.goto(timelinePath);
  await tab.getByRole("region", { name: "No activity yet" }).getByRole("button", { name: SAMPLE_BUTTON }).focus();
  await tab.keyboard.press("Enter");
  return held.promise;
}

/** "added" once the tab shows the timeline with sample data, the message its submit answered with, or null while it runs. */
async function sampleDataOutcome(tab: Page): Promise<string | null> {
  if (new URL(tab.url()).searchParams.get("sample") === "added") return "added";
  const alerts = await tab.getByRole("region", { name: "No activity yet" }).getByRole("alert").allTextContents();
  const message = alerts.join("").trim();
  return message === "" ? null : message;
}

ownerTest.describe("sample data as the owner", () => {
  ownerTest("fills an empty workspace's timeline and dashboard from the keyboard, labeled simulated", async ({ page }) => {
    ownerTest.slow();
    const workspace = await createTestWorkspace("Sample data");
    try {
      await parkSampleDataBuild(workspace.id);
      await page.goto(`/w/${workspace.slug}/timeline`);
      const empty = page.getByRole("region", { name: "No activity yet" });
      await expect(empty).toBeVisible();
      await expect(empty.getByText(/explore with sample data: made-up activity from simulated providers, labeled Simulated/)).toBeVisible();
      const connect = empty.getByRole("link", { name: "Connect a provider" });
      const sample = empty.getByRole("button", { name: SAMPLE_BUTTON });
      await expect(connect).toBeVisible();
      await expect(sample).toBeVisible();
      if (EVIDENCE) {
        // The idle empty state, before any message, at the size the refusal evidence uses (#666).
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.screenshot({ path: "pr-evidence/after/sample-data-idle-1280.png", animations: "disabled", style: HIDE_DEV_INDICATOR });
        await empty.screenshot({ path: "pr-evidence/after/sample-data-idle-card-1280.png", animations: "disabled", style: HIDE_DEV_INDICATOR });
      }

      const scan = await new AxeBuilder({ page }).analyze();
      expect(scan.violations).toEqual([]);

      // Keyboard only: the sample data button follows the connect link, and Enter presses it.
      await connect.focus();
      await page.keyboard.press("Tab");
      await expect(sample).toBeFocused();
      // The empty workspace's header counts nothing, with its live channel up (#692).
      const indicator = page.getByRole("button", { name: /^Live updates/ });
      await expect(indicator).toHaveAccessibleName("Live updates, 0 connected");
      // What the dashboard can project depends on the UTC day the history ends, which is now.
      const askedAt = new Date();
      await page.keyboard.press("Enter");

      await expect(page).toHaveURL(`/w/${workspace.slug}/timeline?sample=added`, { timeout: 60_000 });
      // The action connected the providers and queued their history: nothing is built yet (#676).
      const building = page.getByRole("region", { name: "Events are on their way" });
      const status = building.getByRole("link", { name: "Check connection status" });
      await expect(status).toBeVisible();
      // The header counts every provider the action connected as the timeline opens, with no reload
      // (#692). Read once and before anything else: the new connections also bring a live refresh,
      // which would correct a stale header a moment later, and a retrying assertion or a slower
      // read would wait for that.
      const headerAsOpened = await indicator.ariaSnapshot();
      if (EVIDENCE) await page.screenshot({ path: "pr-evidence/after/sample-data-header-count-1280.png", animations: "disabled", style: HIDE_DEV_INDICATOR });
      // The action handed the parked build this request rather than queue a second one.
      const { data: request, error: requestError } = await adminClient()
        .from("sample_data_requests")
        .select("requested_at")
        .eq("workspace_id", workspace.id)
        .single();
      if (requestError) throw new Error(`Reading the sample data request failed (code ${requestError.code}).`);
      expect(Date.parse(request.requested_at)).toBeGreaterThanOrEqual(askedAt.getTime());
      const { data: connected, error: connectedError } = await adminClient()
        .from("connections")
        .select("status")
        .eq("workspace_id", workspace.id)
        .limit(50);
      if (connectedError) throw new Error(`Reading connections failed (code ${connectedError.code}).`);
      expect(connected.length).toBeGreaterThan(1);
      expect(connected.filter((connection) => connection.status !== "active")).toEqual([]);
      expect(headerAsOpened).toBe(`- button "Live updates, ${connected.length} connected"`);
      await expect(indicator.getByText(`${connected.length} connected`, { exact: true })).toBeVisible();
      const banner = page.getByRole("status", { name: "Sample data added" });
      await expect(banner).toHaveCount(0);
      await expectNoAxeViolations(page);
      // Keyboard only: the way to the connections' status is the next stop after the page's header.
      await page.getByRole("heading", { name: "Events are on their way" }).click();
      await page.keyboard.press("Tab");
      await expect(status).toBeFocused();

      // The next tick builds the history, and the open page fills in without a reload.
      await releaseSampleDataBuild(workspace.id);
      await tickUntilBuilt(page, workspace.id);
      await expect(banner).toContainText("labeled Simulated", { timeout: 30_000 });
      await expect(banner.getByRole("link", { name: "Connections page" })).toHaveAttribute("href", `/w/${workspace.slug}/connections`);
      await expect(building).toHaveCount(0);
      await expect(page.getByRole("region", { name: "No activity yet" })).toHaveCount(0);
      const events = page.getByRole("region", { name: "Events", exact: true }).getByRole("listitem");
      await expect(events.first()).toBeVisible();
      // What the live refresh showed is checked first: the step below reloads the page.
      await makeConnectionsNotDue(page, workspace.id);
      // Every connection is simulated, so the page says it once rather than on every row (#269).
      await expect(page.getByRole("region", { name: "Simulated data" })).toContainText("Every connection in view is simulated");
      await expect(page.getByText("Simulated", { exact: true })).toHaveCount(1);
      await expect(events.getByText("Simulated", { exact: true })).toHaveCount(0);
      await expectNoAxeViolations(page);

      // Every connection it made is simulated, and each one has synced.
      const { data: connections, error } = await adminClient()
        .from("connections")
        .select("granted_scopes, last_synced_at")
        .eq("workspace_id", workspace.id)
        .limit(50);
      if (error) throw new Error(`Reading connections failed (code ${error.code}).`);
      expect(connections.length).toBeGreaterThan(1);
      for (const connection of connections) {
        expect(connection.granted_scopes).toEqual(["simulated:read"]);
        expect(connection.last_synced_at).not.toBeNull();
      }

      await page.goto(`/w/${workspace.slug}/dashboard`);
      await expect(page.getByRole("heading", { name: "Connect your first provider" })).toHaveCount(0);
      const cards = page.getByRole("region", { name: "By provider" }).getByRole("article");
      await expect(cards.first()).toBeVisible();
      await expect(page.getByRole("region", { name: "Simulated data" })).toContainText("Every connection in view is simulated");
      await expect(page.getByText("Simulated", { exact: true })).toHaveCount(1);
      await expect(cards.first().getByText("Simulated", { exact: true })).toHaveCount(0);
      // Three weeks of history give the headline strip the same days last week to compare with,
      // whatever day of the week this runs, so every card has a comparison and none says "No
      // comparison" (#676).
      const strip = page.getByRole("region", { name: "This week so far" });
      await expect(strip.getByText("Simulated", { exact: true })).toHaveCount(0);
      await expect(strip.getByRole("definition").nth(1)).toContainText(/\$[\d,]+\.\d{2}/);
      await expect(strip).not.toContainText("No comparison");
      expect(await strip.getByText(/^(Up|Down|No change) .*from /).count()).toBeGreaterThanOrEqual(await strip.getByRole("term").count());
      // An unusual day: the history puts the simulated Vercel team's launch day in the last week.
      await expect(page.getByRole("region", { name: "What changed" }).getByRole("listitem").first()).toContainText("Vercel");
      // A projection, once the month has the days of data a projection needs (none can on its first
      // days). The history ends on the day the user asked, whatever day this line runs.
      const spending = page.getByRole("region", { name: "Spending this billing period" });
      if (askedAt.getUTCDate() >= MIN_PROJECTION_DAYS) await expect(spending.getByText(/^On track for /).first()).toBeVisible();
      else await expect(spending.getByText(/needs at least \d+ days of data in the current period/).first()).toBeVisible();
      // A trend marker: the replayed events counted under a chart.
      await expect(page.getByRole("region", { name: "Trends" }).getByRole("list", { name: "Event markers" }).first().getByRole("link").first()).toBeVisible();
      await expectNoAxeViolations(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("is not offered once anything is connected", async ({ page }) => {
    const workspace = await createTestWorkspace("Sample data connected");
    try {
      await seedPendingConnection(workspace.id);

      await page.goto(`/w/${workspace.slug}/timeline`);
      // The first sync is on its way (#322), so the empty state no longer asks for a provider.
      const empty = page.getByRole("region", { name: "Events are on their way" });
      await expect(empty.getByRole("link", { name: "Check connection status" })).toBeVisible();
      await expect(empty.getByRole("link", { name: "Connect a provider" })).toHaveCount(0);
      await expect(empty.getByRole("button", { name: SAMPLE_BUTTON })).toHaveCount(0);
      await expect(empty.getByText(/sample data/)).toHaveCount(0);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("keeps both actions in a centered row when refused, with the reason under them (#666)", async ({ page }) => {
    ownerTest.slow();
    const workspace = await createTestWorkspace("Sample data refused");
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      // Nobody answers the Realtime socket, so the page keeps its empty state when the workspace
      // gains a connection below, as a second tab or teammate would leave it.
      await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
      await page.goto(`/w/${workspace.slug}/timeline`);
      const empty = page.getByRole("region", { name: "No activity yet" });
      const sample = empty.getByRole("button", { name: SAMPLE_BUTTON });
      await expect(sample).toBeVisible();
      await seedPendingConnection(workspace.id);

      // Keyboard only: Enter presses the button, and focus stays on it while the refusal is read out.
      await sample.focus();
      await page.keyboard.press("Enter");
      await expect(empty.getByRole("alert")).toHaveText(ALREADY_CONNECTED, { timeout: 60_000 });
      await expect(sample).toBeFocused();

      if (EVIDENCE) await page.screenshot({ path: "pr-evidence/after/sample-data-refused-1280.png", animations: "disabled", style: HIDE_DEV_INDICATOR });
      await expectActionsAboveRefusal(page, "row");
      await expectNoAxeViolations(page);

      // Too narrow for both: they stack, and the refusal still fits the card.
      await page.setViewportSize({ width: 390, height: 844 });
      await empty.scrollIntoViewIfNeeded();
      if (EVIDENCE) await page.screenshot({ path: "pr-evidence/after/sample-data-refused-390.png", animations: "disabled", style: HIDE_DEV_INDICATOR });
      await expectActionsAboveRefusal(page, "stacked");
      await expect(sample).toBeFocused();
      await expectNoAxeViolations(page);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await deleteTestWorkspace(workspace);
    }
  });
});

ownerTest.describe("sample data from two tabs at once (#287)", () => {
  // Evidence (PW_PR_EVIDENCE=1) is captured at one viewport, in London time, as the app prints times.
  ownerTest.use(EVIDENCE ? { timezoneId: "Europe/London", viewport: { width: 1280, height: 900 } } : {});

  ownerTest("connects one set of providers, and the other tab says why it added nothing", async ({ page }) => {
    ownerTest.slow();
    const workspace = await createTestWorkspace("Sample data twice");
    const timelinePath = `/w/${workspace.slug}/timeline`;
    const tabs = [page, await page.context().newPage()] as const;
    try {
      const submits = await Promise.all(tabs.map((tab) => holdSampleDataSubmit(tab, timelinePath)));
      // Released together, so the two submits usually both count zero and the database decides between
      // them; when one gets ahead, the other is refused by its count. Either way one set is connected
      // and the other tab is refused, so this tests the outcome; actions.test.ts holds the overlap itself.
      await Promise.all(submits.map((submit) => submit.continue()));
      for (const tab of tabs) await expect.poll(() => sampleDataOutcome(tab), { timeout: 60_000 }).not.toBeNull();

      if (EVIDENCE) {
        for (const [index, tab] of tabs.entries()) {
          await tab.screenshot({ path: `pr-evidence/after/sample-data-tab-${index + 1}.png`, animations: "disabled", style: HIDE_DEV_INDICATOR });
        }
        const list = await page.context().newPage();
        await list.goto(`/w/${workspace.slug}/connections`);
        // The sticky app header would cover the top of a list taller than the viewport.
        await list.getByRole("region", { name: "Connected providers" }).screenshot({
          path: "pr-evidence/after/sample-data-connections.png",
          animations: "disabled",
          style: `header.sticky { visibility: hidden !important; } ${HIDE_DEV_INDICATOR}`,
        });
        await list.close();
      }

      const outcomes = await Promise.all(tabs.map(sampleDataOutcome));
      expect(outcomes.toSorted()).toEqual([ALREADY_CONNECTED, "added"]);
      const [added, refused] = outcomes[0] === "added" ? tabs : [tabs[1], tabs[0]];
      await makeConnectionsNotDue(added, workspace.id);
      await expectActionsAboveRefusal(refused, "row");
      await expectNoAxeViolations(refused);

      // Every simulated provider once: one set between the two submits.
      const { data: connections, error } = await adminClient()
        .from("connections")
        .select("provider")
        .eq("workspace_id", workspace.id)
        .limit(50);
      if (error) throw new Error(`Reading connections failed (code ${error.code}).`);
      const providers = connections.map((connection) => connection.provider);
      expect(providers.length).toBeGreaterThan(1);
      expect(new Set(providers).size).toBe(providers.length);
      // And one history build queued for the workspace, whichever submit queued it.
      const { count: builds, error: buildsError } = await adminClient()
        .from("sync_jobs")
        .select("id", { count: "exact", head: true })
        .eq("workspace_id", workspace.id)
        .eq("kind", "sample_data");
      if (buildsError) throw new Error(`Reading the sample data builds failed (code ${buildsError.code}).`);
      expect(builds).toBe(1);
    } finally {
      for (const tab of tabs) await tab.unrouteAll({ behavior: "ignoreErrors" });
      await deleteTestWorkspace(workspace);
    }
  });
});

viewerTest.describe("sample data as a viewer", () => {
  viewerTest("is not offered, and the reason is shown instead", async ({ page }) => {
    const workspace = await createTestWorkspace("Sample data viewer");
    try {
      await page.goto(`/w/${workspace.slug}/timeline`);
      const empty = page.getByRole("region", { name: "No activity yet" });
      await expect(empty.getByText("Only owners and admins can connect providers.")).toBeVisible();
      await expect(empty.getByRole("button", { name: SAMPLE_BUTTON })).toHaveCount(0);
      await expect(empty.getByText(/sample data/)).toHaveCount(0);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });
});
