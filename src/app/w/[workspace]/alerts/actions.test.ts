import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertRule } from "@/lib/data/alert-rules";
import type { BudgetOption } from "@/lib/data/budgets";
import type { ConnectionSummary } from "@/lib/data/connections";
import { EmailSendError, type EmailMessage, type EmailTransport } from "@/lib/email/send";
import type { EmailFrequency } from "@/lib/notifications/model";
import type { AttemptLimit, RateLimitDecision } from "@/lib/rate-limit/attempts";
import type { WorkspaceAccess } from "@/lib/workspaces/access";
import { workspaceAddress } from "@/lib/workspaces/paths";
import { actionDeniedReason, ForbiddenError } from "@/lib/workspaces/permissions";

import { acknowledgeAllAlerts, addConnectAlerts, sendAlertEmailTest } from "./actions";

/*
 * The "Acknowledge all" action (#268): it authorizes the caller for `acknowledge_alert` before it
 * touches anything, acknowledges in the workspace the slug resolves to (never an id from the form),
 * and reports how many it acknowledged and how many are left.
 *
 * The alerts offered at connect (#702): which rule is added comes from the connection re-read on
 * the server, never the form; and the test alert email goes to the signed-in member's own address
 * only, a few an hour at most, recording "As each alert happens" when they never chose a setting.
 */

const mocks = vi.hoisted(() => ({
  requireWorkspaceAction: vi.fn<(slug: string, action: string) => Promise<WorkspaceAccess>>(),
  acknowledgeAll: vi.fn<(workspaceId: string, userId: string) => Promise<number>>(),
  countUnacknowledged: vi.fn<(workspaceId: string) => Promise<number>>(),
  refresh: vi.fn(),
  getConnection: vi.fn<(workspaceId: string, connectionId: string) => Promise<ConnectionSummary | null>>(),
  listAlertRuleChoices: vi.fn<(workspaceId: string) => Promise<AlertRule[]>>(),
  insertAllowance: vi.fn<(workspaceId: string, provider: string) => Promise<number>>(),
  insertSpend: vi.fn<(workspaceId: string, provider: string, amountMinor: number, currency: string) => Promise<number>>(),
  listBudgetOptions: vi.fn<(workspaceId: string) => Promise<BudgetOption[]>>(),
  transport: vi.fn<() => EmailTransport | null>(),
  savedFrequency: vi.fn<(workspaceId: string, userId: string) => Promise<EmailFrequency | null>>(),
  saveFrequency: vi.fn<(workspaceId: string, userId: string, frequency: EmailFrequency) => Promise<boolean>>(),
  countAttempt: vi.fn<(scope: string, limit: AttemptLimit, userId: string, headers: Headers) => Promise<RateLimitDecision>>(),
}));

vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }) }));
vi.mock("@/lib/rate-limit/attempts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit/attempts")>()),
  countAttempt: mocks.countAttempt,
}));
vi.mock("@/lib/workspaces/access", () => ({ requireWorkspaceAction: mocks.requireWorkspaceAction }));
vi.mock("@/lib/data/triggered-alerts", () => ({
  acknowledgeAllTriggeredAlerts: mocks.acknowledgeAll,
  acknowledgeTriggeredAlert: vi.fn(),
  countUnacknowledgedAlerts: mocks.countUnacknowledged,
}));
vi.mock("@/lib/log/logger", () => ({ logError: () => "ref-268" }));
vi.mock("@/lib/data/connections", () => ({ getConnection: mocks.getConnection }));
vi.mock("@/lib/data/budgets", () => ({ listBudgetOptions: mocks.listBudgetOptions }));
vi.mock("@/lib/data/alert-rules", () => ({
  listAlertRuleChoices: mocks.listAlertRuleChoices,
  insertSuggestedAllowanceRules: mocks.insertAllowance,
  insertSuggestedSpendRule: mocks.insertSpend,
}));
vi.mock("@/lib/email/send", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/send")>()),
  emailTransportFromEnv: mocks.transport,
}));
vi.mock("@/lib/data/notification-preferences", () => ({
  DEFAULT_EMAIL_FREQUENCY: "immediate",
  getSavedEmailFrequency: mocks.savedFrequency,
  saveEmailFrequency: mocks.saveFrequency,
}));
vi.mock("@/lib/notifications/unsubscribe", () => ({ unsubscribeToken: () => "token-702" }));

const ACCESS: WorkspaceAccess = {
  user: { id: "26800000-0000-4000-8000-0000000000aa", email: "e2e-owner@example.com", profile: { name: null, avatarUrl: null } },
  workspace: { id: "26800000-0000-4000-8000-000000000001", slug: "acme", name: "Acme", handle: null, address: workspaceAddress({ slug: "acme", handle: null }) },
  role: "admin",
};

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireWorkspaceAction.mockResolvedValue(ACCESS);
  mocks.acknowledgeAll.mockResolvedValue(0);
  mocks.countUnacknowledged.mockResolvedValue(0);
  mocks.listAlertRuleChoices.mockResolvedValue([]);
  mocks.insertAllowance.mockResolvedValue(3);
  mocks.insertSpend.mockResolvedValue(1);
  mocks.listBudgetOptions.mockResolvedValue([]);
  mocks.savedFrequency.mockResolvedValue(null);
  mocks.saveFrequency.mockResolvedValue(true);
  mocks.countAttempt.mockResolvedValue({ allowed: true });
});

describe("acknowledgeAllAlerts", () => {
  it("acknowledges in the caller's workspace and name and reports the count", async () => {
    mocks.acknowledgeAll.mockResolvedValue(6);
    expect(await acknowledgeAllAlerts(null, form({ workspace: "acme" }))).toEqual({ ok: true, acknowledged: 6, remaining: 0 });
    expect(mocks.requireWorkspaceAction).toHaveBeenCalledWith("acme", "acknowledge_alert");
    expect(mocks.acknowledgeAll).toHaveBeenCalledWith(ACCESS.workspace.id, ACCESS.user.id);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("reports zero when nothing was left to acknowledge", async () => {
    mocks.acknowledgeAll.mockResolvedValue(0);
    expect(await acknowledgeAllAlerts(null, form({ workspace: "acme" }))).toEqual({ ok: true, acknowledged: 0, remaining: 0 });
  });

  it("reports the alerts still waiting past the per-call limit", async () => {
    mocks.acknowledgeAll.mockResolvedValue(100);
    mocks.countUnacknowledged.mockResolvedValue(20);
    expect(await acknowledgeAllAlerts(null, form({ workspace: "acme" }))).toEqual({ ok: true, acknowledged: 100, remaining: 20 });
  });

  it("refuses a role that cannot acknowledge, with the reason, before touching any alert", async () => {
    mocks.requireWorkspaceAction.mockRejectedValue(new ForbiddenError("admin", actionDeniedReason("acknowledge_alert")));
    expect(await acknowledgeAllAlerts(null, form({ workspace: "acme" }))).toEqual({
      ok: false,
      message: "Only owners and admins can acknowledge alerts.",
    });
    expect(mocks.acknowledgeAll).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("acknowledges in the workspace the slug resolves to, ignoring a workspace id posted beside it", async () => {
    mocks.acknowledgeAll.mockResolvedValue(1);
    await acknowledgeAllAlerts(null, form({ workspace: "acme", workspaceId: "26800000-0000-4000-8000-000000000999" }));
    expect(mocks.acknowledgeAll).toHaveBeenCalledWith(ACCESS.workspace.id, ACCESS.user.id);
  });

  it.each([
    ["no workspace", {}],
    ["an empty workspace", { workspace: "" }],
  ])("refuses a form with %s as out of date", async (_case, fields) => {
    expect(await acknowledgeAllAlerts(null, form(fields))).toEqual({
      ok: false,
      message: "This form is out of date. Reload the page and try again.",
    });
    expect(mocks.requireWorkspaceAction).not.toHaveBeenCalled();
  });

  it("returns a reference id when the write fails", async () => {
    mocks.acknowledgeAll.mockRejectedValue(new Error("Failed to acknowledge alerts"));
    expect(await acknowledgeAllAlerts(null, form({ workspace: "acme" }))).toEqual({
      ok: false,
      message: "The alerts could not be acknowledged. Try again in a moment.",
      referenceId: "ref-268",
    });
  });
});

const CONNECTION_ID = "70200000-0000-4000-8000-0000000000c1";

function connection(provider: ConnectionSummary["provider"]): ConnectionSummary {
  return {
    id: CONNECTION_ID,
    provider,
    status: "active",
    display_name: "Example team",
    authorized_account_label: null,
    granted_scopes: [],
    missing_scopes: [],
    consecutive_failures: 0,
    last_synced_at: null,
    last_sync_requested_at: null,
    created_at: "2026-12-01T09:00:00+00:00",
  };
}

function offerForm(fields: Record<string, string>): FormData {
  return form({ workspace: "acme", connectionId: CONNECTION_ID, ...fields });
}

describe("addConnectAlerts", () => {
  it("adds the allowance rules for the connection's own provider, whatever provider the form names", async () => {
    mocks.getConnection.mockResolvedValue(connection("resend"));
    expect(await addConnectAlerts(null, offerForm({ allowance: "on", provider: "supabase" }))).toEqual({ ok: true, added: 3 });
    expect(mocks.requireWorkspaceAction).toHaveBeenCalledWith("acme", "manage_budgets");
    expect(mocks.getConnection).toHaveBeenCalledWith(ACCESS.workspace.id, CONNECTION_ID);
    expect(mocks.insertAllowance).toHaveBeenCalledWith(ACCESS.workspace.id, "resend");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("adds a spend rule of 1000 minor units in the provider's fixed currency, ignoring a posted one", async () => {
    mocks.getConnection.mockResolvedValue(connection("vercel"));
    expect(await addConnectAlerts(null, offerForm({ spend: "on", amountPreset: "10", currency: "EUR" }))).toEqual({ ok: true, added: 1 });
    expect(mocks.insertSpend).toHaveBeenCalledWith(ACCESS.workspace.id, "vercel", 1000, "USD");
  });

  it("adds Stripe's spend rule in the currency the member chose, and a custom amount", async () => {
    mocks.getConnection.mockResolvedValue(connection("stripe"));
    await addConnectAlerts(null, offerForm({ spend: "on", amountPreset: "custom", amountCustom: "12.50", currency: "EUR" }));
    expect(mocks.insertSpend).toHaveBeenCalledWith(ACCESS.workspace.id, "stripe", 1250, "EUR");
  });

  it.each([
    ["the box unticked", connection("vercel"), [], { amountPreset: "10" }],
    [
      "a rule that already covers the provider",
      connection("resend"),
      [{ kind: "allowance_percent", scope: "workspace", provider: null, connection_id: null, currency: null }],
      { allowance: "on" },
    ],
  ] as const)("adds nothing with %s (boundary)", async (_case, found, rules, fields) => {
    mocks.getConnection.mockResolvedValue(found);
    mocks.listAlertRuleChoices.mockResolvedValue(rules.map((rule) => ({ ...ruleRow, ...rule })));
    expect(await addConnectAlerts(null, offerForm(fields))).toEqual({ ok: true, added: 0 });
    expect(mocks.insertAllowance).not.toHaveBeenCalled();
    expect(mocks.insertSpend).not.toHaveBeenCalled();
  });

  it("adds the spend rule when the only budget rule counts another provider's budget, read on the server", async () => {
    mocks.getConnection.mockResolvedValue(connection("vercel"));
    mocks.listAlertRuleChoices.mockResolvedValue([{ ...ruleRow, kind: "budget_percent", budget_id: "70200000-0000-4000-8000-0000000000b1" }]);
    mocks.listBudgetOptions.mockResolvedValue([
      {
        id: "70200000-0000-4000-8000-0000000000b1",
        name: "GitHub",
        scope: "provider",
        provider: "github",
        connection_id: null,
        amount_minor: 5000,
        currency: "USD",
      },
    ]);
    expect(await addConnectAlerts(null, offerForm({ spend: "on", amountPreset: "10" }))).toEqual({ ok: true, added: 1 });
    expect(mocks.listBudgetOptions).toHaveBeenCalledWith(ACCESS.workspace.id);
    expect(mocks.insertSpend).toHaveBeenCalledWith(ACCESS.workspace.id, "vercel", 1000, "USD");
  });

  it("explains a custom amount it cannot store, against its field", async () => {
    mocks.getConnection.mockResolvedValue(connection("vercel"));
    const result = await addConnectAlerts(null, offerForm({ spend: "on", amountPreset: "custom", amountCustom: "ten" }));
    expect(result).toMatchObject({ ok: false, fieldErrors: { amountCustom: expect.stringMatching(/^Enter the amount as a number/) } });
    expect(mocks.insertSpend).not.toHaveBeenCalled();
  });

  it.each([
    ["a spend box for an allowance provider", "resend", { spend: "on", amountPreset: "10" }],
    ["any box for a provider with no rule to offer", "sentry", { spend: "on", amountPreset: "10" }],
  ] as const)("refuses %s as out of date (boundary)", async (_case, provider, fields) => {
    mocks.getConnection.mockResolvedValue(connection(provider));
    expect(await addConnectAlerts(null, offerForm(fields))).toEqual({ ok: false, message: "This form is out of date. Reload the page and try again." });
    expect(mocks.insertSpend).not.toHaveBeenCalled();
  });

  it("says the connection is gone when it is not in the caller's workspace (boundary: wrong owner)", async () => {
    mocks.getConnection.mockResolvedValue(null);
    expect(await addConnectAlerts(null, offerForm({ allowance: "on" }))).toEqual({
      ok: false,
      message: "This connection no longer exists. Reload the page to see the current connections.",
    });
    expect(mocks.insertAllowance).not.toHaveBeenCalled();
  });

  it("refuses a viewer with the role's reason before reading the connection", async () => {
    mocks.requireWorkspaceAction.mockRejectedValue(new ForbiddenError("admin", actionDeniedReason("manage_budgets")));
    const result = await addConnectAlerts(null, offerForm({ allowance: "on" }));
    expect(result).toEqual({ ok: false, message: actionDeniedReason("manage_budgets") });
    expect(mocks.getConnection).not.toHaveBeenCalled();
  });
});

const ruleRow: AlertRule = {
  id: "70200000-0000-4000-8000-0000000000r1",
  kind: "allowance_percent",
  scope: "workspace",
  provider: null,
  project_id: null,
  connection_id: null,
  metric_key: null,
  budget_id: null,
  threshold_percent: 75,
  threshold_amount_minor: null,
  currency: null,
  paused: false,
  created_at: "2026-12-01T09:00:00+00:00",
};

describe("sendAlertEmailTest", () => {
  const sent: EmailMessage[] = [];
  const transport: EmailTransport = {
    send: async (message) => {
      sent.push(message);
      return { messageId: "email-702" };
    },
    rfcMessageId: async () => ({ messageId: null, retryable: false, reason: "not needed" }),
  };

  beforeEach(() => {
    sent.length = 0;
    mocks.transport.mockReturnValue(transport);
  });

  it("sends one test email to the member's own address only, whatever the form posts", async () => {
    expect(await sendAlertEmailTest(null, form({ workspace: "acme", to: "someone-else@example.com" }))).toEqual({ ok: true, turnedOn: false });
    expect(mocks.requireWorkspaceAction).toHaveBeenCalledWith("acme", "receive_alert_email");
    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message?.to).toBe(ACCESS.user.email);
    expect(message?.subject).toBe("Test message from StackDash for Acme");
    expect(message?.text).toContain("This is a test message for your alert emails.");
    expect(message?.text).toContain("Unsubscribe: ");
    expect(message?.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(message?.idempotencyKey).toMatch(/^alert-email-test:[0-9a-f-]{36}$/);
  });

  it("counts the attempt against the member and the request's client IP before it sends", async () => {
    mocks.countAttempt.mockImplementation(async () => {
      expect(sent).toHaveLength(0);
      return { allowed: true };
    });
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({ ok: true, turnedOn: false });
    expect(mocks.countAttempt).toHaveBeenCalledTimes(1);
    const [scope, , userId, headers] = mocks.countAttempt.mock.calls[0] ?? [];
    expect([scope, userId, headers?.get("x-forwarded-for")]).toEqual(["alert-email-test", ACCESS.user.id, "203.0.113.7"]);
    expect(sent).toHaveLength(1);
  });

  it("sends a second test the limit allows as a send of its own, never folded into the first by its key", async () => {
    await sendAlertEmailTest(null, form({ workspace: "acme" }));
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({ ok: true, turnedOn: false });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.idempotencyKey).not.toBe(sent[1]?.idempotencyKey);
  });

  it("refuses a test past the limit, says when another can be sent, and sends and records nothing", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T14:00:00.000Z"), toFake: ["Date"] });
    try {
      mocks.countAttempt.mockResolvedValue({ allowed: false, retryAt: new Date("2026-12-01T14:12:00.000Z") });
      expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({
        ok: false,
        message:
          "You have sent several test emails in a short time, so this one was not sent. You can send another in about 12 minutes, at 14:12 London time.",
      });
      expect(sent).toHaveLength(0);
      expect(mocks.saveFrequency).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing when the attempt cannot be counted (boundary: the limiter fails closed here)", async () => {
    mocks.countAttempt.mockRejectedValue(new Error("Counting an attempt failed"));
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({
      ok: false,
      message: "The test email could not be sent. Try again in a moment.",
      referenceId: "ref-268",
    });
    expect(sent).toHaveLength(0);
  });

  it("records As each alert happens when the member never chose a setting, without saying it turned anything on", async () => {
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({ ok: true, turnedOn: false });
    expect(mocks.saveFrequency).toHaveBeenCalledWith(ACCESS.workspace.id, ACCESS.user.id, "immediate");
  });

  it("leaves a digest the member already chose alone", async () => {
    mocks.savedFrequency.mockResolvedValue("weekly");
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({ ok: true, turnedOn: false });
    expect(mocks.saveFrequency).not.toHaveBeenCalled();
  });

  it("turns alert emails the member had off on as each alert happens, and says it did", async () => {
    mocks.savedFrequency.mockResolvedValue("off");
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({ ok: true, turnedOn: true });
    expect(mocks.saveFrequency).toHaveBeenCalledWith(ACCESS.workspace.id, ACCESS.user.id, "immediate");
  });

  it("says email is not set up, and sends and records nothing, when the instance has no email (boundary: null transport)", async () => {
    mocks.transport.mockReturnValue(null);
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({
      ok: false,
      message: "Email is not set up on this instance, so no test email was sent. Post alerts to a channel instead.",
    });
    expect(sent).toHaveLength(0);
    expect(mocks.saveFrequency).not.toHaveBeenCalled();
  });

  it("says the send failed with a reference, and records nothing, when Resend refuses it", async () => {
    mocks.transport.mockReturnValue({ ...transport, send: async () => Promise.reject(new EmailSendError("Resend answered 500", { retryable: true })) });
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({
      ok: false,
      message: "The test email was not sent. Try again in a moment, or post alerts to a channel instead.",
      referenceId: "ref-268",
    });
    expect(mocks.saveFrequency).not.toHaveBeenCalled();
  });

  it("sends nothing for an account without an email address (boundary)", async () => {
    mocks.requireWorkspaceAction.mockResolvedValue({ ...ACCESS, user: { ...ACCESS.user, email: null } });
    const result = await sendAlertEmailTest(null, form({ workspace: "acme" }));
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/^Your account has no email address/) });
    expect(sent).toHaveLength(0);
  });

  it("refuses a viewer, who receives no alert email, before sending", async () => {
    mocks.requireWorkspaceAction.mockRejectedValue(new ForbiddenError("admin", actionDeniedReason("receive_alert_email")));
    expect(await sendAlertEmailTest(null, form({ workspace: "acme" }))).toEqual({ ok: false, message: actionDeniedReason("receive_alert_email") });
    expect(sent).toHaveLength(0);
  });
});
