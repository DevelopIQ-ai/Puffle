import { createHash } from "node:crypto";

/**
 * How a member's own connection is told apart from the workspace's shared ones.
 *
 * Executor holds one workspace's connections and knows nothing about puffle's
 * members, so a stable digest of the verified member is written into the
 * connection's own name. Executor canonicalizes punctuation and case when it
 * saves a name, so private names use lowercase letters and digits only. What
 * puffle writes is therefore exactly what every later inventory read sees.
 */

const PRIVATE_PREFIX = "member";
const MEMBER_DIGEST_LENGTH = 24;

/**
 * The verified member id as a connection name can carry it. Always hashing the
 * id keeps mixed-case Clerk ids intact across Executor's name canonicalization
 * and prevents another member from learning the raw Clerk id from inventory.
 */
export function connectionMemberId(member: string): string {
  return createHash("sha256").update(member).digest("hex").slice(0, MEMBER_DIGEST_LENGTH);
}

/** The name a member's own connection to a service is written under. */
export function privateConnectionName(member: string): string {
  return PRIVATE_PREFIX + connectionMemberId(member);
}

/**
 * The member a connection name says it belongs to, or null for a shared one.
 * A further account adds an alphanumeric `a<n>` suffix. Punctuation is avoided
 * because Executor canonicalizes connection names when it saves them.
 */
export function privateConnectionMember(name: string): string | null {
  if (!name.startsWith(PRIVATE_PREFIX)) return null;
  const member = name.slice(PRIVATE_PREFIX.length, PRIVATE_PREFIX.length + MEMBER_DIGEST_LENGTH);
  if (!/^[a-f0-9]{24}$/u.test(member)) return null;
  const suffix = name.slice(PRIVATE_PREFIX.length + MEMBER_DIGEST_LENGTH);
  return suffix.length === 0 || /^a\d+$/u.test(suffix) ? member : null;
}

/**
 * The one audience rule used for saved rows and Executor connection names.
 *
 * Workspace rows are shared only when they carry no personal owner. Personal
 * rows require both an owner and the same verified member at call time. A
 * service principal has no member and therefore cannot use personal rows.
 */
export function mayUseConnectionScope(
  owner: string,
  connectionMember: string | null,
  callerMember: string | null
): boolean {
  if (owner === "org") return connectionMember === null;
  if (owner !== "user" || connectionMember === null || callerMember === null) return false;
  return connectionMember === connectionMemberId(callerMember);
}

/** Whether this exact Executor connection is in the caller's audience. */
export function mayUseConnection(owner: string, name: string, member: string | null): boolean {
  return mayUseConnectionScope(owner, privateConnectionMember(name), member);
}
