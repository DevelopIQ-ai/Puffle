import { canManageWorkspaceConfig, requireOrgCaller, withHumanOrgScope, type OrgScopedContext } from "./org.ts";
import { nativeManagementApprovalWording } from "./approval-wording.ts";
import { recordWorkspaceControlDecline, workspaceControlDeclined } from "./workspace-control.ts";
import { withCurrentHumanWorkspaceMember, workspaceControlInput } from "./workspace-management.ts";

type Principal = NonNullable<OrgScopedContext["session"]["auth"]["current"]>;
type Input = { action: string; owner?: "org" | "user"; integration?: string; name?: string; email?: string; role?: string; memberId?: string; invitationId?: string; amount?: string; kind?: string };
const SENSITIVE = new Set(["connection_remove", "member_invite", "member_remove", "invitation_revoke", "billing_checkout"]);

async function authorized(ctx: OrgScopedContext, input: Input): Promise<boolean> {
  return (await withCurrentHumanWorkspaceMember(ctx, async (caller, membership) => ({
    ok: input.action === "connection_remove" && input.owner === "user"
      || canManageWorkspaceConfig({ ...caller, clerkOrganizationRole: membership.role, clerkOrganizationPermissions: membership.permissions })
  }))).ok === true;
}

function sameMember(requester: Principal, responder: Principal): boolean {
  if (requester.principalType !== "user" || responder.principalType !== "user"
    || requester.authenticator === "chat-control" || responder.authenticator === "chat-control") return false;
  const from = (principal: Principal) => requireOrgCaller({ session: { auth: { current: principal } } });
  const left = from(requester), right = from(responder);
  return !!left.clerkUserId && !!left.clerkOrganizationId && left.orgId === right.orgId
    && left.clerkUserId === right.clerkUserId && left.clerkOrganizationId === right.clerkOrganizationId;
}

export function workspaceChangeApproved(ctx: OrgScopedContext & { approval?: { responder: Principal } }): boolean {
  try {
    return !!ctx.session.auth.current && !!ctx.approval?.responder && sameMember(ctx.session.auth.current, ctx.approval.responder);
  } catch { return false; }
}

export const workspaceManagementApproval = {
  prompt: ({ input }: { input: Input }): string => nativeManagementApprovalWording("workspace", input) ?? "Approve this workspace change?",
  request: async (ctx: OrgScopedContext & { toolInput?: Readonly<Input> }): Promise<"not-applicable" | "user-approval" | { type: "denied"; reason: string }> => {
    const input = ctx.toolInput;
    if (!input || !SENSITIVE.has(input.action)) return "not-applicable";
    try {
      if (await authorized(ctx, input)) {
        return await withHumanOrgScope(ctx, async caller => await workspaceControlDeclined(ctx, caller, input.action, workspaceControlInput(input))
          ? { type: "denied" as const, reason: "The person declined this change. Do not ask again without a new explicit human request." }
          : "user-approval" as const);
      }
    } catch { /* Refuse when current authority cannot be checked. */ }
    return { type: "denied", reason: "This action requires the requesting workspace member's current permission and approval." };
  },
  response: async (ctx: {
    request: { callId?: string; principal: Principal | null; toolInput?: Readonly<Input> };
    response: { principal: Principal; decision?: "approve" | "deny" };
    session: { id: string; parent?: { rootSessionId: string }; turn: { id: string } };
  }): Promise<{ status: "allowed" } | { status: "rejected"; reason: string }> => {
    try {
      const input = ctx.request.toolInput;
      if (ctx.request.principal && input && SENSITIVE.has(input.action) && sameMember(ctx.request.principal, ctx.response.principal)
        && await authorized({ session: { ...ctx.session, auth: { current: ctx.response.principal } } }, input)) {
        if (ctx.response.decision === "deny") {
          const session = { ...ctx.session, auth: { current: ctx.response.principal } };
          const saved = await withHumanOrgScope({ session }, caller => recordWorkspaceControlDecline(
            { session, callId: ctx.request.callId }, caller, input.action, workspaceControlInput(input)));
          if (!saved) return { status: "rejected", reason: "The decline could not be recorded. Please try again." };
        }
        return { status: "allowed" };
      }
    } catch { /* Keep an unverified answer from authorizing a write. */ }
    return { status: "rejected", reason: "Only the requesting member with current workspace permission can approve this action." };
  }
};
