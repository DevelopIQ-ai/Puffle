import { isAutomationPrincipal } from "./automation-run-auth.ts";
import { isChatRequestTurn } from "./chat-management.ts";
import { findCurrentClerkMembership, type ClerkMembership } from "./clerk-member.ts";
import { withHumanOrgScope, type OrgCaller, type OrgScopedContext } from "./org.ts";
import { runWorkspaceControl } from "./workspace-control.ts";
import { checkoutAmount } from "./workspace-billing.ts";

type Member = OrgCaller & Required<Pick<OrgCaller, "clerkUserId" | "clerkOrganizationId">> & { selfhostSessionId?: string };

export function workspaceControlInput<T extends { action: string; amount?: string }>(input: T): T {
  return input.action === "billing_checkout" && input.amount !== undefined
    ? { ...input, amount: checkoutAmount(input.amount) } : input;
}

export async function withCurrentHumanWorkspaceMember(
  ctx: OrgScopedContext,
  work: (caller: Member, membership: ClerkMembership) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  if (isAutomationPrincipal(ctx.session.auth.current) || ctx.session.auth.current?.authenticator === "chat-control" || ("parent" in ctx.session && ctx.session.parent)
    || ctx.session.auth.current?.principalType !== "user") return { ok: false, error: "human_management_required" };
  try {
    return await withHumanOrgScope(ctx, async caller => {
      if (!caller.clerkUserId || !caller.clerkOrganizationId) return { ok: false, error: "verified_member_required" };
      if (ctx.session.id && ctx.session.turn?.id && await isChatRequestTurn(caller.orgId, ctx.session.id, ctx.session.turn.id)) {
        return { ok: false, error: "human_management_required" };
      }
      const membership = await findCurrentClerkMembership({ clerkUserId: caller.clerkUserId, clerkOrganizationId: caller.clerkOrganizationId });
      if (!membership) return { ok: false, error: "current_membership_required" };
      const selfhostSessionId = ctx.session.auth.current?.attributes?.selfhostSessionId;
      return work({ ...caller, ...(typeof selfhostSessionId === "string" && selfhostSessionId ? { selfhostSessionId } : {}) } as Member, membership);
    });
  } catch {
    return { ok: false, status: "uncertain", error: "workspace_change_unverified",
      instruction: "The change could not be verified. Inspect the current state before changing it again; do not retry automatically." };
  }
}

export async function runHumanWorkspaceControl(
  ctx: OrgScopedContext & { callId?: string }, action: string, input: unknown,
  work: (caller: Member, membership: ClerkMembership) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  return withCurrentHumanWorkspaceMember(ctx, (caller, membership) => runWorkspaceControl(ctx, caller, action, input, () => work(caller, membership)));
}
