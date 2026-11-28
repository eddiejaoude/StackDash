import { describe, expect, it } from "vitest";

import { MEMBER_NAME_MAX_CHARS } from "./limits";
import { memberName, supportMember } from "./member";

const USER_ID = "68000001-0000-4000-8000-000000000000";
const AVATAR = "https://avatars.githubusercontent.com/u/1?v=4";

function row(overrides: Partial<Parameters<typeof supportMember>[0]>) {
  return { user_id: USER_ID, member_email: "ada@example.com", member_name: "Ada Example", member_avatar_url: AVATAR, ...overrides };
}

describe("supportMember", () => {
  it("keeps a GitHub avatar, sized, and the name and email as written", () => {
    expect(supportMember(row({}))).toEqual({
      userId: USER_ID,
      email: "ada@example.com",
      name: "Ada Example",
      avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4&s=64",
    });
  });

  // profiles.avatar_url is the member's to write: anything but a GitHub avatar would be a request the
  // member chose for every operator's browser.
  it.each([
    ["no avatar", null],
    ["a path on this origin, sent with the operator's cookies", "/api/support/inbox/unread"],
    ["a URL on the Supabase origin", "http://127.0.0.1:54321/storage/v1/object/public/x/y.png"],
    ["a data: URL that would ride in every roster row", `data:image/png;base64,${"A".repeat(4096)}`],
    ["plain http to GitHub", "http://avatars.githubusercontent.com/u/1"],
    ["a look-alike host", "https://avatars.githubusercontent.com.example.com/u/1"],
    ["a script URL", "javascript:alert(1)"],
    ["an empty string", ""],
  ])("has no avatar for %s", (_title, avatar) => {
    expect(supportMember(row({ member_avatar_url: avatar })).avatarUrl).toBeNull();
  });
});

describe("memberName", () => {
  it.each([
    ["no name", null, null],
    ["an empty name", "", null],
    ["only whitespace and breaks", " \n\t ", null],
    ["only control characters", "\u0000\u0007", null],
    ["a name with line breaks, put on one line", "Ada\nExample", "Ada Example"],
    ["a name with a control character in it", "Ada\u0007Example", "Ada Example"],
    ["padding and runs of spaces", "  Zoë   🚀  ", "Zoë 🚀"],
  ])("%s", (_title, raw, expected) => {
    expect(memberName(raw)).toBe(expected);
  });

  it("keeps a name of exactly the limit, counting an emoji once, and cuts one more with an ellipsis", () => {
    const atLimit = "😀".repeat(MEMBER_NAME_MAX_CHARS);
    expect(memberName(atLimit)).toBe(atLimit);
    const cut = memberName("a".repeat(MEMBER_NAME_MAX_CHARS + 1));
    expect(cut).toBe(`${"a".repeat(MEMBER_NAME_MAX_CHARS)}…`);
  });

  it("cuts a very long name to the limit", () => {
    const cut = memberName("x".repeat(100_000)) ?? "";
    expect([...cut]).toHaveLength(MEMBER_NAME_MAX_CHARS + 1);
  });
});
