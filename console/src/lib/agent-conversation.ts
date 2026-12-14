import { getAgentRun, listAgentRuns, type Agent } from "./console-api";

/** A save answers without the conversation fields only the list carries, so the listed ones are kept. */
export function keepListedConversation(saved: Agent, listed: Agent | null | undefined): Agent {
  return {
    ...saved,
    avatarState: saved.avatarState ?? listed?.avatarState ?? "idle",
    conversationId: saved.conversationId ?? listed?.conversationId ?? null,
    lastMessageAt: saved.lastMessageAt ?? listed?.lastMessageAt ?? null,
    lastMessagePreview: saved.lastMessagePreview ?? listed?.lastMessagePreview ?? null,
  };
}

/**
 * How many of an agent's newest runs are read for a session before deciding it
 * has no conversation yet. A queued or failed-to-start run carries no session,
 * so the newest one alone is not proof there is none.
 */
const RUNS_CHECKED = 3;

/**
 * The eve session an agent's runs are delivered into, or null when it has not
 * run yet. Every run of an agent shares one permanent conversation, so the
 * newest run that started one names it.
 */
export async function findAgentConversation(agentId: string): Promise<string | null> {
  const { runs } = await listAgentRuns(agentId);
  for (const summary of runs.slice(0, RUNS_CHECKED)) {
    const run = await getAgentRun(agentId, summary.runId);
    if (run.sessionId !== null) return run.sessionId;
  }
  return null;
}
