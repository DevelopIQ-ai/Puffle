import type { AgentAvatarShape, AgentAvatarTone } from "@puffle/memory";
import { AGENT_AVATAR_PALETTE, automationAgentAvatarPath } from "./automation-agent-avatar-art.ts";

export { automationAgentAvatarPath } from "./automation-agent-avatar-art.ts";

export const AUTOMATION_AGENT_AVATARS = (Object.keys(AGENT_AVATAR_PALETTE) as AgentAvatarTone[]).map(tone => automationAgentAvatarPath(tone));

/** The agent's static Slack icon, served from the console's own origin. */
export function automationAgentAvatarUrl(tone: AgentAvatarTone, origin: string | null, shape: AgentAvatarShape = "puffle"): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    // A versioned URL avoids Slack's cached v2 icons.
    const icon = shape === "puffle" ? `/avatars/automation/v3/${AGENT_AVATAR_PALETTE[tone].body}.png` : automationAgentAvatarPath(tone, shape);
    return new URL(icon, url.origin).href;
  } catch {
    return null;
  }
}
