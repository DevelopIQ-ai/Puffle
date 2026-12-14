import type { SelfhostMember, SelfhostOrganization } from "@puffle/memory";
import { authProvider, selfhostClerkPermissions, selfhostClerkRole } from "./auth-provider.ts";
import { resolveCurrentChannelMember } from "./channel-member.ts";
import { orgIdForClerk } from "./org-id.ts";
import type { OrgCaller, OrgScopedContext } from "./org.ts";

interface Dependencies {
  member?: (organizationId: string, userId: string) => Promise<SelfhostMember | null>;
  sessionMember?: (organizationId: string, userId: string, sessionId: string) => Promise<SelfhostMember | null>;
  organization?: () => Promise<SelfhostOrganization | null>;
  channelMember?: typeof resolveCurrentChannelMember;
}

/** Recheck persisted humans at each protected read/write, not just at token mint or turn admission. */
export async function revalidateSelfhostCaller(ctx: OrgScopedContext, caller: OrgCaller, dependencies: Dependencies = {}): Promise<OrgCaller> {
  if (authProvider() !== "selfhost" || caller.principalType === "service") return caller;
  const auth = ctx.session.auth.current;
  let userId = caller.clerkUserId;
  let organizationId = caller.clerkOrganizationId;
  // Chat requests and connection resumes are dispatched by the runtime for an already
  // admitted member, so they carry that member's own identity rather than a channel
  // identity to map. The saved member is still rechecked below.
  const runtimeMember = auth?.authenticator === "chat-control" || auth?.authenticator === "connection-resume";
  if (runtimeMember && (auth.principalType !== "user" || !userId || auth.principalId !== `clerk:${userId}`)) {
    throw new Error("Current workspace membership is required.");
  }
  if (auth?.authenticator !== undefined && auth.authenticator !== "clerk" && !runtimeMember) {
    const member = await (dependencies.channelMember ?? resolveCurrentChannelMember)(caller.orgId, auth);
    if (member === null) throw new Error("Current workspace membership is required.");
    userId = member.clerkUserId;
    organizationId = member.clerkOrganizationId;
  }
  if (!userId) throw new Error("Current workspace membership is required.");
  if (!organizationId && auth?.authenticator === undefined) {
    organizationId = (await (dependencies.organization ?? (await import("@puffle/memory")).selfhostInstanceOrganization)())?.id;
  }
  if (!organizationId || await orgIdForClerk(organizationId) !== caller.orgId) throw new Error("Current workspace membership is required.");
  const sessionId = auth?.attributes?.selfhostSessionId;
  if (auth?.authenticator === "clerk" && (typeof sessionId !== "string" || !sessionId)) {
    throw new Error("An active self-host authentication session is required.");
  }
  const current = typeof sessionId === "string"
    ? await (dependencies.sessionMember ?? (await import("@puffle/memory")).selfhostSessionMember)(organizationId, userId, sessionId)
    : await (dependencies.member ?? (await import("@puffle/memory")).selfhostMember)(organizationId, userId);
  if (current === null || current.userId !== userId || current.organizationId !== organizationId) {
    throw new Error("Current workspace membership is required.");
  }
  return { ...caller, clerkUserId: userId, clerkOrganizationId: organizationId,
    clerkOrganizationRole: selfhostClerkRole(current.role), clerkOrganizationPermissions: selfhostClerkPermissions(current.role) };
}
