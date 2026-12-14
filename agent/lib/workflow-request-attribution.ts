import { getAutomationDefinitionRun, validWorkflowRequestTask, withActiveTenant, withTenant,
  type WorkflowRequestOutcome } from "@puffle/memory";
import { incidentAccount } from "./incident-account.ts";
import type { AutomationIncidentDiagnostics } from "./production-incident.ts";
import type { automationFailureOwnerIdentity } from "./automation-error-reporting.ts";

const loadRun = (orgId: string, runId: string) => withActiveTenant(orgId, tenant => withTenant(tenant,
  () => getAutomationDefinitionRun(orgId, runId)));

/** Task markers select a lookup; they never authorize a tenant database read. */
export async function workflowRequestAttribution(row: WorkflowRequestOutcome, env: NodeJS.ProcessEnv = process.env,
  dependencies: { account?: typeof incidentAccount; run?: typeof loadRun; identity?: typeof automationFailureOwnerIdentity } = {}
) {
  if (row.taskConflict || !row.task || !validWorkflowRequestTask(row.task)) return undefined;
  const task = row.task;
  const account = await (dependencies.account ?? incidentAccount)(task.sessionId, task.orgId, env);
  if (!account) return undefined;
  const run = await (dependencies.run ?? loadRun)(account.orgId, task.runId);
  if (!run || run.orgId !== account.orgId || run.runId !== task.runId || run.sessionId !== account.sessionId
    || run.definition.orgId !== account.orgId) return undefined;
  // The immutable agent definition identifies the run owner even if its chat
  // was created under an automation principal rather than a person's principal.
  const ownerUserId = run.definition.owner.principalId;
  let identity;
  try {
    identity = await (dependencies.identity ?? (await import("./automation-error-reporting.ts")).automationFailureOwnerIdentity)({
      orgId: account.orgId, sessionId: account.sessionId, ...run.definition.owner
    }, env);
  } catch { /* Keep durable ownership when the profile service is unavailable. */ }
  const automation: AutomationIncidentDiagnostics = { automationId: run.automationId, runId: run.runId,
    triggerType: run.definition.trigger.type, triggerSource: run.occurrence.source, triggerEvent: run.occurrence.event };
  return { ...account, ownerUserId,
    identity: identity?.organization === account.orgId && identity.actorEmail ? identity : undefined, automation };
}
