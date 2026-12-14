import { selfhostSessionMember } from "@puffle/memory";
import { selfhostClerkPermissions, selfhostClerkRole } from "../../../../../agent/lib/auth-provider";
import { selfhostSession } from "../../../../../agent/lib/selfhost-session";
import { migrateSelfhostAuth, selfhostAuth } from "./auth";

export interface VerifiedSelfhostConsoleSession {
  userId: string;
  orgId: string;
  sessionId: string;
  orgRole: "org:admin" | "org:member";
  orgPermissions: string[];
  has: (input: { role?: string; permission?: string }) => boolean;
}

function verified(userId: string, orgId: string, sessionId: string, role: string): VerifiedSelfhostConsoleSession {
  const orgRole = selfhostClerkRole(role);
  const orgPermissions = selfhostClerkPermissions(role);
  return {
    userId, orgId, sessionId, orgRole, orgPermissions,
    has: ({ role: requestedRole, permission }) =>
      (permission !== undefined ? orgPermissions.includes(permission) : requestedRole === orgRole)
  };
}

/** Load a live, currently seated session and membership on every protected request. */
export async function selfhostConsoleSession(headers: Headers): Promise<VerifiedSelfhostConsoleSession | null> {
  await migrateSelfhostAuth();
  const result = await selfhostAuth().api.getSession({ headers });
  const session = result?.session;
  if (!session?.activeOrganizationId || !result?.user || result.user.id !== session.userId) return null;
  const member = await selfhostSessionMember(session.activeOrganizationId, result.user.id, session.id);
  return member === null ? null : verified(member.userId, member.organizationId, session.id, member.role);
}

/** Bearer credentials are purpose-bound, authenticated and checked against the live database. */
export async function selfhostRequestSession(request: Request): Promise<VerifiedSelfhostConsoleSession | null> {
  if (!request.headers.has("authorization")) return selfhostConsoleSession(request.headers);
  const session = await selfhostSession(request);
  if (!session?.userId || !session.selfhostSessionId || !session.clerkOrganizationId || !session.clerkOrganizationRole) return null;
  return verified(session.userId, session.clerkOrganizationId, session.selfhostSessionId,
    session.clerkOrganizationRole === "org:admin" ? "admin" : "member");
}
