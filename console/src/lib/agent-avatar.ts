import type { Agent } from "./console-api";

export { AGENT_AVATAR_PALETTE, agentAvatarColor, agentAvatarTone } from "../../../agent/lib/automation-agent-avatar-art.ts";

export type AgentAvatarState = "idle" | "running" | "succeeded" | "failed" | "permission";
export type AgentExpression = "happy" | "calm" | "focused" | "sleepy" | "worried" | "curious";

export function agentAvatarState(agent?: Pick<Agent, "enabled" | "health" | "avatarState">): AgentAvatarState {
  if (!agent || !agent.enabled) return "idle";
  if (agent.avatarState === "permission" || agent.avatarState === "running") return agent.avatarState;
  if (agent.health?.status === "needs_attention") return "failed";
  return agent.avatarState ?? "idle";
}

export function agentExpression(state: AgentAvatarState): AgentExpression {
  switch (state) {
    case "running": return "focused";
    case "succeeded": return "sleepy";
    case "failed": return "worried";
    case "permission": return "curious";
    default: return "calm";
  }
}
