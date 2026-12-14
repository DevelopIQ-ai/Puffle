import { query } from "@puffle/memory";
import { authorizeAutomationOwner, automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { requireOrgCaller, withOrgScope, type OrgCaller, type OrgScopedContext } from "./org.ts";
import { revalidateSelfhostCaller } from "./selfhost-member-scope.ts";

/** Resolve the account and Plugin permission subject. The original session
 * principal still owns the run ledger, approvals and execution history. */
export async function executorAccessCaller(ctx: OrgScopedContext): Promise<OrgCaller> {
  const caller = await revalidateSelfhostCaller(ctx, requireOrgCaller(ctx));
  const principal = ctx.session.auth.current;
  if (!isAutomationPrincipal(principal)) return caller;
  const owner = await authorizeAutomationOwner(caller.orgId, principal);
  return withOrgScope(ctx, async () => {
    const current = await query<{ lease_token: string | null }>(`SELECT r.lease_token FROM automation_definitions d
      JOIN automation_definition_runs r ON r.org_id=d.org_id AND r.agent_id=d.agent_id
      WHERE d.org_id=$1 AND d.agent_id=$2 AND r.run_id=$3 AND d.enabled
        AND d.owner_principal_id=$4 AND d.owner_clerk_organization_id=$5
        AND r.status='running' AND r.session_id=$6`,
    [caller.orgId, principal!.attributes!.automationId, principal!.attributes!.runId,
      owner.clerkUserId, owner.clerkOrganizationId, ctx.session.id]);
    if (current.length !== 1 || !current[0].lease_token
      || automationLeaseProof(current[0].lease_token) !== principal!.attributes!.automationLeaseProof) {
      throw new Error("agent plugin owner authorization is unavailable or expired");
    }
    return { orgId: caller.orgId, principalType: "user", principalId: `clerk:${owner.clerkUserId}`,
      clerkUserId: owner.clerkUserId, clerkOrganizationId: owner.clerkOrganizationId };
  });
}
