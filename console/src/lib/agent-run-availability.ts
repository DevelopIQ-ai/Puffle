import type { Agent } from "@/lib/console-api";

/** Why the signed-in member cannot run an agent now. */
export type AgentRunBlock = "not_owner" | "paused" | "needs_attention";

export const AGENT_RUN_BLOCK_COPY: Record<Exclude<AgentRunBlock, "not_owner">, string> = {
  paused: "Turned off",
  needs_attention: "Needs attention"
};

/**
 * The server's own rule for a manual run: only the agent's creator, only while
 * it is on, and not while it needs attention. An unknown creator or member is
 * left for the server to decide.
 */
export function agentRunBlock(agent: Agent, userId: string | null | undefined): AgentRunBlock | null {
  const owner = agent.creatorId === undefined || !userId
    || agent.creatorId === userId || agent.creatorId === `clerk:${userId}`;
  if (!owner) return "not_owner";
  if (!agent.enabled) return "paused";
  if (agent.health?.status === "needs_attention") return "needs_attention";
  return null;
}
