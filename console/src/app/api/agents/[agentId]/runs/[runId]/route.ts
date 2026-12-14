import { NextResponse } from "next/server";
import { automationDefinitionVisibleTo, deletedAgentRunDefinition, getDirectAutomationDefinition, getDirectAutomationDefinitionRun } from "../../../../../../../../agent/lib/automation-definition-authoring";
import { withConsoleOrg } from "@/lib/server/console";
import { projectDirectAgentRun } from "@/lib/server/direct-agents";
type Context = { params: Promise<{ agentId: string; runId: string }> };
export async function GET(_request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const { agentId, runId } = await context.params;
    const run = await getDirectAutomationDefinitionRun(orgId, runId);
    const definition = await getDirectAutomationDefinition(orgId, agentId) ?? (run ? deletedAgentRunDefinition(run) : null);
    const visible = definition !== null
      && automationDefinitionVisibleTo(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId });
    return visible && run && run.automationId === agentId
      ? NextResponse.json({ ok: true, run: projectDirectAgentRun(run) })
      : NextResponse.json({ ok: false, error: "agent_run_not_found" }, { status: 404 });
  }, "/api/agents/[agentId]/runs/[runId]");
}
