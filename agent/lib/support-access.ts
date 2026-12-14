import { accountDirectoryConfigured, accountOrganizationName, accountUser } from "./account-directory.ts";
import { hasInternalAccessEmail, verifiedPrimaryEmail, type ClerkUserIdentity } from "./internal-access.ts";
import { runAfterReply } from "./post-reply.ts";
import { authProvider } from "./auth-provider.ts";

/**
 * Support access: who may replay any workspace's chat when somebody shares its
 * link, without being able to act in it.
 *
 * A workspace is one person (`orgIdForClerk`), so a chat url pasted to whoever
 * is asked to look at it is unreadable to them: the runtime refuses a session
 * the caller's workspace does not own, which is the protection every customer
 * wants and also the reason a shared link is useless for support. This is the
 * narrow exception, and it is the same test internal access already uses: a
 * verified primary email on the deployment's own domain
 * (`PUFFLE_INTERNAL_ACCESS_DOMAINS`), which is who we are rather
 * than a role anybody can be given. It is not clerk org membership and not a
 * clerk permission, because a customer could put anyone in an organization.
 *
 * Unverified addresses prove nothing, so `hasInternalAccessEmail` is the whole
 * rule, and a lookup that fails answers no.
 */

/** How long one user's answer is reused. Short, so revoking an address bites. */
const CACHE_MS = 60_000;
const REFRESH_BEFORE_EXPIRY_MS = 15_000;

export interface SupportAccessDependencies {
  /** The clerk user this id names, or null when it cannot be read. */
  readonly user: (clerkUserId: string) => Promise<ClerkUserIdentity | null>;
  readonly now: () => number;
}

export interface ClerkOrganizationAttributesDependencies {
  readonly organization: (clerkOrganizationId: string) => Promise<{ name: string } | null>;
  readonly now: () => number;
}

interface CachedUserProfile {
  readonly email: string | null;
  readonly name: string | null;
  readonly supportAdmin: boolean;
  readonly expires: number;
}

interface PendingLookup<T> {
  readonly promise: Promise<T>;
  readonly expires: number;
}

const cache = new Map<string, CachedUserProfile>();
const organizationCache = new Map<string, { name: string; expires: number }>();
// A stalled lookup must not extend the completed profile's freshness window.
const userLookups = new Map<string, PendingLookup<CachedUserProfile | null>>();
const organizationLookups = new Map<string, PendingLookup<Record<string, string>>>();

async function clerkUser(clerkUserId: string): Promise<ClerkUserIdentity | null> {
  if (authProvider() === "selfhost") {
    const { selfhostUser } = await import("@puffle/memory");
    const user = await selfhostUser(clerkUserId);
    return user === null ? null : {
      id: user.id, first_name: user.name, last_name: null, username: null,
      primary_email_address_id: user.id,
      email_addresses: [{ id: user.id, email_address: user.email, verification: { status: user.emailVerified ? "verified" : "unverified" } }]
    };
  }
  if (!accountDirectoryConfigured()) return null;
  try {
    const user = await accountUser(clerkUserId);
    return {
      id: user.id,
      primary_email_address_id: user.primaryEmailAddressId,
      email_addresses: user.emailAddresses.map((email) => ({
        id: email.id,
        email_address: email.emailAddress,
        verification: { status: email.verification?.status ?? undefined }
      })),
      first_name: user.firstName,
      last_name: user.lastName,
      username: user.username
    };
  } catch {
    return null;
  }
}

const production: SupportAccessDependencies = { user: clerkUser, now: Date.now };

async function clerkOrganization(clerkOrganizationId: string): Promise<{ name: string } | null> {
  if (authProvider() === "selfhost") {
    const { selfhostOrganization } = await import("@puffle/memory");
    return selfhostOrganization(clerkOrganizationId);
  }
  if (!accountDirectoryConfigured()) return null;
  try {
    return { name: await accountOrganizationName(clerkOrganizationId) };
  } catch {
    return null;
  }
}

const productionOrganization: ClerkOrganizationAttributesDependencies = { organization: clerkOrganization, now: Date.now };

async function cachedUser(
  clerkUserId: string,
  dependencies: SupportAccessDependencies
): Promise<CachedUserProfile | null> {
  const cached = cache.get(clerkUserId);
  const now = dependencies.now();
  if (cached !== undefined && cached.expires > now) {
    const pending = userLookups.get(clerkUserId);
    if (cached.expires - now <= REFRESH_BEFORE_EXPIRY_MS && !(pending !== undefined && pending.expires > now)) {
      // Refresh while this verified profile is still valid. Never extend its
      // deadline or serve it after expiry while a lookup is slow or unavailable.
      try {
        runAfterReply(refreshUser(clerkUserId, dependencies, now));
      } catch {
        // A host retention failure must not reject a still-verified caller.
        // The refresh is already tracked; the original expiry still applies.
      }
    }
    return cached;
  }
  return refreshUser(clerkUserId, dependencies, now);
}

async function refreshUser(
  clerkUserId: string,
  dependencies: SupportAccessDependencies,
  now: number
): Promise<CachedUserProfile | null> {
  const pending = userLookups.get(clerkUserId);
  if (pending !== undefined && pending.expires > now) return pending.promise;
  const lookup: PendingLookup<CachedUserProfile | null> = {
    expires: now + CACHE_MS,
    promise: dependencies.user(clerkUserId).then((user) => {
      if (user === null) return null;
      const answer = {
        email: verifiedPrimaryEmail(user),
        name: [user.first_name?.trim(), user.last_name?.trim()].filter(Boolean).join(" ") || user.username?.trim() || null,
        supportAdmin: hasInternalAccessEmail(user),
        expires: now + CACHE_MS
      };
      if (userLookups.get(clerkUserId) === lookup) cache.set(clerkUserId, answer);
      return answer;
    })
  };
  userLookups.set(clerkUserId, lookup);
  try {
    return await lookup.promise;
  } finally {
    if (userLookups.get(clerkUserId) === lookup) userLookups.delete(clerkUserId);
  }
}

/**
 * Whether this clerk user is one of ours. The id comes from a verified session
 * token's subject, never from a header, so it cannot be claimed by a caller,
 * and the address behind it comes from clerk rather than from the request.
 */
export async function isSupportAdmin(
  clerkUserId: string | null | undefined,
  dependencies: SupportAccessDependencies = production
): Promise<boolean> {
  if (authProvider() === "selfhost") return false;
  if (typeof clerkUserId !== "string" || clerkUserId.length === 0) return false;
  return (await cachedUser(clerkUserId, dependencies))?.supportAdmin ?? false;
}

/**
 * Whether a request only reads. Support access exists to look at a conversation
 * that went wrong, so it stops at reading it: a turn sent from a support
 * account would put words in another person's chat, under their ownership, and
 * their transcript would be evidence of something they did not say.
 */
export function readOnlyRequest(request: Request): boolean {
  return request.method === "GET" || request.method === "HEAD";
}

/**
 * The principal attribute that carries support access, and the only value that
 * counts as having it. A principal's attributes are strings, so the marker is
 * one exact word rather than a truthy value: a stray `"false"` or an empty
 * string then reads as absent instead of as granted.
 */
const SUPPORT_ATTRIBUTE = "supportAdmin";
const SUPPORT_GRANTED = "granted";

/**
 * Safe Clerk-backed principal attributes. The verified primary email belongs
 * to the person; support access remains its exact, independently checked flag.
 */
export async function clerkUserAttributes(
  clerkUserId: string,
  dependencies: SupportAccessDependencies = production
): Promise<Record<string, string>> {
  const user = await cachedUser(clerkUserId, dependencies);
  if (user === null) return {};
  return {
    ...(user.email === null ? {} : { personEmail: user.email }),
    ...(user.name === null ? {} : { full_name: user.name }),
    ...(authProvider() === "clerk" && user.supportAdmin ? { [SUPPORT_ATTRIBUTE]: SUPPORT_GRANTED } : {})
  };
}

/** Use a current name for admission, retaining cold refreshes outside its critical path. */
export function clerkOrganizationAttributesForAdmission(
  clerkOrganizationId: string,
  dependencies: ClerkOrganizationAttributesDependencies = productionOrganization
): Record<string, string> {
  const cached = organizationCache.get(clerkOrganizationId);
  if (cached !== undefined && cached.expires > dependencies.now()) return { clerkOrganizationName: cached.name };
  runAfterReply(clerkOrganizationAttributes(clerkOrganizationId, dependencies));
  return {};
}

/** Adds the verified Clerk organization display name to operator telemetry. */
export async function clerkOrganizationAttributes(
  clerkOrganizationId: string,
  dependencies: ClerkOrganizationAttributesDependencies = productionOrganization
): Promise<Record<string, string>> {
  const cached = organizationCache.get(clerkOrganizationId);
  const now = dependencies.now();
  if (cached !== undefined && cached.expires > now) return { clerkOrganizationName: cached.name };
  const pending = organizationLookups.get(clerkOrganizationId);
  if (pending !== undefined && pending.expires > now) return pending.promise;
  const lookup: PendingLookup<Record<string, string>> = {
    expires: now + CACHE_MS,
    promise: dependencies.organization(clerkOrganizationId).then((organization): Record<string, string> => {
      const name = organization?.name.trim();
      if (!name) return {};
      if (organizationLookups.get(clerkOrganizationId) === lookup) organizationCache.set(clerkOrganizationId, { name, expires: now + CACHE_MS });
      return { clerkOrganizationName: name };
    })
  };
  organizationLookups.set(clerkOrganizationId, lookup);
  try {
    return await lookup.promise;
  } finally {
    if (organizationLookups.get(clerkOrganizationId) === lookup) organizationLookups.delete(clerkOrganizationId);
  }
}

/**
 * Whether this already-authenticated caller may read a session its own
 * workspace does not own. The attribute is written where the token was
 * verified, so nothing a caller sends can turn it on, and the answer is false
 * unless the request only reads.
 */
export function supportMayReadSession(
  principal: { attributes: Readonly<Record<string, string | readonly string[]>> },
  request: Request
): boolean {
  return authProvider() === "clerk" && principal.attributes[SUPPORT_ATTRIBUTE] === SUPPORT_GRANTED && readOnlyRequest(request);
}

/** Test seam: the cache is process-wide, and a suite must not inherit it. */
export function forgetSupportAccess(): void {
  cache.clear();
  organizationCache.clear();
  userLookups.clear();
  organizationLookups.clear();
}
