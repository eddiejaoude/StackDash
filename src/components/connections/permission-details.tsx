import type { Permission } from "@/lib/adapters/types";

/**
 * One permission a provider grant asks for or holds (#40): its scope, "Read" or "Full access" in
 * words as well as color, what it allows, and for full access why StackDash needs it. The connect
 * screen, the connection page's list of write access, and the public integration pages all render
 * it, so they describe a permission in the same words. The caller renders the list item around it;
 * `compact` is the tighter spacing of a list nested inside a panel section.
 */
export function PermissionDetails({ permission, compact = false }: { permission: Permission; compact?: boolean }) {
  const gap = compact ? "mt-1" : "mt-2";
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <code className="font-mono text-xs">{permission.scope}</code>
        <span
          className={`rounded-full border px-2 py-0.5 text-xs font-medium ${
            permission.access === "full" ? "border-warning/50 text-warning" : "border-line-strong text-muted"
          }`}
        >
          {permission.access === "full" ? "Full access" : "Read"}
        </span>
      </div>
      <p className={`${gap} leading-6`}>{permission.description}</p>
      {permission.access === "full" ? (
        <p className={`${gap} leading-6 text-muted`}>
          <span className="font-medium text-foreground">Why full access: </span>
          {permission.fullAccessReason}
        </p>
      ) : null}
    </>
  );
}
