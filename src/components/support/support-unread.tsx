"use client";

import { createContext, use, useCallback, useMemo, useState, type ReactNode } from "react";

import { UNREAD_COUNT_CAP } from "@/lib/support/limits";
import { laterUnread, unreadBadgeLabel, type UnreadCount } from "@/lib/support/unread";

/*
 * Support chat's unread counts in the app shell (#680): the member's own (the launcher and the
 * Messages link) and, for a super admin, the operator's (the Admin link). The shell starts the read
 * on the server without awaiting it (loadSupportShell) and hands the promise down; each badge
 * unwraps it with `use()` behind its own Suspense boundary, so the header never waits for a count.
 *
 * After that the counts change in the browser: a mark-read result, or a read after a Realtime hint
 * (GET /api/support/threads, GET /api/support/inbox/unread), hands the scope's count here. Every
 * count says when the database counted it, and a badge shows the newest count it has, from the
 * server render or from the browser alike (laterUnread), never simply the last one to arrive. Reads
 * overlap: the launcher's list read and its mark-read start together, and a refresh of the shell
 * can start before a mark-read and answer after it. An older count landing last must not bring back
 * a badge the reader just cleared. A null count is unknown: the badge keeps what it showed.
 */

/** What the shell knows about the signed-in user for support chat, or null when nobody is signed in. */
export type SupportShell = Readonly<{
  userId: string;
  /** The member's threads with unread replies, or null when unknown. */
  memberUnread: UnreadCount | null;
  /** A super admin's active threads with unread activity; null for anyone else, or when unknown. */
  operatorUnread: UnreadCount | null;
}>;

export type UnreadScope = "member" | "operator";

type Counts = Readonly<Record<UnreadScope, UnreadCount | null>>;

const NOTHING_SET: Counts = { member: null, operator: null };

type ShellState = Readonly<{
  shell: Promise<SupportShell | null>;
  /** The newest count the browser was handed for each scope. */
  set: Counts;
  setCount: (scope: UnreadScope, unread: UnreadCount | null) => void;
}>;

const ShellContext = createContext<ShellState | null>(null);

export function SupportShellProvider({ shell, children }: { shell: Promise<SupportShell | null>; children: ReactNode }) {
  const [set, setSet] = useState<Counts>(NOTHING_SET);
  const setCount = useCallback((scope: UnreadScope, unread: UnreadCount | null) => {
    setSet((current) => {
      const newest = laterUnread(current[scope], unread);
      return newest === current[scope] ? current : { ...current, [scope]: newest };
    });
  }, []);
  const value = useMemo<ShellState>(() => ({ shell, set, setCount }), [shell, set, setCount]);
  return <ShellContext value={value}>{children}</ShellContext>;
}

const NO_SHELL: Promise<SupportShell | null> = Promise.resolve(null);

/** The signed-in user's shell data; suspends until the server read arrives. Null outside the provider. */
export function useSupportShell(): SupportShell | null {
  return use(use(ShellContext)?.shell ?? NO_SHELL);
}

/** The scope's newest count, null when unknown; suspends until the server read arrives. */
export function useUnreadCount(scope: UnreadScope): number | null {
  const state = use(ShellContext);
  const shell = use(state?.shell ?? NO_SHELL);
  if (state === null) return null;
  const rendered = (scope === "member" ? shell?.memberUnread : shell?.operatorUnread) ?? null;
  return laterUnread(rendered, state.set[scope])?.count ?? null;
}

const ignore = (): void => {};

/** Hands a count the server answered to the badges; null, or an older count, leaves them as they are. A no-op outside the provider. */
export function useSetUnreadCount(): (scope: UnreadScope, unread: UnreadCount | null) => void {
  return use(ShellContext)?.setCount ?? ignore;
}

/**
 * The count read from an unread route's JSON body (`{ unread: { count, countedAt } }`), or null
 * when it is unknown or the body has any other shape. Narrowed by hand, so the shell's bundle
 * carries no schema library.
 */
export function unreadFrom(body: unknown): UnreadCount | null {
  if (typeof body !== "object" || body === null) return null;
  const unread: unknown = Reflect.get(body, "unread");
  if (typeof unread !== "object" || unread === null) return null;
  const count: unknown = Reflect.get(unread, "count");
  const countedAt: unknown = Reflect.get(unread, "countedAt");
  return typeof count === "number" && Number.isFinite(count) && typeof countedAt === "string" ? { count, countedAt } : null;
}

/**
 * The count as a pill, "2" or "99+", followed by `reads` for screen readers (" unread" unless the
 * place needs more words), so the number never rests on color or position alone. Nothing at zero
 * or when unknown. Put a space before it inside a link or button, so the accessible name reads
 * "Messages 2 unread".
 */
export function UnreadBadge({ count, reads = "unread" }: { count: number | null; reads?: string }) {
  const label = count === null ? null : unreadBadgeLabel(count, UNREAD_COUNT_CAP);
  if (label === null) return null;
  return (
    <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-xs font-semibold leading-5 text-background">
      {label}
      <span className="sr-only"> {reads}</span>
    </span>
  );
}

/** The scope's badge from the shell, for a parent that wraps it in Suspense. */
export function ShellUnreadBadge({ scope }: { scope: UnreadScope }) {
  return <UnreadBadge count={useUnreadCount(scope)} />;
}
