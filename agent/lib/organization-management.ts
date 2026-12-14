import { authProvider } from "./auth-provider.ts";
import { organizationAdmin, type OrganizationAdmin } from "./account-directory.ts";

/** A verified member. Self-host changes also need the live console session that started the turn. */
type Identity = { clerkUserId: string; clerkOrganizationId: string; selfhostSessionId?: string };
export interface UsageMemberIdentity { userId: string; name: string; }
type Client = OrganizationAdmin;

/** Mirrors a provider rejection so callers report it instead of claiming the change. */
class OrganizationChangeRejected extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const selfhostRole = (role: "org:admin" | "org:member") => role === "org:admin" ? "admin" : "member";

/** Self-host writes are authorized against an unexpired session of a current admin, like the console's own routes. */
function selfhostSession(identity: Identity): string {
  if (!identity.selfhostSessionId) throw new OrganizationChangeRejected("selfhost_session_required", 403);
  return identity.selfhostSessionId;
}

function client(): Client {
  return organizationAdmin();
}

export async function inviteOrganizationMember(identity: Identity, email: string, role: "org:admin" | "org:member", clerk?: Client) {
  if (authProvider() === "selfhost") {
    const { selfhostInviteMember, selfhostPendingInvitations } = await import("@puffle/memory");
    const created = await selfhostInviteMember(identity.clerkOrganizationId, identity.clerkUserId, selfhostSession(identity),
      email, selfhostRole(role));
    if (!created) throw new OrganizationChangeRejected("member_or_invitation_exists", 409);
    const normalized = email.trim().toLowerCase();
    const invitation = (await selfhostPendingInvitations(identity.clerkOrganizationId)).find(item => item.email.toLowerCase() === normalized);
    return { invitationId: invitation?.id ?? null, status: "invited", email, role };
  }
  clerk ??= client();
  const invitation = await clerk.organizations.createOrganizationInvitation({ organizationId: identity.clerkOrganizationId,
    emailAddress: email, role, inviterUserId: identity.clerkUserId });
  return { invitationId: invitation.id, status: "invited", email, role };
}

export async function revokeOrganizationInvitation(identity: Identity, invitationId: string, clerk?: Client): Promise<void> {
  if (authProvider() === "selfhost") {
    const { selfhostRevokeInvitation } = await import("@puffle/memory");
    if (!await selfhostRevokeInvitation(identity.clerkOrganizationId, identity.clerkUserId, selfhostSession(identity), invitationId)) {
      throw new OrganizationChangeRejected("invitation_not_found", 404);
    }
    return;
  }
  clerk ??= client();
  await clerk.organizations.revokeOrganizationInvitation({ organizationId: identity.clerkOrganizationId,
    invitationId, requestingUserId: identity.clerkUserId });
}

export async function removeOrganizationMember(identity: Identity, userId: string, clerk?: Client): Promise<void> {
  if (userId === identity.clerkUserId) throw new Error("cannot_remove_self");
  if (authProvider() === "selfhost") {
    const { selfhostRemoveMember } = await import("@puffle/memory");
    if (!await selfhostRemoveMember(identity.clerkOrganizationId, identity.clerkUserId, selfhostSession(identity), userId)) {
      throw new OrganizationChangeRejected("member_not_found_or_owner", 403);
    }
    return;
  }
  clerk ??= client();
  await clerk.organizations.deleteOrganizationMembership({ organizationId: identity.clerkOrganizationId, userId });
}

export async function organizationDirectoryPage(identity: Identity, section: "members" | "invitations", offset = 0, clerk?: Client) {
  const limit = 100;
  if (authProvider() === "selfhost") {
    const { selfhostOrganizationMembers, selfhostPendingInvitations } = await import("@puffle/memory");
    if (section === "invitations") {
      const page = (await selfhostPendingInvitations(identity.clerkOrganizationId)).slice(offset, offset + limit);
      return { section, invitations: page.map(({ id, email, role, createdAt }) => ({ id, email,
        role: role === "admin" ? "org:admin" : "org:member", createdAt: createdAt.getTime() })),
        nextCursor: page.length === limit ? offset + limit : null };
    }
    const page = (await selfhostOrganizationMembers(identity.clerkOrganizationId)).slice(offset, offset + limit);
    return { section, members: page.map(({ userId, name, email, role }) => ({ userId, name: name || email || "Unnamed member",
      identifier: email, role: role === "member" ? "org:member" : "org:admin", you: userId === identity.clerkUserId })),
      nextCursor: page.length === limit ? offset + limit : null };
  }
  clerk ??= client();
  if (section === "invitations") {
    const page = await clerk.organizations.getOrganizationInvitationList({ organizationId: identity.clerkOrganizationId, status: ["pending"], offset, limit });
    return { section, invitations: page.data.map(({ id, emailAddress, role, createdAt }) => ({ id, email: emailAddress, role, createdAt })),
      nextCursor: page.data.length === limit ? offset + limit : null };
  }
  const page = await clerk.organizations.getOrganizationMembershipList({ organizationId: identity.clerkOrganizationId, offset, limit });
  return { section, members: page.data.map(({ publicUserData, role }) => ({ userId: publicUserData?.userId ?? null,
    name: [publicUserData?.firstName, publicUserData?.lastName].filter(Boolean).join(" ") || publicUserData?.identifier || "Unnamed member",
    identifier: publicUserData?.identifier ?? null, role, you: publicUserData?.userId === identity.clerkUserId })),
    nextCursor: page.data.length === limit ? offset + limit : null };
}
