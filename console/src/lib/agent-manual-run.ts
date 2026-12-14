import { ApiError, runAgentNow, type AgentRun } from "@/lib/console-api";

/**
 * Queues one manual run of an agent. The request id is kept in the browser
 * until the run is accepted, so retrying a run that may have reached the
 * server reuses it rather than starting a second one.
 */
export async function queueManualAgentRun(agentId: string): Promise<AgentRun> {
  const storageKey = `puffle:agent-manual-run:${agentId}`;
  let requestId: string;
  try {
    requestId = window.localStorage.getItem(storageKey) ?? crypto.randomUUID();
    window.localStorage.setItem(storageKey, requestId);
  } catch {
    throw new Error("Could not save the run request in this browser. Enable browser storage and try again.");
  }
  let run: AgentRun;
  try {
    run = await runAgentNow(agentId, requestId);
  } catch (cause) {
    throw new Error(cause instanceof ApiError && typeof cause.details?.message === "string"
      ? cause.details.message : "Could not queue the run. Try again.");
  }
  try {
    if (window.localStorage.getItem(storageKey) === requestId) window.localStorage.removeItem(storageKey);
  } catch { /* Keeping the accepted request ID makes a later retry safe. */ }
  return run;
}
