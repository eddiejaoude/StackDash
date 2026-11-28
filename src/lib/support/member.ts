import { githubAvatar } from "@/lib/account/profile";

import { MEMBER_NAME_MAX_CHARS } from "./limits";
import type { SupportMember } from "./views";

/*
 * Who a member is, for operators (#680), read from the member's own profile row. A signed-in user
 * can write anything into profiles.display_name and profiles.avatar_url on their row through the
 * Data API (`grant update (display_name, avatar_url, ...)` in 20261031090000_tenancy.sql), so both
 * are checked here, where the inbox and its email read them, before they reach an operator: the
 * avatar only as a GitHub avatar, the one image host the app's CSP allows (githubAvatar, the account
 * link's own rule), so no member picks what an operator's browser requests; the name on one line
 * and cut to MEMBER_NAME_MAX_CHARS, so no member fills the roster, its accessible names, or the
 * operators' email with it.
 */

// C0 control characters and DEL; a name keeps none of them.
const CONTROL = /[\u0000-\u001f\u007f]/g;

/** A profile name on one line, cut to MEMBER_NAME_MAX_CHARS code points with an ellipsis; null when nothing is left. */
export function memberName(raw: string | null): string | null {
  if (raw === null) return null;
  const line = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (line === "") return null;
  const characters = [...line];
  if (characters.length <= MEMBER_NAME_MAX_CHARS) return line;
  return `${characters.slice(0, MEMBER_NAME_MAX_CHARS).join("").trimEnd()}…`;
}

/** The columns a list row or a conversation's detail carries about its member. */
export type MemberColumns = Readonly<{
  user_id: string;
  member_email: string | null;
  member_name: string | null;
  member_avatar_url: string | null;
}>;

/** The member as operators see them. */
export function supportMember(row: MemberColumns): SupportMember {
  return { userId: row.user_id, email: row.member_email, name: memberName(row.member_name), avatarUrl: githubAvatar(row.member_avatar_url) };
}
