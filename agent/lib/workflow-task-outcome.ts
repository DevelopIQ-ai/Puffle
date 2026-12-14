import { getAutomationDefinitionRun, sessionOwner, validWorkflowRequestTask, withActiveTenant, withTenant,
  type AutomationDefinitionRun, type WorkflowRequestTask } from "@puffle/memory";

/** The platform supplies request/deployment identity for this application log. */
export function observeWorkflowTask(run: Pick<AutomationDefinitionRun, "orgId" | "runId" | "sessionId">): void {
  if (run.sessionId === null) return;
  const task = { orgId: run.orgId, sessionId: run.sessionId, runId: run.runId };
  try {
    if (validWorkflowRequestTask(task)) console.info(JSON.stringify({ event: "automation_workflow_task", ...task }));
  } catch { /* Diagnostics must never replace the task outcome. */ }
}

/** A signed log is a lookup hint, never proof of ownership or success. */
export async function completedWorkflowTask(task: WorkflowRequestTask, dependencies = {
  owner: sessionOwner,
  getRun: (orgId: string, runId: string) => withActiveTenant(orgId, tenant => withTenant(tenant, () => getAutomationDefinitionRun(orgId, runId)))
}): Promise<boolean> {
  if (!validWorkflowRequestTask(task) || await dependencies.owner(task.sessionId) !== task.orgId) return false;
  const run = await dependencies.getRun(task.orgId, task.runId);
  if (!run || run.orgId !== task.orgId || run.runId !== task.runId || run.sessionId !== task.sessionId
    || run.status !== "completed" || run.finishedAt === null || !run.finalOutput?.trim() || run.errorCode !== null) return false;
  // Require every destination from the immutable definition, not merely one
  // delivered message. A no-delivery result with saved targets stays unknown.
  if (!run.definition.destinations.every(destination => run.deliveries.some(delivery =>
    delivery.destination.destinationId === destination.destinationId))) return false;
  return run.deliveries.every(delivery => delivery.orgId === task.orgId && delivery.runId === task.runId
    && delivery.status === "delivered" && delivery.settledAt !== null && !!delivery.receipt?.trim() && delivery.errorCode === null);
}
