import AxeBuilder from "@axe-core/playwright";

import { expect, ownerTest } from "./fixtures/auth";
import { expectNoAxeViolations } from "./fixtures/axe";
import { makeConnectionsNotDue } from "./fixtures/connections";
import { adminClient, CONNECTION_URL, createTestWorkspace, deleteTestWorkspace, notDueForAMonth } from "./fixtures/db";

/*
 * DigitalOcean (#116), end to end. The web server simulates the live providers
 * (STACKDASH_SIMULATE_PROVIDERS=1 in playwright.config.ts), so DigitalOcean connects from the catalog
 * through the dev consent screen without an OAuth app. Synced data is seeded rather than ticked:
 * the job tick is instance-wide and lives in the `instance-wide` project, so this spec stays in
 * `chromium`. The adapter's sync itself is covered by src/lib/adapters/digitalocean/index.test.ts
 * and the simulator's tests.
 */

const DAY_MS = 86_400_000;

/** A DigitalOcean connection and its one team, as a sync leaves them, never due for another. */
async function seedTeam(workspaceId: string): Promise<{ connectionId: string; accountId: string }> {
  const admin = adminClient();
  const { data: connection, error: connectionError } = await admin
    .from("connections")
    .insert({
      workspace_id: workspaceId,
      provider: "digitalocean",
      status: "active",
      granted_at: new Date().toISOString(),
      display_name: "DigitalOcean (Example team)",
      poll_interval_seconds: 3600,
      next_sync_at: notDueForAMonth(),
    })
    .select("id")
    .single();
  if (connectionError) throw new Error(`Seeding a connection failed (code ${connectionError.code}).`);
  const { data: account, error: accountError } = await admin
    .from("external_accounts")
    .insert({
      workspace_id: workspaceId,
      connection_id: connection.id,
      external_id: "11111111-a636-11ec-a6ac-1323bf96ef4d",
      display_name: "Example team",
      kind: "team",
    })
    .select("id")
    .single();
  if (accountError) throw new Error(`Seeding an account failed (code ${accountError.code}).`);
  return { connectionId: connection.id, accountId: account.id };
}

ownerTest.describe("DigitalOcean", () => {
  ownerTest("connects from the catalog with the keyboard and is labeled simulated", async ({ page }) => {
    const workspace = await createTestWorkspace("DigitalOcean connect");
    try {
      await page.goto(`/w/${workspace.slug}/connections`);
      const card = page
        .getByRole("list", { name: "More providers" })
        .getByRole("listitem")
        .filter({ has: page.getByRole("heading", { name: "DigitalOcean", exact: true }) });
      await expect(card.getByText("Simulated", { exact: true })).toBeVisible();
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

      await card.getByRole("link", { name: "Connect DigitalOcean" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Connect DigitalOcean");
      const permissions = page.getByRole("region", { name: "Permissions DigitalOcean will ask you to grant" });
      await expect(permissions.getByText(/^Simulated\. StackDash makes up example DigitalOcean data/)).toBeVisible();
      await expectNoAxeViolations(page);

      await page.getByRole("button", { name: "Continue to DigitalOcean" }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(CONNECTION_URL);
      await expect(page.getByRole("region", { name: "Status" }).getByText("Simulated", { exact: true })).toBeVisible();
      await makeConnectionsNotDue(page, workspace.id);
      await expect(page.getByRole("list", { name: "Accounts" }).getByText("Example team", { exact: true })).toBeVisible();
      await expectNoAxeViolations(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("shows synced DigitalOcean events on the timeline under the DigitalOcean name", async ({ page }) => {
    const workspace = await createTestWorkspace("DigitalOcean timeline");
    const admin = adminClient();
    try {
      const { connectionId, accountId } = await seedTeam(workspace.id);
      const base = {
        workspace_id: workspace.id,
        connection_id: connectionId,
        external_account_id: accountId,
        provider: "digitalocean" as const,
        url: null,
      };
      const { error: eventsError } = await admin.from("activity_events").insert([
        {
          ...base,
          type_id: "digitalocean.deployment.failed",
          severity: "critical",
          title: "Deployment of storefront failed",
          body: null,
          occurred_at: "2026-11-05T10:03:00.000Z",
          dedupe_key: "digitalocean:deployment:e2e-1:failed",
        },
        {
          ...base,
          type_id: "digitalocean.droplet.resized",
          severity: "info",
          title: "Droplet web-1 resized",
          body: "Region nyc3.",
          occurred_at: "2026-11-05T09:00:00.000Z",
          dedupe_key: "digitalocean:action:e2e-2:completed",
        },
      ]);
      if (eventsError) throw new Error(`Seeding events failed (code ${eventsError.code}).`);

      await page.goto(`/w/${workspace.slug}/timeline?provider=digitalocean`);
      await expect(page.getByRole("status").filter({ hasText: /^Showing/ })).toHaveText(
        "Showing 2 of 2 events for provider DigitalOcean",
      );
      const events = page.getByRole("region", { name: "Events", exact: true }).getByRole("listitem");
      await expect(events).toHaveCount(2);
      const failed = events.filter({ has: page.getByRole("heading", { name: "Deployment of storefront failed" }) });
      await expect(failed).toContainText("DigitalOcean");
      await expect(failed).toContainText("Example team");
      await expect(failed).toContainText("Critical");
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("names each SKU's trend chart after what it billed, with the SKU id under the title", async ({ page }) => {
    const workspace = await createTestWorkspace("DigitalOcean SKU names");
    try {
      const { connectionId, accountId } = await seedTeam(workspace.id);
      // Yesterday's spend per SKU, stored today as a sync stores it: two SKUs billed for resources of
      // one name, and one stored before SKUs were named.
      const now = new Date();
      const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const skuDay = (sku: string, label: string, amountMinor: number) => ({
        workspace_id: workspace.id,
        connection_id: connectionId,
        external_account_id: accountId,
        metric_key: `digitalocean.daily_spend.sku_${sku}`,
        kind: "estimated_spend" as const,
        label,
        snapshot_date: new Date(todayStart).toISOString().slice(0, 10),
        amount_minor: amountMinor,
        currency: "USD",
        period_start: new Date(todayStart - DAY_MS).toISOString(),
        period_end: new Date(todayStart).toISOString(),
        retrieved_at: now.toISOString(),
        provenance_source: "derived",
        pricing_source: "DigitalOcean Billing Insights estimates",
      });
      const { error } = await adminClient()
        .from("usage_snapshots")
        .insert([
          skuDay("1_do_drop_0109", "Daily spend on web-1 (s-1vcpu-1gb), SKU 1-DO-DROP-0109", 96),
          skuDay("1_do_bkup_0001", "Daily spend on web-1 (s-1vcpu-1gb), SKU 1-DO-BKUP-0001", 19),
          skuDay("1_ap_pro_0002", "Daily spend on SKU 1-AP-PRO-0002", 40),
        ]);
      if (error) throw new Error(`Seeding snapshots failed (code ${error.code}).`);

      await page.goto(`/w/${workspace.slug}/dashboard`);
      const trends = page.getByRole("region", { name: "Trends" });
      // Keyboard only: the SKU charts wait behind the DigitalOcean disclosure.
      await trends.getByRole("link", { name: "Show 3 DigitalOcean series" }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/[?&]expand=digitalocean(&|$)/);

      // The two charts share a title, and the SKU id under each keeps their names apart.
      const title = "Daily spend on web-1 (s-1vcpu-1gb) (DigitalOcean, USD)";
      await expect(trends.getByRole("heading", { name: title, exact: true })).toHaveCount(2);
      const droplets = trends.getByRole("figure", { name: `${title} SKU 1-DO-DROP-0109`, exact: true });
      const backups = trends.getByRole("figure", { name: `${title} SKU 1-DO-BKUP-0001`, exact: true });
      await expect(droplets.getByText("SKU 1-DO-DROP-0109", { exact: true })).toBeVisible();
      await expect(backups.getByText("SKU 1-DO-BKUP-0001", { exact: true })).toBeVisible();
      await expect(droplets.getByRole("img")).toHaveAttribute(
        "aria-label",
        /^Daily spend on web-1 \(s-1vcpu-1gb\) \(DigitalOcean, USD\), SKU 1-DO-DROP-0109, last 30 days\./,
      );
      const tableToggle = droplets.getByText("Show the values as a table");
      await tableToggle.focus();
      await page.keyboard.press("Enter");
      await expect(droplets.getByRole("table", { name: `${title}, SKU 1-DO-DROP-0109: daily values for the last 30 days`, exact: true })).toBeVisible();

      // A label stored before SKUs were named keeps the SKU id as its title, with nothing under it.
      const stored = trends.getByRole("figure", { name: "Daily spend on SKU 1-AP-PRO-0002 (DigitalOcean, USD)", exact: true });
      await expect(stored).toBeVisible();
      await expect(stored.getByText(/^SKU /)).toHaveCount(0);
      await expectNoAxeViolations(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });
});
