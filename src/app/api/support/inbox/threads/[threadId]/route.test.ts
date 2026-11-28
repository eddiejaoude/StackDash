import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OperatorThreadView, SupportConversation } from "@/lib/support/views";

import { GET } from "./route";

/*
 * Reading a member's conversation in the support inbox is an admin view, logged as one (#680): who
 * read whose conversation, and when, by id only. Through the real handler with the session, the
 * super admin list, and the data layer replaced.
 */

const { getCurrentUser, syncSuperAdminRow, loadOperatorConversation, info, logError } = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  syncSuperAdminRow: vi.fn(async () => undefined),
  loadOperatorConversation: vi.fn(),
  info: vi.fn(),
  logError: vi.fn(() => "REF-TEST"),
}));
vi.mock("@/lib/auth/session", () => ({ getCurrentUser }));
vi.mock("@/lib/auth/super-admin", () => ({
  isSuperAdminEmail: (email: string | null, admins: ReadonlySet<string>) => email !== null && admins.has(email),
  syncSuperAdminRow,
}));
vi.mock("@/lib/env", () => ({ superAdminEmails: () => new Set(["ops@example.com"]) }));
vi.mock("@/lib/support/threads", () => ({ loadOperatorConversation }));
vi.mock("@/lib/log/logger", () => ({ log: { info, warn: vi.fn() }, logError }));

const OPERATOR_ID = "68000003-0000-4000-8000-000000000000";
const MEMBER_ID = "68000001-0000-4000-8000-000000000000";
const THREAD_ID = "68000aa0-0000-4000-8000-000000000000";

const CONVERSATION: SupportConversation<OperatorThreadView> = {
  thread: {
    id: THREAD_ID,
    subject: "Why is the total zero",
    status: "open",
    createdAt: "2026-11-28T10:00:00+00:00",
    lastMessageAt: "2026-11-28T10:00:00+00:00",
    unread: true,
    member: { userId: MEMBER_ID, email: "member@example.com", name: "Member", avatarUrl: null },
    context: { fromPage: "/w/abcdefghij/dashboard", workspaceName: "Acme", memberRole: "owner" },
  },
  messages: [{ id: "68000bb0-0000-4000-8000-000000000000", sender: "user", body: "Why is the total zero?", createdAt: "2026-11-28T10:00:00+00:00", attachments: [] }],
  olderCursor: null,
  seenThrough: "2026-11-28T10:00:00+00:00",
};

function read(threadId = THREAD_ID): Promise<Response> {
  return GET(new NextRequest(`http://localhost/api/support/inbox/threads/${threadId}`), { params: Promise.resolve({ threadId }) });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /api/support/inbox/threads/<id>", () => {
  it("answers an operator the conversation and logs who read whose, by id only", async () => {
    getCurrentUser.mockResolvedValue({ id: OPERATOR_ID, email: "ops@example.com" });
    loadOperatorConversation.mockResolvedValue(CONVERSATION);

    const response = await read();

    expect(response.status).toBe(200);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith("admin.viewed", { userId: OPERATOR_ID, page: "support_conversation", threadId: THREAD_ID, memberId: MEMBER_ID });
    // No email address and no message text in the log line.
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/member@example\.com|total zero/);
  });

  it.each([
    ["a conversation that does not exist", { id: OPERATOR_ID, email: "ops@example.com" }, 404],
    ["a signed-in user who is not a super admin", { id: MEMBER_ID, email: "member@example.com" }, 404],
    ["a signed-out visitor", null, 401],
  ])("logs no view for %s", async (_title, user, status) => {
    getCurrentUser.mockResolvedValue(user);
    loadOperatorConversation.mockResolvedValue(null);

    const response = await read();

    expect(response.status).toBe(status);
    expect(info).not.toHaveBeenCalled();
  });

  it("logs no view when the read fails, and answers its reference", async () => {
    getCurrentUser.mockResolvedValue({ id: OPERATOR_ID, email: "ops@example.com" });
    loadOperatorConversation.mockRejectedValue(new Error("connection refused"));

    const response = await read();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "failed", referenceId: "REF-TEST" });
    expect(info).not.toHaveBeenCalled();
  });
});
