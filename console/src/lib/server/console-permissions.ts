/**
 * The verified Clerk organization claims the membership checks read. Kept
 * structural and free of runtime imports so a server module can share this
 * seam without pulling `server/console` (and its Next.js global types) into
 * files that non-console programs compile.
 */
export interface OrgMembershipClaims {
  orgRole: string | undefined;
  orgPermissions: readonly string[] | undefined;
  has?: (params: { role?: string; permission?: string }) => boolean;
}

/**
 * True when the caller may change organization-owned state, such as membership
 * or the organization's permanent sender address. A Clerk role decides this
 * because the state belongs to every member rather than to the person asking.
 */
export function canManageOrgMembers(caller: OrgMembershipClaims): boolean {
  // Clerk sessions may expose the built-in organization admin role with or
  // without the `org:` prefix. The runtime accepts both forms, so the console
  // must do the same before allowing workspace configuration changes.
  if (caller.orgRole === "admin" || caller.orgRole === "org:admin") return true;
  if (caller.orgPermissions?.includes("org:sys_memberships:manage")) return true;
  if (typeof caller.has === "function") {
    if (caller.has({ role: "org:admin" })) return true;
    if (caller.has({ permission: "org:sys_memberships:manage" })) return true;
  }
  return false;
}

/**
 * True when the caller may create, edit, disable, delete, or roll back their
 * organization's configuration, which is Clerk's member-management permission.
 */
export function canManageOrgConfig(caller: OrgMembershipClaims): boolean {
  return canManageOrgMembers(caller);
}
