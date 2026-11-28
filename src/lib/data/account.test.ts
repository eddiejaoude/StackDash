import { afterEach, describe, expect, it, vi } from "vitest";

import { deleteUserAccount } from "./account";

/*
 * Account deletion and the support images in the account's folder (#680). No cascade reaches
 * Storage, so deleteUserAccount deletes the folder's objects before the auth user; a Storage
 * failure must not keep the account, because the retention job deletes objects no row names. The
 * service role client, the Storage helper, and the logger are replaced; the plan is the real one.
 */

const { deleteOwnerObjects, deleteUser, logError, memberships, members } = vi.hoisted(() => ({
  deleteOwnerObjects: vi.fn<(ownerId: string) => Promise<number>>(),
  deleteUser: vi.fn<(userId: string) => Promise<{ error: null }>>(async () => ({ error: null })),
  logError: vi.fn(() => "REF-TEST"),
  memberships: { rows: [] as unknown[] },
  members: { rows: [] as unknown[] },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== "workspace_members") throw new Error(`Unexpected table ${table}.`);
      return {
        select: () => ({
          eq: () => ({ limit: async () => ({ data: memberships.rows, error: null }) }),
          in: () => ({ limit: async () => ({ data: members.rows, error: null }) }),
        }),
      };
    },
    auth: { admin: { deleteUser } },
  }),
}));
vi.mock("@/lib/support/attachment-store", () => ({ deleteOwnerObjects }));
vi.mock("@/lib/log/logger", () => ({ log: { info: vi.fn(), warn: vi.fn() }, logError }));
vi.mock("@/lib/connections/revoke", () => ({ disconnectConnection: vi.fn(), supportsRevoke: () => true }));
vi.mock("@/lib/data/credentials", () => ({ deleteCredential: vi.fn() }));

const USER_ID = "68100001-0000-4000-8000-000000000000";
const WORKSPACE_ID = "68100aa0-0000-4000-8000-000000000000";

afterEach(() => {
  vi.clearAllMocks();
  memberships.rows = [];
  members.rows = [];
});

describe("deleteUserAccount and the account's support images", () => {
  it("deletes the images in the account's folder, then the auth user", async () => {
    deleteOwnerObjects.mockResolvedValue(2);

    await expect(deleteUserAccount(USER_ID)).resolves.toEqual({ ok: true, outcome: { manual: [], failed: [] } });

    expect(deleteOwnerObjects).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(deleteUser).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(deleteOwnerObjects.mock.invocationCallOrder[0]).toBeLessThan(deleteUser.mock.invocationCallOrder[0] ?? 0);
    expect(logError).not.toHaveBeenCalled();
  });

  it("logs a Storage failure and still deletes the account", async () => {
    const failure = new Error("Deleting support attachment objects failed");
    deleteOwnerObjects.mockRejectedValue(failure);

    await expect(deleteUserAccount(USER_ID)).resolves.toEqual({ ok: true, outcome: { manual: [], failed: [] } });

    expect(logError).toHaveBeenCalledExactlyOnceWith("account.support_objects_delete_failed", failure);
    expect(deleteUser).toHaveBeenCalledExactlyOnceWith(USER_ID);
  });

  it("deletes no image when the plan is blocked by a shared workspace the user alone owns", async () => {
    memberships.rows = [{ role: "owner", workspaces: { id: WORKSPACE_ID, slug: "shared", name: "Shared", is_personal: false } }];
    members.rows = [
      { workspace_id: WORKSPACE_ID, role: "owner" },
      { workspace_id: WORKSPACE_ID, role: "viewer" },
    ];

    const result = await deleteUserAccount(USER_ID);

    expect(result.ok).toBe(false);
    expect(deleteOwnerObjects).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
  });
});
