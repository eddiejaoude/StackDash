import type { Locator, Page } from "@playwright/test";

import { E2E_USERS, expect, ownerTest, viewerTest } from "./fixtures/auth";
import { expectNoAxeViolations } from "./fixtures/axe";
import { connectSimulated, makeConnectionsNotDue } from "./fixtures/connections";
import { adminClient, CONNECTION_URL, createTestWorkspace, deleteTestWorkspace, notDueForAMonth, type TestWorkspace } from "./fixtures/db";
import { fakeEmails } from "./fixtures/fake-resend";
import { expectHydrated } from "./fixtures/hydration";
import { tabTo } from "./fixtures/keyboard";
import { clearUserAttempts, clientAddress } from "./fixtures/rate-limit";
import { startReceiver, stopReceiver } from "./fixtures/webhook-receiver";

/*
 * Alerts offered when a provider connects (#702): the connection page's success state offers the
 * rule the provider's adapter declares, ticked, added only on confirm, then asks where alerts go,
 * with a test email to the fake Resend API (e2e/fixtures/fake-resend.ts) or a test message to a
 * channel on this machine (e2e/fixtures/webhook-receiver.ts). Every connection is made not due
 * once it lands, so no tick syncs it here, and the spec stays in the `chromium` project.
 */

const UNUSUAL_DAY_ON =
  "Unusual day detection is already on: StackDash flags a day of spend or usage far above the 14 days before it, once there are 7 days to compare.";
// The three suggested rules are added together, so whichever is listed first names the cover.
const RESEND_COVERED = /^Covered by an existing alert rule: Alert at (75|90|100)% of every allowance, for Resend\.$/;
const RESEND_COVERED_PAUSED = /^Covered by an existing alert rule: Alert at (75|90|100)% of every allowance, for Resend \(paused\)\.$/;

function offer(page: Page, provider: string): Locator {
  return page.getByRole("region", { name: `Get alerts for ${provider}` });
}

async function connect(page: Page, workspace: TestWorkspace, provider: string): Promise<void> {
  await connectSimulated(page, workspace.slug, provider);
  await makeConnectionsNotDue(page, workspace.id);
  await expect(page.getByRole("status").filter({ hasText: `${provider} connected` })).toBeVisible();
  await expectHydrated(page);
}

type RuleRow = { kind: string; scope: string; provider: string | null; threshold_percent: number | null; threshold_amount_minor: number | null; currency: string | null };

async function rulesOf(workspace: TestWorkspace): Promise<RuleRow[]> {
  const { data, error } = await adminClient()
    .from("alert_rules")
    .select("kind, scope, provider, threshold_percent, threshold_amount_minor, currency")
    .eq("workspace_id", workspace.id)
    .order("threshold_percent", { ascending: true });
  if (error) throw new Error(`Reading the rules failed (code ${error.code}).`);
  return data;
}

async function emailFrequencyOf(workspace: TestWorkspace): Promise<string | null> {
  const { data, error } = await adminClient()
    .from("notification_preferences")
    .select("email_frequency")
    .eq("workspace_id", workspace.id)
    .eq("user_id", workspace.ownerId)
    .maybeSingle();
  if (error) throw new Error(`Reading the email setting failed (code ${error.code}).`);
  return data?.email_frequency ?? null;
}

ownerTest.describe("alerts offered at connect", () => {
  ownerTest("Resend: adds the allowance rules on confirm, and a reconnect never offers them twice", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect Resend");
    try {
      await connect(page, workspace, "Resend");
      const section = offer(page, "Resend");
      const rule = section.getByRole("checkbox", { name: "Alert at 75%, 90%, and 100% of each Resend allowance" });
      await expect(rule).toBeChecked();
      await expect(section.getByText(UNUSUAL_DAY_ON)).toBeVisible();
      // Where alerts go waits until the rule is confirmed or skipped.
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toHaveCount(0);
      await expectNoAxeViolations(page);

      await section.getByRole("button", { name: "Add these alerts" }).click();
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toBeFocused();
      await expect(section.getByRole("status").filter({ hasText: "3 alerts added." })).toBeVisible();
      await expect(section.getByText(RESEND_COVERED)).toBeVisible();
      await expectNoAxeViolations(page);
      expect(await rulesOf(workspace)).toEqual(
        [75, 90, 100].map((percent) => ({
          kind: "allowance_percent",
          scope: "provider",
          provider: "resend",
          threshold_percent: percent,
          threshold_amount_minor: null,
          currency: null,
        })),
      );

      // Reconnecting lands on the success state again: the rules exist, so nothing is offered twice.
      await page.getByRole("region", { name: "Manage" }).getByRole("link", { name: "Reconnect", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Reconnect Resend");
      await page.getByRole("button", { name: "Continue to Resend" }).click();
      await expect(page).toHaveURL(CONNECTION_URL);
      await makeConnectionsNotDue(page, workspace.id);
      await expect(section.getByText(RESEND_COVERED)).toBeVisible();
      await expect(section.getByRole("checkbox")).toHaveCount(0);
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toBeVisible();
      expect(await rulesOf(workspace)).toHaveLength(3);

      // A paused rule still covers the provider, and the offer says it is paused.
      const { error: pauseError } = await adminClient().from("alert_rules").update({ paused: true }).eq("workspace_id", workspace.id);
      if (pauseError) throw new Error(`Pausing the rules failed (code ${pauseError.code}).`);
      await page.reload();
      await expect(section.getByText(RESEND_COVERED_PAUSED)).toBeVisible();

      // Alert settings lists what was added.
      await page.goto(`/w/${workspace.slug}/alerts/settings`);
      await expect(page.getByRole("list", { name: "Alert rules" }).getByRole("listitem")).toHaveCount(3);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("Vercel, keyboard only: a $10.00 spend rule, then Email me and one test email", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect Vercel");
    try {
      await connect(page, workspace, "Vercel");
      const section = offer(page, "Vercel");
      const rule = section.getByRole("checkbox", { name: "Alert when Vercel spend reaches $10.00 in a billing period" });
      const amount = section.getByLabel("Amount");
      await expect(rule).toBeChecked();
      await expect(amount.getByRole("option")).toHaveText(["$5.00", "$10.00", "$25.00", "$50.00", "Custom amount"]);
      await expect(amount).toHaveValue("10");
      // A fixed currency: nothing to choose.
      await expect(section.getByLabel("Currency")).toHaveCount(0);

      // From the section's heading: the rule, its amount, then Add these alerts, one Tab each.
      await section.getByRole("heading", { name: "Get alerts for Vercel" }).focus();
      await tabTo(page, rule, 1);
      await tabTo(page, amount, 1);
      await tabTo(page, section.getByRole("button", { name: "Add these alerts" }), 1);
      await page.keyboard.press("Enter");
      const destination = section.getByRole("heading", { name: "Where should alerts go?" });
      await expect(destination).toBeFocused();
      expect(await rulesOf(workspace)).toEqual([
        { kind: "spend_amount", scope: "provider", provider: "vercel", threshold_percent: null, threshold_amount_minor: 1000, currency: "USD" },
      ]);

      // The test email counts against the e2e owner, whom every run shares, and the client address:
      // a fresh count for each, so earlier runs within the limit's window never refuse this one.
      await clearUserAttempts("alert-email-test", workspace.ownerId);
      await page.setExtraHTTPHeaders({ "x-forwarded-for": clientAddress() });
      const emailMe = section.getByRole("radio", { name: "Email me" });
      await tabTo(page, emailMe, 1);
      await page.keyboard.press("Space");
      await expect(emailMe).toBeChecked();
      await expect(emailMe).toHaveAccessibleDescription(`As each alert happens, to ${E2E_USERS.owner.email}.`);
      await tabTo(page, section.getByRole("button", { name: "Send a test email" }), 1);
      await page.keyboard.press("Enter");
      await expect(section.getByRole("status").filter({ hasText: `Test email sent to ${E2E_USERS.owner.email}.` })).toBeVisible();
      await expectNoAxeViolations(page);

      // Exactly one message, to the member's own address, and their choice is kept.
      const mail = (await fakeEmails()).filter((email) => email.subject === `Test message from StackDash for ${workspace.name}`);
      expect(mail).toHaveLength(1);
      expect(mail[0]?.to).toEqual([E2E_USERS.owner.email]);
      expect(await emailFrequencyOf(workspace)).toBe("immediate");

      // The rule is covered and alerts have somewhere to go: nothing is left to offer.
      await page.reload();
      await expect(page.getByRole("region", { name: "Status" })).toBeVisible();
      await expect(offer(page, "Vercel")).toHaveCount(0);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("Stripe: the fee rule names the counted currency, which the member chooses", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect Stripe");
    try {
      await connect(page, workspace, "Stripe");
      const section = offer(page, "Stripe");
      await expect(section.getByRole("checkbox", { name: "Alert when Stripe fees reach $10.00 in a billing period" })).toBeChecked();
      const currency = section.getByLabel("Currency");
      await expect(currency).toHaveValue("USD");
      await expect(currency).toHaveAccessibleDescription("Only USD fees are counted.");
      await currency.selectOption("EUR");
      await expect(currency).toHaveAccessibleDescription("Only EUR fees are counted.");
      await expect(section.getByRole("checkbox", { name: "Alert when Stripe fees reach €10.00 in a billing period" })).toBeChecked();
      await expectNoAxeViolations(page);

      await section.getByRole("button", { name: "Add these alerts" }).click();
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toBeFocused();
      expect(await rulesOf(workspace)).toEqual([
        { kind: "spend_amount", scope: "provider", provider: "stripe", threshold_percent: null, threshold_amount_minor: 1000, currency: "EUR" },
      ]);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("Sentry: no rule to offer, and a channel added and tested from the offer", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect Sentry");
    const receiver = await startReceiver();
    try {
      await connect(page, workspace, "Sentry");
      const section = offer(page, "Sentry");
      await expect(section.getByText("Sentry reports no allowances or spend, so there is no rule to suggest.")).toBeVisible();
      await expect(section.getByRole("checkbox")).toHaveCount(0);
      await expect(section.getByRole("button", { name: "Add these alerts" })).toHaveCount(0);
      await expect(section.getByText(UNUSUAL_DAY_ON)).toBeVisible();
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toBeVisible();
      await expectNoAxeViolations(page);

      await section.getByRole("radio", { name: "Post to a channel" }).check();
      const form = section.getByRole("form", { name: "Add a channel" });
      await form.getByLabel("Where to post").selectOption({ label: "Webhook" });
      await form.getByLabel("Channel name").fill("Ops webhook");
      await form.getByLabel("Webhook URL").fill(receiver.url);
      await form.getByRole("button", { name: "Add channel" }).click();
      await expect(form.getByRole("status")).toContainText("Channel added. Send a test message to check it.");
      // The page now has a channel, and the offer stays until it is left: the secret is shown once.
      await expect(form.getByText(/^whsec_/)).toBeVisible();
      // Choosing Email me hides the channel form without removing it, so the secret survives the switch.
      await section.getByRole("radio", { name: "Email me" }).check();
      await expect(form).toBeHidden();
      await section.getByRole("radio", { name: "Post to a channel" }).check();
      await expect(form.getByText(/^whsec_/)).toBeVisible();

      const added = section.getByRole("list", { name: "Channels added" }).getByRole("listitem").filter({ hasText: "Ops webhook" });
      await added.getByRole("button", { name: /^Send test message/ }).click();
      await expect(added.getByText("Test message sent to Ops webhook.")).toBeVisible();
      expect(receiver.received).toHaveLength(1);
      expect(receiver.received[0]?.body).toContain(`Test message from StackDash for ${workspace.name}`);
      expect(await rulesOf(workspace)).toEqual([]);
      await expectNoAxeViolations(page);

      await page.reload();
      await expect(page.getByRole("region", { name: "Status" })).toBeVisible();
      await expect(offer(page, "Sentry")).toHaveCount(0);
    } finally {
      await stopReceiver(receiver.server);
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("unticking the rule, or skipping it, adds nothing", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect skip");
    try {
      await connect(page, workspace, "Resend");
      const section = offer(page, "Resend");
      await section.getByRole("checkbox", { name: /^Alert at 75%/ }).uncheck();
      await section.getByRole("button", { name: "Add these alerts" }).click();
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toBeFocused();
      await expect(section.getByText("No alerts added. You can add them any time on Alert settings.")).toBeVisible();
      expect(await rulesOf(workspace)).toEqual([]);

      // Still offered on the next visit, since nothing covers it yet.
      await page.reload();
      await section.getByRole("button", { name: "Skip alerts for now" }).click();
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toBeFocused();
      await expect(section.getByText("No alerts added. You can add them any time on Alert settings.")).toBeVisible();
      expect(await rulesOf(workspace)).toEqual([]);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("says where alerts already go, and offers the choice when nothing reaches the member", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect found");
    try {
      const admin = adminClient();
      const { error: preferenceError } = await admin
        .from("notification_preferences")
        .insert({ workspace_id: workspace.id, user_id: workspace.ownerId, email_frequency: "off" });
      if (preferenceError) throw new Error(`Seeding the email setting failed (code ${preferenceError.code}).`);
      await connect(page, workspace, "Resend");
      const section = offer(page, "Resend");
      await section.getByRole("button", { name: "Skip alerts for now" }).click();
      await expect(section.getByText("Your alert emails are off, and this workspace has no channel.")).toBeVisible();
      await expect(section.getByRole("radio", { name: "Post to a channel" })).toBeVisible();

      // Emails the member turned off: the test says before and after that it turns them back on.
      await clearUserAttempts("alert-email-test", workspace.ownerId);
      await page.setExtraHTTPHeaders({ "x-forwarded-for": clientAddress() });
      await section.getByRole("radio", { name: "Email me" }).check();
      const emailTest = section.getByRole("form", { name: "Test alert email" });
      await expect(
        emailTest.getByText(`Your alert emails are off. Sending a test turns them on, as each alert happens, to ${E2E_USERS.owner.email}.`),
      ).toBeVisible();
      await emailTest.getByRole("button", { name: "Turn on alert emails and send a test" }).click();
      await expect(
        emailTest
          .getByRole("status")
          .filter({ hasText: `Test email sent to ${E2E_USERS.owner.email}. Your alert emails are now on, as each alert happens.` }),
      ).toBeVisible();
      expect(await emailFrequencyOf(workspace)).toBe("immediate");
      // Nothing on screen still says they are off.
      await expect(section.getByText("Your alert emails are off, and this workspace has no channel.")).toHaveCount(0);
      await expect(emailTest.getByText(`Alert emails go to ${E2E_USERS.owner.email} as each alert happens.`)).toBeVisible();
      await expect(emailTest.getByRole("button", { name: "Send a test email" })).toBeVisible();
      await expectNoAxeViolations(page);

      const { error: offError } = await admin
        .from("notification_preferences")
        .update({ email_frequency: "off" })
        .eq("workspace_id", workspace.id)
        .eq("user_id", workspace.ownerId);
      if (offError) throw new Error(`Turning the email setting off failed (code ${offError.code}).`);

      // A channel that receives only the rules chosen for it, and needs attention: said as found.
      const { error: channelError } = await admin.from("notification_destinations").insert({
        workspace_id: workspace.id,
        kind: "webhook",
        name: "Ops webhook",
        url_host: "hooks.example.com",
        all_rules: false,
        status: "needs_attention",
      });
      if (channelError) throw new Error(`Seeding the channel failed (code ${channelError.code}).`);
      await page.reload();
      await section.getByRole("button", { name: "Skip alerts for now" }).click();
      await expect(section.getByText("Your alert emails are off.", { exact: true })).toBeVisible();
      await expect(
        section.getByText("This workspace has a channel that receives only the rules chosen for it. Check that it receives the rules you need."),
      ).toBeVisible();
      await expect(section.getByText("It needs attention, and gets nothing until a test message succeeds again.")).toBeVisible();
      await expect(section.getByRole("radio")).toHaveCount(0);
      await expectNoAxeViolations(page);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("adding the rule where alerts already go says only what was added", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect added found");
    try {
      const { error } = await adminClient()
        .from("notification_preferences")
        .insert({ workspace_id: workspace.id, user_id: workspace.ownerId, email_frequency: "weekly" });
      if (error) throw new Error(`Seeding the email setting failed (code ${error.code}).`);
      await connect(page, workspace, "Vercel");
      const section = offer(page, "Vercel");
      await section.getByRole("button", { name: "Add these alerts" }).click();
      await expect(section.getByRole("heading", { name: "Where should alerts go?" })).toBeFocused();
      await expect(section.getByRole("status").filter({ hasText: "1 alert added. Alert settings lists it." })).toBeVisible();
      await expect(section.getByText("Your alert emails arrive in a weekly digest.")).toBeVisible();
      await expect(section.getByText(/^No alerts added/)).toHaveCount(0);
      expect(await rulesOf(workspace)).toHaveLength(1);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("says unusual day detection is off, with a link to its setting", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect unusual off");
    try {
      const { error } = await adminClient().from("workspaces").update({ anomaly_detection_enabled: false }).eq("id", workspace.id);
      if (error) throw new Error(`Turning detection off failed (code ${error.code}).`);
      await connect(page, workspace, "Vercel");
      const section = offer(page, "Vercel");
      await expect(section.getByText("Unusual day detection is off for this workspace.")).toBeVisible();
      await expect(section.getByText(UNUSUAL_DAY_ON)).toHaveCount(0);
      await expect(section.getByRole("link", { name: "Turn it on in alert settings" })).toHaveAttribute(
        "href",
        `/w/${workspace.slug}/alerts/settings#unusual-activity-title`,
      );
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });

  ownerTest("the setup checklist links to the newest active connection's offer", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect checklist");
    try {
      const { data, error } = await adminClient()
        .from("connections")
        .insert({
          workspace_id: workspace.id,
          provider: "vercel",
          status: "active",
          granted_at: new Date().toISOString(),
          display_name: "Checklist Vercel",
          poll_interval_seconds: 3600,
          next_sync_at: notDueForAMonth(),
        })
        .select("id")
        .single();
      if (error) throw new Error(`Seeding a connection failed (code ${error.code}).`);

      await page.goto(`/w/${workspace.slug}/timeline`);
      const step = page
        .getByRole("region", { name: "Set up this workspace" })
        .getByRole("listitem")
        .filter({ has: page.getByRole("heading", { name: "Choose where alerts go", exact: true }) });
      const link = step.getByRole("link", { name: "Set up alerts" });
      await expect(link).toHaveAttribute("href", `/w/${workspace.slug}/connections/${data.id}#alerts-offer`);
      await link.click();
      // The offer streams in behind the page's Suspense boundary and still takes focus.
      await expect(page.getByRole("heading", { name: "Get alerts for Vercel" })).toBeFocused();
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });
});

viewerTest.describe("alerts offered at connect as a viewer", () => {
  viewerTest("never sees the offer", async ({ page }) => {
    const workspace = await createTestWorkspace("Alerts at connect viewer");
    try {
      const { data, error } = await adminClient()
        .from("connections")
        .insert({
          workspace_id: workspace.id,
          provider: "vercel",
          status: "active",
          granted_at: new Date().toISOString(),
          display_name: "Viewer Vercel",
          poll_interval_seconds: 3600,
          next_sync_at: notDueForAMonth(),
        })
        .select("id")
        .single();
      if (error) throw new Error(`Seeding a connection failed (code ${error.code}).`);
      await page.goto(`/w/${workspace.slug}/connections/${data.id}?connected=1`);
      await expect(page.getByRole("status").filter({ hasText: "Vercel connected" })).toBeVisible();
      await expect(page.getByRole("region", { name: "Get alerts for Vercel" })).toHaveCount(0);
    } finally {
      await deleteTestWorkspace(workspace);
    }
  });
});
