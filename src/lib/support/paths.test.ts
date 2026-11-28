import { describe, expect, it } from "vitest";

import { ADMIN_PATH } from "@/lib/auth/super-admin";

import { SUPPORT_INBOX_PATH, SUPPORT_MESSAGES_PATH, supportThreadPath } from "./paths";

describe("SUPPORT_INBOX_PATH", () => {
  // Written out in paths.ts because super-admin.ts is server only; src/proxy.ts guards what is
  // under ADMIN_PATH, so the two must not drift apart.
  it("is exactly the super admin path the proxy guards, plus /inbox", () => {
    expect(SUPPORT_INBOX_PATH).toBe(`${ADMIN_PATH}/inbox`);
  });
});

describe("supportThreadPath", () => {
  const THREAD_ID = "68000aa0-0000-4000-8000-000000000000";

  it.each([
    ["the messages page", SUPPORT_MESSAGES_PATH, `/account/messages?thread=${THREAD_ID}`],
    ["the inbox", SUPPORT_INBOX_PATH, `/app/admin/inbox?thread=${THREAD_ID}`],
  ] as const)("opens one conversation on %s", (_title, path, expected) => {
    expect(supportThreadPath(path, THREAD_ID)).toBe(expected);
  });

  it("encodes an id that would otherwise end the query", () => {
    expect(supportThreadPath(SUPPORT_MESSAGES_PATH, "a&b=c#d")).toBe("/account/messages?thread=a%26b%3Dc%23d");
  });
});
