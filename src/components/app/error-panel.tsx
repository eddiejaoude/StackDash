"use client";

import Link from "next/link";
import type { ErrorInfo } from "next/error";
import { useEffect, useRef, useTransition, type ReactNode } from "react";

import { GuardedButton } from "@/components/guarded-button";
import { buttonClass } from "@/components/ui/button";
import { LiveRegion } from "@/components/ui/live-region";

/**
 * The reference id of an error that reached an `error.tsx` boundary, or undefined. Errors from
 * Server Components reach the client with their message replaced and a `digest` that Next.js also
 * writes to the server log, so the digest is the reference id support uses to find the failure.
 * `error.message` is never shown: in development it holds the raw server message, and client-side
 * errors are not scrubbed at all.
 */
export function digestOf(error: unknown): string | undefined {
  if (error instanceof Error && "digest" in error && typeof error.digest === "string" && error.digest !== "") {
    return error.digest;
  }
  return undefined;
}

/**
 * Explains a failure in plain words: what happened, what to do next, and, for unexpected errors,
 * a reference id that matches the server logs. Never pass raw error messages, stack traces, SQL,
 * or provider error codes into it.
 *
 * `focusOnMount` moves focus to its heading once it mounts, so the next Tab reaches its first
 * action. Only a boundary that replaces the whole page passes it (`RouteError`, #763): there,
 * whatever had focus is gone with the page. Inside the workspace shell the header, the command
 * palette, and the support chat stay mounted around the panel, and a background `router.refresh()`
 * that fails (`LiveRefresh`) would otherwise pull focus out of a message the member is typing.
 */
export function ErrorPanel({
  title,
  description,
  referenceId,
  actions,
  focusOnMount = false,
}: {
  title: string;
  description: string;
  referenceId?: string;
  actions?: ReactNode;
  focusOnMount?: boolean;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusOnMount) headingRef.current?.focus();
  }, [focusOnMount]);

  return (
    <LiveRegion tone="error" className="mx-auto max-w-xl rounded-xl border border-danger/40 bg-panel px-6 py-10 sm:px-10">
      <p className="font-mono text-[11px] font-medium text-danger">Error</p>
      <h1 ref={headingRef} tabIndex={focusOnMount ? -1 : undefined} className="mt-2 text-2xl font-semibold tracking-tight">
        {title}
      </h1>
      <p className="mt-3 text-sm leading-6 text-muted">{description}</p>
      {referenceId === undefined ? null : (
        <p className="mt-4 text-sm leading-6 text-muted">
          If this keeps happening, contact support and quote reference{" "}
          <code className="select-all rounded border border-line bg-panel-raised px-1.5 py-0.5 font-mono text-xs text-foreground">
            {referenceId}
          </code>
          . It lets us find what went wrong in our server logs.
        </p>
      )}
      {actions === undefined ? null : <div className="mt-6 flex flex-wrap gap-3">{actions}</div>}
    </LiveRegion>
  );
}

/**
 * The whole page of a route's `error.tsx` boundary outside a workspace (#763): the panel in the
 * page's `main`, with focus on its heading, a retry, and one way out. `retry` reads the segment
 * again on the server, which is what a failed read needs; the digest is the reference id, as
 * `digestOf` explains.
 *
 * `retry` runs in a transition (`startTransition` around `refresh()` and `reset()` in
 * node_modules/next/dist/client/components/error-boundary.js), so the panel stays on screen while
 * the segment is read again, and a read that fails again commits the same panel. Started inside
 * this component's own transition it joins it, so `retrying` holds until that read settles: the
 * button is unavailable and the polite region says so, and a retry that fails again is still seen
 * to have run.
 */
export function RouteError({
  error,
  retry,
  title,
  description,
  alternative,
}: Pick<ErrorInfo, "error" | "retry"> & {
  title: string;
  description: string;
  /** Where to go instead: a page that does not depend on the read that failed. */
  alternative: { href: string; label: string };
}) {
  const referenceId = digestOf(error);
  const [retrying, startRetry] = useTransition();
  return (
    <main id="main" className="flex flex-1 flex-col items-center justify-center px-6 py-16">
      <ErrorPanel
        title={title}
        description={description}
        {...(referenceId === undefined ? {} : { referenceId })}
        focusOnMount
        actions={
          <>
            <GuardedButton
              type="button"
              unavailable={retrying}
              onClick={() => startRetry(() => retry())}
              className={`${buttonClass("primary")} aria-disabled:cursor-wait`}
            >
              Try again
            </GuardedButton>
            <Link href={alternative.href} className={buttonClass("secondary")}>
              {alternative.label}
            </Link>
          </>
        }
      />
      {/* Outside the panel's assertive region, and always mounted, so the change is announced politely. */}
      <LiveRegion tone="status" as="p" className="mt-4 min-h-6 text-sm leading-6 text-muted">
        {retrying ? "Trying again" : null}
      </LiveRegion>
    </main>
  );
}
