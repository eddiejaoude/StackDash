import type { Instrumentation } from "next";

/**
 * Runs once when a server instance starts, before it serves a request
 * (node_modules/next/dist/docs/01-app/02-guides/instrumentation.md).
 *
 * Reconciles the super admin mirror (#680, src/lib/auth/super-admin.ts): every row whose account
 * email is no longer in STACKDASH_SUPER_ADMIN_EMAILS is deleted, so removing an address and
 * redeploying revokes it, Realtime and Storage access included. Node.js only: the edge runtime
 * cannot run the service role client, and has nothing to reconcile. The reconcile logs a failure
 * and never throws, so a database that is down at start never stops the server starting; the
 * request-time check (requireSuperAdmin, showsAdminLink) removes a stale row on its user's next
 * visit anyway. Not during `next build`, which has no database to reach.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  // Imported here, as the guide's "Importing runtime-specific code" does: a static import would put
  // the service role client into the edge runtime's instrumentation bundle as well.
  const { reconcileSuperAdmins } = await import("@/lib/auth/super-admin");
  await reconcileSuperAdmins();
}

/**
 * Called by Next.js for every error it captures while serving a request: a Server Component render,
 * a route handler, a Server Action, or the proxy ("onRequestError" in
 * node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/instrumentation.md).
 * Writes one structured `request.failed` record per failure (#811), so the `digest` an `error.tsx`
 * boundary shows as its reference id (`digestOf` in src/components/app/error-panel.tsx) is a field
 * support can search for, beside the route it failed on. Next.js reports a Server Component error
 * once, from the server render, and skips its navigation signals (`notFound()`, `redirect()`), as
 * `createReactServerErrorHandler` and `createHTMLErrorHandler` in
 * node_modules/next/dist/server/app-render/create-error-handler.js show.
 *
 * The record names the route by its pattern (`context.routePath`, such as `/account` or
 * `/w/[workspace]/connections`, with no slug, id, or query string) and never reads `request`: its
 * `path` keeps the query string, which can carry a signed token (`/unsubscribe?token=`), and its
 * headers carry the session cookies. The error goes through the logger's redaction like every
 * other logged error.
 *
 * Node.js only, as `register` is: the logger writes to `process.stderr`, which the edge runtime
 * does not have.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, _request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Imported here rather than statically, as the guide's "Importing runtime-specific code" does:
  // a static import would put the Node.js-only logger into the edge instrumentation bundle too.
  const { log } = await import("@/lib/log/logger");
  log.error("request.failed", {
    digest: digestOf(error),
    routePath: context.routePath,
    routeType: context.routeType,
    renderSource: context.renderSource,
    error,
  });
};

/**
 * The digest Next.js gave the error, which is the reference id the boundary shows. An error from a
 * route handler or the proxy reaches Next.js as thrown, with none, and the record then leaves the
 * field out.
 */
function digestOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("digest" in error)) return undefined;
  return typeof error.digest === "string" && error.digest !== "" ? error.digest : undefined;
}
