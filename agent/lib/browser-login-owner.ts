/** Match a verified Clerk member against either stored chat-owner format.
 * Saved browser state always uses the namespaced principal, even when the
 * chat was registered with its bare Clerk user id. Service owners never match.
 */
export function browserLoginOwnerMatches(
  identity: { tenantId: string; principalId: string | null } | null,
  scope: { orgId: string; principalId: string }
): boolean {
  const userId = scope.principalId.slice(6);
  return scope.principalId.startsWith("clerk:") && userId.length > 0 && !userId.includes(":")
    && identity?.tenantId === scope.orgId
    && (identity.principalId === scope.principalId || identity.principalId === userId);
}
