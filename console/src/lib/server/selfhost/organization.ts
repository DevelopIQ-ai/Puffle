import { headers } from "next/headers";
import {
  selfhostOrganization, selfhostOrganizationMembers, selfhostPendingInvitations,
  selfhostInviteMember, selfhostRevokeInvitation, selfhostRemoveMember
} from "@puffle/memory";
import type { ConsoleCaller } from "../console";
import type { OrgDirectory } from "../organization";
import { OrgDirectoryError } from "../clerk-errors";
import { selfhostConsoleSession } from "./session";

const denied = () => Response.json({ ok: false, error: "insufficient_permissions" }, { status: 403 });

async function current(caller: ConsoleCaller) {
  const session = await selfhostConsoleSession(new Headers(await headers()));
  return session?.userId === caller.userId && session.orgId === caller.clerkOrgId ? session : null;
}

export async function selfhostDirectoryData(caller: ConsoleCaller, includeInvitations = true): Promise<OrgDirectory> {
  const session = await current(caller);
  if (!session) throw new OrgDirectoryError("insufficient_permissions", 403);
  const organization = await selfhostOrganization(session.orgId);
  if (!organization) throw new OrgDirectoryError("organization_not_found", 404);
  const members = await selfhostOrganizationMembers(session.orgId);
  const canManage = session.orgRole === "org:admin";
  const invitations = canManage && includeInvitations ? await selfhostPendingInvitations(session.orgId) : [];
  return {
    name: organization.name,
    imageUrl: organization.logo,
    canManage,
    members: members.map(member => ({
      userId: member.userId,
      name: member.name,
      email: member.email,
      role: member.role === "member" ? "org:member" : "org:admin",
      roleLabel: member.role === "member" ? "Member" : "Admin",
      imageUrl: null,
      joinedAt: member.createdAt.toISOString(),
      you: member.userId === session.userId
    })),
    invitations: invitations.map(invitation => ({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role === "admin" ? "org:admin" : "org:member",
      roleLabel: invitation.role === "admin" ? "Admin" : "Member",
      invitedAt: invitation.createdAt.toISOString()
    }))
  };
}

export async function selfhostDirectory(caller: ConsoleCaller): Promise<Response> {
  try {
    return Response.json({ ok: true, organization: await selfhostDirectoryData(caller) });
  } catch (cause) {
    if (cause instanceof OrgDirectoryError) return Response.json({ ok: false, error: cause.message }, { status: cause.status });
    throw cause;
  }
}

export async function selfhostInvite(caller: ConsoleCaller, email: string, role: "org:admin" | "org:member"): Promise<Response> {
  const session = await current(caller);
  if (!session || session.orgRole !== "org:admin") return denied();
  const created = await selfhostInviteMember(session.orgId, session.userId, session.sessionId,
    email, role === "org:admin" ? "admin" : "member");
  return created ? selfhostDirectory(caller)
    : Response.json({ ok: false, error: "member_or_invitation_exists" }, { status: 409 });
}

export async function selfhostRevoke(caller: ConsoleCaller, invitationId: string): Promise<Response> {
  const session = await current(caller);
  if (!session || session.orgRole !== "org:admin") return denied();
  const removed = await selfhostRevokeInvitation(session.orgId, session.userId, session.sessionId, invitationId);
  return removed ? selfhostDirectory(caller)
    : Response.json({ ok: false, error: "invitation_not_found" }, { status: 404 });
}

export async function selfhostRemove(caller: ConsoleCaller, userId: string): Promise<Response> {
  const session = await current(caller);
  if (!session || session.orgRole !== "org:admin") return denied();
  const removed = await selfhostRemoveMember(session.orgId, session.userId, session.sessionId, userId);
  return removed ? selfhostDirectory(caller)
    : Response.json({ ok: false, error: "member_not_found_or_owner" }, { status: 403 });
}
