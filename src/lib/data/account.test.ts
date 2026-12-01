import { afterEach, describe, expect, it, vi } from "vitest";

import { deleteUserAccount } from "./account";

/*
 * Account deletion, the support images in the account's folder (#680), and the account's invite
 * (#359). No cascade reaches Storage, so deleteUserAccount deletes the folder's objects before the
 * auth user; a Storage failure must not keep the account, because the retention job deletes objects
 * no row names. No foreign key ties the invite to the auth user, so it is deleted by email once the
 * auth user is gone; a failure there is logged and the account stays deleted. The service role
 * client, the Storage helper, and the logger are replaced; the plan is the real one.
 */

type AuthError = { status: number } | null;

const { deleteInvite, deleteOwnerObjects, deleteUser, getUserById, logError, memberships, members } = vi.hoisted(() => ({
  deleteInvite: vi.fn<(column: string, value: string) => Promise<{ error: { code: string } | null }>>(async () => ({
    error: null,
  })),
  deleteOwnerObjects: vi.fn<(ownerId: string) => Promise<number>>(),
  deleteUser: vi.fn<(userId: string) => Promise<{ error: AuthError }>>(async () => ({ error: null })),
  getUserById: vi.fn<
    (userId: string) => Promise<{ data: { user: { email?: string; user_metadata: Record<string, unknown> } }; error: AuthError }>
  >(async () => ({ data: { user: { email: "Ada.Example@Example.com", user_metadata: {} } }, error: null })),
  logError: vi.fn(() => "REF-TEST"),
  memberships: { rows: [] as unknown[] },
  members: { rows: [] as unknown[] },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === "access_invites") return { delete: () => ({ eq: deleteInvite }) };
      if (table !== "workspace_members") throw new Error(`Unexpected table ${table}.`);
      return {
        select: () => ({
          eq: () => ({ limit: async () => ({ data: memberships.rows, error: null }) }),
          in: () => ({ limit: async () => ({ data: members.rows, error: null }) }),
        }),
      };
    },
    auth: { admin: { deleteUser, getUserById } },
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

  it("deletes no image and no invite when the plan is blocked by a shared workspace the user alone owns", async () => {
    memberships.rows = [{ role: "owner", workspaces: { id: WORKSPACE_ID, slug: "shared", name: "Shared", is_personal: false } }];
    members.rows = [
      { workspace_id: WORKSPACE_ID, role: "owner" },
      { workspace_id: WORKSPACE_ID, role: "viewer" },
    ];

    const result = await deleteUserAccount(USER_ID);

    expect(result.ok).toBe(false);
    expect(deleteOwnerObjects).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
    expect(getUserById).not.toHaveBeenCalled();
    expect(deleteInvite).not.toHaveBeenCalled();
  });
});

describe("deleteUserAccount and the account's invite", () => {
  it("deletes the invite by the lowercased email once the auth user is deleted", async () => {
    deleteOwnerObjects.mockResolvedValue(0);

    await expect(deleteUserAccount(USER_ID)).resolves.toEqual({ ok: true, outcome: { manual: [], failed: [] } });

    expect(getUserById).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(deleteInvite).toHaveBeenCalledExactlyOnceWith("email", "ada.example@example.com");
    expect(deleteUser.mock.invocationCallOrder[0]).toBeLessThan(deleteInvite.mock.invocationCallOrder[0] ?? 0);
    expect(logError).not.toHaveBeenCalled();
  });

  it("logs a failed invite delete with a reference id and still reports the account deleted", async () => {
    deleteOwnerObjects.mockResolvedValue(0);
    deleteInvite.mockResolvedValueOnce({ error: { code: "57014" } });

    await expect(deleteUserAccount(USER_ID)).resolves.toEqual({ ok: true, outcome: { manual: [], failed: [] } });

    expect(deleteUser).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(logError).toHaveBeenCalledExactlyOnceWith("account.invite_delete_failed", expect.any(Error));
    expect(JSON.stringify(logError.mock.calls)).not.toContain("example.com");
  });

  it("keeps the invite when deleting the auth user fails, so the person can still sign in", async () => {
    deleteOwnerObjects.mockResolvedValue(0);
    deleteUser.mockResolvedValueOnce({ error: { status: 500 } });

    await expect(deleteUserAccount(USER_ID)).rejects.toThrow("Deleting the auth user failed (status 500).");

    expect(deleteInvite).not.toHaveBeenCalled();
  });

  it("deletes no invite for an auth user without an email address", async () => {
    deleteOwnerObjects.mockResolvedValue(0);
    getUserById.mockResolvedValueOnce({ data: { user: { user_metadata: {} } }, error: null });

    await expect(deleteUserAccount(USER_ID)).resolves.toEqual({ ok: true, outcome: { manual: [], failed: [] } });

    expect(deleteUser).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(deleteInvite).not.toHaveBeenCalled();
  });
});
