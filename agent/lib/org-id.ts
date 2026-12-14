/**
 * Clerk identity to workspace slug. Deterministic, so no database or metadata
 * write is needed on signup: the same clerk id always resolves to the same
 * workspace. Callers may pass a verified Clerk user id for a personal tenant or
 * a verified Clerk organization id for a shared tenant.
 *
 * Web Crypto rather than node:crypto, because this runs in next's proxy (edge
 * runtime) as well as in node.
 */
export async function orgIdForClerk(clerkId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clerkId));
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `org-${hex.slice(0, 24)}`;
}
