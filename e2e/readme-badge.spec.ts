import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page, Request } from "@playwright/test";

import { expect, ownerTest, STORAGE_STATE, viewerTest } from "./fixtures/auth";
import { expectNoAxeViolations } from "./fixtures/axe";
import { adminClient, createTestWorkspace, deleteTestWorkspace, notDueForAMonth, type TestWorkspace } from "./fixtures/db";
import { tabTo } from "./fixtures/keyboard";
import { watchLiveRefresh } from "./fixtures/realtime";
import { anonymous } from "./fixtures/share";
import { EVIDENCE, HIDE_DEV_INDICATOR } from "./fixtures/webhook-panel";

/*
 * The setup checklist's one-step README badge (#705): the preview of exactly what becomes public,
 * one confirm that creates or reuses the project, assigns the accounts, and publishes, the badge's
 * Markdown, and unpublishing. Each test creates its own workspace and seeds only inside it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const SIMULATED_SCOPE = "simulated:read";
const DENIED = "Only owners and admins can publish or unpublish metrics.";
const STALE = "This preview is out of date. Review the new preview and publish again.";

function check(error: { code: string } | null, what: string): void {
  if (error) throw new Error(`Seeding ${what} failed (code ${error.code}).`);
}

type ConnectionOptions = Readonly<{ simulated?: boolean; createdAt?: Date }>;

/** A connection synced five minutes ago, never due for a sync during the run. */
async function seedConnection(workspace: TestWorkspace, provider: "github" | "vercel" | "resend", options: ConnectionOptions = {}): Promise<string> {
  const { data, error } = await adminClient()
    .from("connections")
    .insert({
      workspace_id: workspace.id,
      provider,
      status: "active",
      granted_at: new Date().toISOString(),
      display_name: provider,
      poll_interval_seconds: 3600,
      next_sync_at: notDueForAMonth(),
      last_synced_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      granted_scopes: options.simulated === true ? [SIMULATED_SCOPE] : [],
      ...(options.createdAt === undefined ? {} : { created_at: options.createdAt.toISOString() }),
    })
    .select("id")
    .single();
  check(error, `a ${provider} connection`);
  if (data === null) throw new Error("Seeding a connection returned no row.");
  return data.id;
}

/**
 * An account first synced before StackDash recorded event coverage, as the migration marks such an
 * account: its event counts start at its oldest stored event, so the events a test seeds count.
 */
async function seedAccount(workspace: TestWorkspace, connectionId: string, displayName: string, projectId: string | null = null): Promise<string> {
  const { data, error } = await adminClient()
    .from("external_accounts")
    .insert({
      workspace_id: workspace.id,
      connection_id: connectionId,
      external_id: `readme-${displayName}`,
      display_name: displayName,
      kind: "organization",
      project_id: projectId,
      events_history_legacy: true,
    })
    .select("id")
    .single();
  check(error, "an account");
  if (data === null) throw new Error("Seeding an account returned no row.");
  return data.id;
}

async function seedSnapshot(workspace: TestWorkspace, connectionId: string, accountId: string, metricKey: string, value: number, unit: string): Promise<void> {
  const at = new Date(Date.now() - 5 * 60_000);
  const { error } = await adminClient().from("usage_snapshots").insert({
    workspace_id: workspace.id,
    connection_id: connectionId,
    external_account_id: accountId,
    metric_key: metricKey,
    kind: "usage",
    label: metricKey,
    snapshot_date: at.toISOString().slice(0, 10),
    value,
    unit,
    point_at: at.toISOString(),
    retrieved_at: at.toISOString(),
    provenance_source: "provider_api",
  });
  check(error, "a snapshot");
}

async function seedProject(workspace: TestWorkspace, name: string): Promise<string> {
  const { data, error } = await adminClient().from("projects").insert({ workspace_id: workspace.id, name }).select("id").single();
  check(error, "a project");
  if (data === null) throw new Error("Seeding a project returned no row.");
  return data.id;
}

/** Turns the project's public page on. */
async function seedPage(workspace: TestWorkspace, projectId: string): Promise<void> {
  const { error } = await adminClient().from("project_pages").insert({ workspace_id: workspace.id, project_id: projectId, slug: "readme-badge-page", enabled: true });
  check(error, "a project page");
}

/** A live publication of `metricId` from the project. */
async function seedPublication(workspace: TestWorkspace, projectId: string, metricId: "github-stars-gained-30d"): Promise<void> {
  const { error } = await adminClient().from("published_metrics").insert({ workspace_id: workspace.id, project_id: projectId, metric_id: metricId, published_by: workspace.ownerId });
  check(error, "a publication");
}

/** A real GitHub account with no project, 1,204 stars today. */
async function seedStars(workspace: TestWorkspace, options: ConnectionOptions = {}): Promise<void> {
  const connectionId = await seedConnection(workspace, "github", options);
  const accountId = await seedAccount(workspace, connectionId, "example-org");
  await seedSnapshot(workspace, connectionId, accountId, "github.stars.total", 1204, "stars");
}

/** What publishing has written in the workspace: projects by name, account projects, live rows, events. */
async function written(workspace: TestWorkspace) {
  const admin = adminClient();
  const [projects, accounts, live, events] = await Promise.all([
    admin.from("projects").select("id, name").eq("workspace_id", workspace.id).order("name"),
    admin.from("external_accounts").select("display_name, project_id").eq("workspace_id", workspace.id).order("display_name"),
    admin.from("published_metrics").select("project_id, metric_id, rounding, delay_days").eq("workspace_id", workspace.id).is("revoked_at", null),
    admin.from("activity_events").select("id", { count: "exact", head: true }).eq("workspace_id", workspace.id).eq("type_id", "stackdash.metric_published"),
  ]);
  for (const result of [projects, accounts, live, events]) {
    if (result.error) throw new Error(`Reading what was written failed (code ${result.error.code}).`);
  }
  return { projects: projects.data ?? [], accounts: accounts.data ?? [], live: live.data ?? [], events: events.count ?? 0 };
}

function badgePagePath(workspace: TestWorkspace): string {
  return `/w/${workspace.slug}/projects/readme-badge`;
}

function section(page: Page, name: string): Locator {
  return page.getByRole("region", { name, exact: true });
}

/** The badge as served publicly, read without a session. */
async function publicBadge(baseURL: string | undefined, projectId: string, metricId: string): Promise<string> {
  const context = await anonymous(baseURL);
  try {
    const response = await context.get(`/badge/${projectId}/${metricId}.svg`);
    expect(response.status()).toBe(200);
    return await response.text();
  } finally {
    await context.dispose();
  }
}

/** A named screenshot for the pull request (PW_PR_EVIDENCE=1). */
async function capture(of: Locator, name: string): Promise<void> {
  if (!EVIDENCE) return;
  // The sticky header and the support launcher would be stitched over a capture taller than the
  // viewport, so they are hidden for it.
  const style = `${HIDE_DEV_INDICATOR} header.sticky, .fixed.bottom-4.right-4 { visibility: hidden !important; }`;
  await of.screenshot({ path: `pr-evidence/after/${name}.png`, animations: "disabled", style });
}

ownerTest.describe("README badge as the owner", () => {
  ownerTest("previews GitHub stars, publishes them in one confirm from the keyboard, and unpublishes", async ({ page, baseURL }) => {
    if (baseURL === undefined) throw new Error("baseURL is not configured");
    const workspace = await createTestWorkspace("Readme badge");
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await seedStars(workspace);
      // Another project's GitHub account: never counted, never moved.
      const otherProject = await seedProject(workspace, "Other product");
      const github = await seedConnection(workspace, "github");
      const otherAccount = await seedAccount(workspace, github, "other-org", otherProject);
      await seedSnapshot(workspace, github, otherAccount, "github.stars.total", 50, "stars");

      const live = watchLiveRefresh(page, workspace.id);
      await page.goto(`/w/${workspace.slug}/timeline`);
      await page.getByRole("region", { name: "Set up this workspace" }).getByRole("link", { name: "Add a badge" }).click();
      await expect(page).toHaveURL(badgePagePath(workspace));
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add a badge to your README");

      const preview = section(page, "Preview");
      await expect(page.getByLabel("Metric", { exact: true })).toHaveValue("github-stars");
      await expect(page.getByLabel("Rounding")).toHaveValue("exact");
      await expect(page.getByLabel("Timing")).toHaveValue("0");
      const sentence = /^GitHub stars: 1,204 stars\. Verified by StackDash, last synced \d{4}-\d{2}-\d{2} \d{2}:\d{2} (GMT|BST)\.$/;
      await expect(preview.getByRole("img", { name: sentence })).toBeVisible();
      await expect(preview.getByText(sentence)).toBeVisible();
      await expect(section(page, "Becomes public when you publish")).toContainText("A card image of the same value");
      await expect(section(page, "Becomes public when you publish")).toContainText("/api/public/projects/<project id>/metrics");
      await expect(section(page, "Stays private")).toContainText("The project name, account and repository names, spend, budgets, and alerts.");
      const project = section(page, "Project");
      await expect(project).toContainText(`${workspace.name}. Created when you publish`);
      const counted = project.getByRole("listitem");
      await expect(counted).toHaveCount(1);
      await expect(counted).toContainText("example-org, GitHub organization. Added to this project when you publish.");
      await expect(counted).toContainText("Not shown publicly");
      await expect(project).toContainText("1 GitHub account belongs to another project and is not counted.");
      await capture(page.locator("main"), "readme-badge-preview");
      await expectNoAxeViolations(page);

      // Rounding and timing redraw the badge and its words before anything is published.
      await page.getByLabel("Rounding").selectOption({ label: "Rounded down to 100" });
      await expect(preview.getByRole("img", { name: /^GitHub stars: at least 1,200 stars\. Verified by StackDash/ })).toBeVisible();
      await expect(preview.getByRole("status")).toContainText("GitHub stars: at least 1,200 stars.");
      await page.getByLabel("Timing").selectOption({ label: "7 days late" });
      // The only star count is today's, so a week ago has none.
      await expect(preview.getByRole("status")).toContainText("7 days late has no value to publish yet.");
      const publish = page.getByRole("button", { name: "Publish badge" });
      await expect(publish).toBeDisabled();
      await page.getByLabel("Timing").selectOption({ label: "Current value" });
      await expect(publish).toBeEnabled();
      expect((await written(workspace)).live).toEqual([]);

      // Keyboard only: the selects in order, then Publish badge, each with a visible focus ring.
      await page.getByLabel("Metric", { exact: true }).focus();
      await expect(page.getByLabel("Metric", { exact: true })).toHaveCSS("outline-style", "solid");
      await tabTo(page, page.getByLabel("Rounding"), 1);
      await expect(page.getByLabel("Rounding")).toHaveCSS("outline-style", "solid");
      await tabTo(page, page.getByLabel("Timing"), 1);
      await tabTo(page, publish, 4);
      await expect(publish).toHaveCSS("outline-style", "solid");
      await capture(page.locator("form").filter({ has: publish }), "readme-badge-keyboard-publish");
      const liveRefresh = await live.next();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status").filter({ hasText: "Published GitHub stars as a badge. Copy its Markdown into your README." })).toBeVisible();
      const heading = page.getByRole("heading", { name: "Your badge is public" });
      await expect(heading).toBeFocused();

      // One project named after the workspace, the one unassigned account in it, one live row, one event.
      const after = await written(workspace);
      const created = after.projects.find((row) => row.name === workspace.name);
      if (created === undefined) throw new Error("The badge's project was not created.");
      expect(after.projects).toHaveLength(2);
      expect(after.accounts).toEqual([
        { display_name: "example-org", project_id: created.id },
        { display_name: "other-org", project_id: otherProject },
      ]);
      expect(after.live).toEqual([{ project_id: created.id, metric_id: "github-stars", rounding: "hundreds", delay_days: 0 }]);
      expect(after.events).toBe(1);

      const markdown = `[![GitHub stars](${baseURL}/badge/${created.id}/github-stars.svg)](${baseURL}/docs/architecture/public-metrics#github-stars)`;
      await expect(page.getByLabel("Badge Markdown for a README")).toHaveValue(markdown);
      await expect(page.getByLabel("Badge URL")).toHaveValue(`${baseURL}/badge/${created.id}/github-stars.svg`);
      await expect(page.getByLabel("Card URL")).toHaveValue(`${baseURL}/card/${created.id}/github-stars.png`);
      await expect(page.getByLabel("Public data URL")).toHaveValue(`${baseURL}/api/public/projects/${created.id}/metrics`);
      const copyMarkdown = page.getByRole("button", { name: "Copy badge Markdown" });
      await tabTo(page, copyMarkdown, 2);
      await expect(copyMarkdown).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status").filter({ hasText: "Copied the badge Markdown." })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
      expect(await publicBadge(baseURL, created.id, "github-stars")).toContain(">1,200+ verified</text>");

      await liveRefresh();
      await capture(page.locator("main"), "readme-badge-published");
      await expectNoAxeViolations(page);

      // The checklist step reads Done while the badge is public.
      await page.goto(`/w/${workspace.slug}/timeline`);
      const step = page
        .getByRole("region", { name: "Set up this workspace" })
        .getByRole("listitem")
        .filter({ has: page.getByRole("heading", { name: "Add a badge to your README", exact: true }) });
      await expect(step.getByText("Done", { exact: true })).toBeVisible();

      // Unpublish badge is reachable from the keyboard and leaves the project and its account.
      await page.goto(badgePagePath(workspace));
      const unpublish = page.getByRole("button", { name: "Unpublish badge" });
      await page.getByRole("heading", { name: "Your badge is public" }).focus();
      await tabTo(page, unpublish, 12);
      const unpublishRefresh = await live.next();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status").filter({ hasText: "Unpublished GitHub stars. It is no longer public." })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Preview" })).toBeFocused();
      await expect(section(page, "Project")).toContainText(`${workspace.name}. An existing project, reused for this badge.`);
      await expect(section(page, "Project").getByRole("listitem")).toContainText("example-org, GitHub organization. Already in this project.");
      expect(await publicBadge(baseURL, created.id, "github-stars")).toContain(">Unpublished</text>");
      const unpublished = await written(workspace);
      expect(unpublished.live).toEqual([]);
      expect(unpublished.projects).toEqual(after.projects);
      expect(unpublished.accounts).toEqual(after.accounts);
      await unpublishRefresh();

      await page.goto(`/w/${workspace.slug}/timeline`);
      await expect(step.getByText("To do", { exact: true })).toBeVisible();
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("says when each metric can show while none can, and offers no publish", async ({ page }) => {
    const workspace = await createTestWorkspace("Readme badge none");
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      // Vercel connected today: deployments in 30 days need 30 days of history.
      const vercel = await seedConnection(workspace, "vercel");
      await seedAccount(workspace, vercel, "acme-team");
      const { data, error } = await adminClient().from("connections").select("created_at").eq("id", vercel).single();
      if (error) throw new Error(`Reading the connection failed (code ${error.code}).`);
      const canShowFrom = new Date(new Date(data.created_at).getTime() + 30 * DAY_MS).toISOString().slice(0, 10);

      await page.goto(badgePagePath(workspace));
      const status = section(page, "No metric can show yet");
      await expect(status).toBeVisible();
      await expect(page.getByRole("button", { name: "Publish badge" })).toHaveCount(0);
      await expect(page.getByLabel("Metric", { exact: true })).toHaveCount(0);
      const metric = (label: string) => status.getByRole("listitem").filter({ hasText: label });
      await expect(metric("Deployments in 30 days")).toContainText(`Deployments in 30 days: Can show from ${canShowFrom}`);
      await expect(metric("GitHub stars")).toContainText("GitHub stars: Not connected");
      await expect(metric("GitHub stars").getByRole("link", { name: "Go to Connections for GitHub stars" })).toHaveAttribute(
        "href",
        `/w/${workspace.slug}/connections`,
      );
      await expect(page.getByText("Every other metric can be published from a project's public metrics page")).toBeVisible();
      await capture(page.locator("main"), "readme-badge-nothing-yet");

      const scan = await new AxeBuilder({ page }).analyze();
      expect(scan.violations).toEqual([]);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("preselects deployments without GitHub, and emails with only Resend", async ({ page }) => {
    const deployments = await createTestWorkspace("Readme badge deploys");
    const emails = await createTestWorkspace("Readme badge emails");
    try {
      const vercel = await seedConnection(deployments, "vercel");
      const team = await seedAccount(deployments, vercel, "acme-team");
      const { error } = await adminClient()
        .from("activity_events")
        .insert(
          [35, 10].map((daysAgo) => ({
            workspace_id: deployments.id,
            connection_id: vercel,
            external_account_id: team,
            provider: "vercel" as const,
            type_id: "vercel.deployment.succeeded",
            severity: "success" as const,
            title: "Deployment ready",
            occurred_at: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
            dedupe_key: `readme-badge-e2e-${deployments.id}-${daysAgo}`,
          })),
        );
      check(error, "deployments");
      await page.goto(badgePagePath(deployments));
      await expect(page.getByLabel("Metric", { exact: true })).toHaveValue("vercel-deployments-30d");
      await expect(section(page, "Preview").getByRole("status")).toContainText("Deployments in 30 days: 1 deployment. Verified by StackDash");

      const resend = await seedConnection(emails, "resend");
      const resendTeam = await seedAccount(emails, resend, "acme-mail");
      await seedSnapshot(emails, resend, resendTeam, "resend.emails.monthly.used", 320, "emails");
      await page.goto(badgePagePath(emails));
      await expect(page.getByLabel("Metric", { exact: true })).toHaveValue("resend-emails-month");
      await expect(page.getByLabel("Metric", { exact: true }).getByRole("option")).toHaveText(["Emails this month"]);
      await expect(section(page, "Preview").getByRole("status")).toContainText("Emails this month: 320 emails.");
    } finally {
      await deleteTestWorkspace(deployments);
      await deleteTestWorkspace(emails);
    }
  });

  ownerTest("says what a reused project with its page on and another publication adds publicly, then publishes into it", async ({ page }) => {
    const workspace = await createTestWorkspace("Readme badge reuse");
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
      const reused = await seedProject(workspace, workspace.name);
      await seedPage(workspace, reused);
      await seedPublication(workspace, reused, "github-stars-gained-30d");
      const github = await seedConnection(workspace, "github");
      const inProject = await seedAccount(workspace, github, "acme-org", reused);
      await seedSnapshot(workspace, github, inProject, "github.stars.total", 800, "stars");
      const added = await seedAccount(workspace, github, "example-org");
      await seedSnapshot(workspace, github, added, "github.stars.total", 404, "stars");

      await page.goto(badgePagePath(workspace));
      await expect(page.getByLabel("Metric", { exact: true })).toHaveValue("github-stars");
      await expect(section(page, "Preview").getByRole("status")).toContainText("GitHub stars: 1,204 stars.");
      const becomesPublic = section(page, "Becomes public when you publish");
      await expect(becomesPublic).toContainText(
        "This project's public page, which is on: it will show this metric with its history of the last 90 days and its milestones.",
      );
      await expect(becomesPublic).toContainText("Adding these accounts also changes values this project already publishes: GitHub stars gained in 30 days.");
      await expect(section(page, "Stays private")).toContainText("The badge links to this project's public page, which is on and shows the project name.");
      const project = section(page, "Project");
      await expect(project).toContainText(`${workspace.name}. An existing project, reused for this badge.`);
      await expect(project.getByRole("listitem")).toHaveText([
        /acme-org, GitHub organization\. Already in this project\./,
        /example-org, GitHub organization\. Added to this project when you publish\./,
      ]);
      await capture(page.locator("main"), "readme-badge-reused-page-on");
      await expectNoAxeViolations(page);

      await page.getByRole("button", { name: "Publish badge" }).click();
      await expect(page.getByRole("heading", { name: "Your badge is public" })).toBeFocused();
      await expect(section(page, "Your badge is public")).toContainText(
        "which shows the project name, and this metric with its history of the last 90 days and its milestones.",
      );
      const after = await written(workspace);
      expect(after.projects).toEqual([{ id: reused, name: workspace.name }]);
      expect(after.accounts).toEqual([
        { display_name: "acme-org", project_id: reused },
        { display_name: "example-org", project_id: reused },
      ]);
      await capture(page.locator("main"), "readme-badge-published-page-on");
      await expectNoAxeViolations(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("refuses a preview made stale by a new account, a move, a new project, or an account or page added to it, and writes nothing", async ({ page }) => {
    const workspace = await createTestWorkspace("Readme badge stale");
    try {
      await seedStars(workspace);
      // No live updates, so the page keeps the preview it showed while the workspace changes.
      await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
      await page.goto(badgePagePath(workspace));
      const publish = page.getByRole("button", { name: "Publish badge" });
      const project = section(page, "Project");
      await expect(project.getByRole("listitem")).toHaveCount(1);

      const refused = async () => {
        const response = page.waitForResponse((candidate) => candidate.request().method() === "POST" && candidate.request().headers()["next-action"] !== undefined);
        await publish.click();
        await response;
        await expect(page.getByRole("alert").filter({ hasText: STALE })).toBeVisible();
        const now = await written(workspace);
        expect(now.live).toEqual([]);
        expect(now.events).toBe(0);
        return now;
      };

      // A new connection's account the preview did not count.
      const github = await seedConnection(workspace, "github");
      const newAccount = await seedAccount(workspace, github, "new-org");
      await seedSnapshot(workspace, github, newAccount, "github.stars.total", 10, "stars");
      expect((await refused()).projects).toEqual([]);
      // The refusal shows the new preview.
      await expect(project.getByRole("listitem")).toHaveCount(2);

      // That account moved to another project since.
      const other = await seedProject(workspace, "Other product");
      const { error: moveError } = await adminClient().from("external_accounts").update({ project_id: other }).eq("id", newAccount);
      check(moveError, "the move");
      const moved = await refused();
      expect(moved.accounts.find((account) => account.display_name === "example-org")?.project_id).toBeNull();
      await expect(project.getByRole("listitem")).toHaveCount(1);

      // A project named like the workspace was created since: it is reused, not duplicated.
      const named = await seedProject(workspace, workspace.name.toUpperCase());
      expect((await refused()).projects).toHaveLength(2);
      await expect(project).toContainText(`${workspace.name.toUpperCase()}. An existing project, reused for this badge.`);

      // An account assigned to the reused project since: the preview did not count it.
      const late = await seedAccount(workspace, github, "late-org", named);
      await seedSnapshot(workspace, github, late, "github.stars.total", 5, "stars");
      expect((await refused()).accounts.find((account) => account.display_name === "example-org")?.project_id).toBeNull();
      await expect(project.getByRole("listitem").filter({ hasText: "late-org" })).toContainText("Already in this project.");

      // The reused project's page was turned on since: the preview said it stays off.
      await seedPage(workspace, named);
      await refused();
      await expect(section(page, "Becomes public when you publish")).toContainText("This project's public page, which is on");

      await publish.click();
      await expect(page.getByRole("heading", { name: "Your badge is public" })).toBeFocused();
      const published = await written(workspace);
      expect(published.projects).toHaveLength(2);
      expect(published.live).toEqual([{ project_id: named, metric_id: "github-stars", rounding: "exact", delay_days: 0 }]);
      expect(published.accounts.find((account) => account.display_name === "new-org")?.project_id).toBe(other);
      expect(published.accounts.find((account) => account.display_name === "example-org")?.project_id).toBe(named);
      expect(published.accounts.find((account) => account.display_name === "late-org")?.project_id).toBe(named);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("never calls simulated data verified", async ({ page, baseURL }) => {
    const workspace = await createTestWorkspace("Readme badge simulated");
    try {
      await seedStars(workspace, { simulated: true });
      await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
      await page.goto(badgePagePath(workspace));
      const preview = section(page, "Preview");
      await expect(preview.getByRole("img", { name: /^GitHub stars: 1,204 stars\. Simulated data, not verified, last synced / })).toBeVisible();
      await expect(preview).not.toContainText("Verified");

      await page.getByRole("button", { name: "Publish badge" }).click();
      await expect(page.getByRole("heading", { name: "Your badge is public" })).toBeFocused();
      await expect(page.getByText(/^GitHub stars: 1,204 stars\. Simulated data, not verified/)).toBeVisible();
      const [created] = (await written(workspace)).projects;
      if (created === undefined) throw new Error("The badge's project was not created.");
      const svg = await publicBadge(baseURL, created.id, "github-stars");
      expect(svg).toContain(">1,204 simulated</text>");
      expect(svg).not.toContain("verified<");
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });
});

viewerTest.describe("README badge as a viewer", () => {
  viewerTest("sees why there are no controls, and the action refuses a direct call", async ({ page, browser }) => {
    const workspace = await createTestWorkspace("Readme badge viewer");
    try {
      await seedStars(workspace);
      const path = badgePagePath(workspace);
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add a badge to your README");
      await expect(page.getByText(DENIED)).toBeVisible();
      await expect(page.getByRole("button", { name: /Publish|Unpublish/ })).toHaveCount(0);
      await expect(page.getByLabel("Metric", { exact: true })).toHaveCount(0);
      const scan = await new AxeBuilder({ page }).analyze();
      expect(scan.violations).toEqual([]);

      // The owner's publish request, held before it leaves, then sent with the viewer's session.
      const owner = await browser.newContext({ storageState: STORAGE_STATE.owner });
      try {
        const ownerPage = await owner.newPage();
        await ownerPage.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
        const held = Promise.withResolvers<Request>();
        await ownerPage.route(
          (url) => url.pathname === path,
          async (route) => {
            const request = route.request();
            if (request.method() !== "POST" || request.headers()["next-action"] === undefined) return route.continue();
            held.resolve(request);
            return route.abort();
          },
        );
        await ownerPage.goto(path);
        await ownerPage.getByRole("button", { name: "Publish badge" }).click();
        const request = await held.promise;
        const headers = await request.allHeaders();
        // The viewer's own session cookie goes with the request instead; the length is recomputed.
        delete headers.cookie;
        delete headers["content-length"];
        const response = await page.request.post(request.url(), { headers, data: request.postDataBuffer() ?? "" });
        expect(await response.text()).toContain(DENIED);
      } finally {
        await owner.close();
      }
      const now = await written(workspace);
      expect(now.projects).toEqual([]);
      expect(now.live).toEqual([]);
      expect(now.accounts.every((account) => account.project_id === null)).toBe(true);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });
});
