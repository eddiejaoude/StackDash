import "server-only";

import { notFound } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";

import { getCurrentUser, requireUser, type SessionUser } from "@/lib/auth/session";
import { getWorkspaceMembership, type WorkspaceRef } from "@/lib/data/workspaces";
import { isWorkspaceAddress, workspaceHome } from "@/lib/workspaces/paths";
import {
  actionDeniedReason,
  ForbiddenError,
  hasRoleAtLeast,
  requiredRoleFor,
  type WorkspaceAction,
  type WorkspaceRole,
} from "@/lib/workspaces/permissions";

export type WorkspaceAccess = {
  user: SessionUser;
  workspace: WorkspaceRef;
  role: WorkspaceRole;
};

/**
 * Signs the user in if needed, then confirms they belong to the workspace `address` names (its
 * current handle, its slug, or a handle it released: getWorkspaceMembership, #703) and hold at
 * least `minRole`. A missing workspace and a workspace the user is not a member of both end in
 * `notFound()`, so the response never reveals which addresses exist. A member below `minRole` gets
 * a `ForbiddenError`; pages that want to explain instead should ask for "viewer" and use
 * `canPerform` on the returned role. Links read `workspace.address`, the current one.
 */
export const requireWorkspace = cache(
  async (address: string, minRole: WorkspaceRole): Promise<WorkspaceAccess> => {
    // Verifying the session reads the clock (token expiry). Cookies alone do not stop a runtime
    // prerender, so wait for the real request first or Next reports a current-time prerender error.
    await connection();
    const validAddress = isWorkspaceAddress(address);
    // Send the user back to this workspace after sign-in, but only through a known-safe path.
    const user = await requireUser(validAddress ? workspaceHome(address) : "/app");
    if (!validAddress) notFound();

    const membership = await getWorkspaceMembership(user.id, address);
    if (!membership) notFound();
    if (!hasRoleAtLeast(membership.role, minRole)) throw new ForbiddenError(minRole);

    return { user, workspace: membership.workspace, role: membership.role };
  },
);

/**
 * Whether the signed-in user belongs to the workspace `address` names, for wording a not-found
 * page only: it never redirects or throws `notFound()`, so a signed-out user, an invalid address,
 * and a non-member are all `false`. It reads through the same request caches as
 * `requireWorkspace`, so beside a page that calls that it queries nothing again.
 */
export async function isWorkspaceMember(address: string): Promise<boolean> {
  if (!isWorkspaceAddress(address)) return false;
  const user = await getCurrentUser();
  if (user === null) return false;
  return (await getWorkspaceMembership(user.id, address)) !== null;
}

/**
 * `requireWorkspace` for a specific matrix action, for Server Actions and Route Handlers. Forms post
 * the workspace's slug, which never changes, so a form rendered before a handle change still works.
 */
export async function requireWorkspaceAction(
  address: string,
  action: WorkspaceAction,
): Promise<WorkspaceAccess> {
  try {
    return await requireWorkspace(address, requiredRoleFor(action));
  } catch (error) {
    // Swap the generic role message for the one that names the action.
    if (error instanceof ForbiddenError) {
      throw new ForbiddenError(error.requiredRole, actionDeniedReason(action));
    }
    throw error;
  }
}
