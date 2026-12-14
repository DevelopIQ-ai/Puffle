/** Organization directory shapes and parsing shared by the hosted and self-host editions. */

/** Roles the console offers. Clerk's own role strings, not a parallel system. */
export type OrgMemberRole = "org:admin" | "org:member";

const ROLES: readonly OrgMemberRole[] = ["org:admin", "org:member"];

export interface OrgMember {
  userId: string;
  name: string;
  email: string | null;
  role: OrgMemberRole;
  roleLabel: string;
  imageUrl: string | null;
  joinedAt: string;
  /** The caller, so the pane can mark the row rather than compare ids itself. */
  you: boolean;
}

export interface OrgInvitation {
  id: string;
  email: string;
  role: OrgMemberRole;
  roleLabel: string;
  invitedAt: string;
}

export interface OrgDirectory {
  /** The org's name in clerk. */
  name: string;
  /** The org's uploaded logo, or null while it has none (Clerk's placeholder is not one). */
  imageUrl: string | null;
  canManage: boolean;
  members: OrgMember[];
  invitations: OrgInvitation[];
}

/** A clerk membership, as much of it as this module reads. */
export interface MembershipLike {
  role: string;
  createdAt: number;
  publicUserData?: {
    userId?: string;
    identifier?: string;
    firstName?: string | null;
    lastName?: string | null;
    hasImage?: boolean;
    imageUrl?: string | null;
  } | null;
}

/** A clerk organization invitation, as much of it as this module reads. */
export interface InvitationLike {
  id: string;
  emailAddress: string;
  role: string;
  createdAt: number;
}

export function roleLabel(role: OrgMemberRole): string {
  return role === "org:admin" ? "Admin" : "Member";
}

/**
 * A role a request asked for, or null when it is not one this console offers.
 * Clerk accepts arbitrary role keys, so an unrecognised one is refused here
 * rather than passed through and granted whatever it happens to mean.
 */
export function parseRole(value: unknown): OrgMemberRole | null {
  if (typeof value !== "string") return null;
  const role = value.startsWith("org:") ? value : `org:${value}`;
  return ROLES.includes(role as OrgMemberRole) ? (role as OrgMemberRole) : null;
}

/**
 * An email address to invite, normalised, or null when it cannot be one. This
 * is a shape check, not a promise the address exists: clerk sends the mail and
 * an address nobody reads simply expires unaccepted.
 */
export function parseEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > 320) return null;
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)) return null;
  return email;
}

/** What a member is called, from whatever clerk knows about them. */
function memberName(data: MembershipLike["publicUserData"]): string {
  const parts = [data?.firstName, data?.lastName].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0
  );
  if (parts.length > 0) return parts.join(" ");
  const identifier = data?.identifier;
  if (typeof identifier === "string" && identifier.length > 0) return identifier;
  return "Unnamed member";
}

/**
 * Projects a clerk membership for the pane. Members are the same people to
 * everyone in the org, so the only caller-specific part is which row is theirs.
 * This projection contains identity and membership only. Chat visibility is
 * decided separately by the chat routes.
 */
export function describeMember(membership: MembershipLike, callerUserId: string): OrgMember {
  const userId = membership.publicUserData?.userId ?? "";
  const role = parseRole(membership.role) ?? "org:member";
  const identifier = membership.publicUserData?.identifier ?? null;
  return {
    userId,
    name: memberName(membership.publicUserData),
    email: identifier !== null && identifier.includes("@") ? identifier : null,
    role,
    roleLabel: roleLabel(role),
    imageUrl: membership.publicUserData?.hasImage ? membership.publicUserData.imageUrl ?? null : null,
    joinedAt: new Date(membership.createdAt).toISOString(),
    you: userId === callerUserId
  };
}

export function describeInvitation(invitation: InvitationLike): OrgInvitation {
  const role = parseRole(invitation.role) ?? "org:member";
  return {
    id: invitation.id,
    email: invitation.emailAddress,
    role,
    roleLabel: roleLabel(role),
    invitedAt: new Date(invitation.createdAt).toISOString()
  };
}

/**
 * Admins first, then by name, so the people who can change the org are at the
 * top of a list that is otherwise in whatever order clerk returned.
 */
export function sortMembers(members: OrgMember[]): OrgMember[] {
  return [...members].sort((left, right) => {
    if (left.role !== right.role) return left.role === "org:admin" ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
}

/** The org name a request asked for, trimmed, or null when it cannot be one. */
export function parseOrgName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 60) return null;
  return name;
}

/**
 * The reason clerk refused, when it gave one a person can act on ("that email
 * is already invited"), and a generic code otherwise. Clerk errors carry an
 * array of messages; anything else about the failure stays server-side.
 */
export function clerkErrorMessage(cause: unknown, fallback: string): string {
  if (typeof cause !== "object" || cause === null) return fallback;
  const errors = (cause as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return fallback;
  const first = errors[0];
  if (typeof first !== "object" || first === null) return fallback;
  const message = (first as { longMessage?: unknown; message?: unknown }).longMessage
    ?? (first as { message?: unknown }).message;
  return typeof message === "string" && message.length > 0 ? message.slice(0, 200) : fallback;
}
