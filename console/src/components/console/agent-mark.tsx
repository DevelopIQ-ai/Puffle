"use client";

import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { PUFFLE_BODY, PUFFLE_LEFT_EYE, PUFFLE_RIGHT_EYE } from "@/components/puffle-shape";
import type { Agent } from "@/lib/console-api";
import { cn } from "@/lib/utils";
import { agentAvatarColor, agentAvatarState } from "@/lib/agent-avatar";
import { AgentAvatar } from "./agent-avatar";

/** The same immutable identity colours used by avatars, including static deliveries. */
export function agentColors(agents: readonly Agent[]): ReadonlyMap<string, string> {
  return new Map(agents.map(agent => [agent.agentId, agentAvatarColor(agent.avatarPath)]));
}

const AgentsContext = createContext<ReadonlyMap<string, Agent>>(new Map());
const ActiveAgentContext = createContext<string | null>(null);

/** Marks and mentions share the server's avatar identity and current run state. */
export function AgentAvatarsProvider({ agents, activeAgentId = null, children }: { agents: readonly Agent[]; activeAgentId?: string | null; children: ReactNode }) {
  const value = useMemo(() => new Map(agents.map(agent => [agent.agentId, agent])), [agents]);
  return <AgentsContext.Provider value={value}>
    <ActiveAgentContext.Provider value={activeAgentId}>{children}</ActiveAgentContext.Provider>
  </AgentsContext.Provider>;
}

function colorIn(agents: ReadonlyMap<string, Agent>, agentId: string, fallback?: Agent): string {
  return agentAvatarColor((agents.get(agentId) ?? fallback)?.avatarPath);
}

/** The agent as the console's list knows it, if it has loaded yet. */
export function useKnownAgent(agentId: string): Agent | undefined {
  return useContext(AgentsContext).get(agentId);
}

/** Looks up any agent's colour, for code that colours agents outside of render. */
export function useAgentColorOf(): (agentId: string, fallback?: Agent) => string {
  const agents = useContext(AgentsContext);
  return useCallback((agentId: string, fallback?: Agent) => colorIn(agents, agentId, fallback), [agents]);
}

/** An agent's mark in its own colour, for places that only know which agent it is. */
export function AgentMarkFor({ agentId, agent: fallback, className }: { agentId: string; agent?: Agent; className?: string }) {
  const agent = useContext(AgentsContext).get(agentId) ?? fallback;
  return <AgentMark agent={agent} className={className} state={agent ? agentMarkState(agent) : "active"} />;
}

export type AgentMarkState = "active" | "attention" | "disabled" | "draft";

/** Paused marks are muted; blockers and failed runs also keep a visible badge. */
export function agentMarkState(agent: Agent): AgentMarkState {
  if (!agent.enabled) return "disabled";
  if (agent.health?.status === "needs_attention") return "attention";
  if ((agent.health?.consecutiveFailures ?? 0) > 0) return "attention";
  return "active";
}

/** What an agent's attention badge means, in words: a blocker, or only a failed last run. */
export function agentAttentionLabel(agent: Agent): string {
  return agent.health?.status === "needs_attention" ? "Needs attention" : "Last run failed";
}

/** The new-agent placeholder stays dotted; saved agents use their Puffle. */
export function AgentMark({
  agent,
  state = "active",
  className,
  ringClassName = "ring-puffle-column",
  attentionLabel = "Needs attention",
  glancing = false,
}: {
  agent?: Agent;
  state?: AgentMarkState;
  /** What the attention badge announces, from agentAttentionLabel. */
  attentionLabel?: string;
  className?: string;
  ringClassName?: string;
  /** Lets the eyes roam while true, as when the pointer is over the agent's row. */
  glancing?: boolean;
}) {
  const draft = state === "draft";
  const activeAgentId = useContext(ActiveAgentContext);
  const avatarState = agentAvatarState(agent);
  return (
    <span className={cn("agent-mark relative inline-flex shrink-0", draft && "text-puffle-muted", state === "disabled" && "opacity-60", className)}>
      {draft ? <svg aria-hidden className="size-full overflow-visible" viewBox="-16 -16 532 532">
        <path
          d={PUFFLE_BODY}
          fill="none"
          stroke="currentColor"
          pathLength={100}
          strokeDasharray="0 2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={26}
        />
        <g>
          <g fill="currentColor">
            <path d={PUFFLE_LEFT_EYE.open} />
            <path d={PUFFLE_RIGHT_EYE.open} />
          </g>
        </g>
      </svg> : <AgentAvatar path={agent?.avatarPath} state={agent?.enabled && agent.agentId === activeAgentId && avatarState !== "permission" ? "running" : avatarState} engaged={glancing} className="size-full" />}
      {state === "attention" && (
        <span
          aria-label={attentionLabel}
          className={cn(
            "absolute -right-1 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full bg-[#e5484d] text-[9px] leading-none font-medium text-white ring-2",
            ringClassName,
          )}
          role="img"
        >
          !
        </span>
      )}
    </span>
  );
}
