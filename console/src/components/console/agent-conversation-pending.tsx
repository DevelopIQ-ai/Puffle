"use client";

import { AgentIcon, SlidersIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { AgentRunNow } from "./agent-run-now";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import type { Agent } from "@/lib/console-api";
import { ChatSkeleton } from "./chat-skeleton";
import type { AutomationTab } from "./automation-form/detail-tabs";
import { TriggerIcon } from "./automation-trigger/trigger-type-select";
import { triggerLabel } from "./automations-list/index";
import { AgentMark, agentAttentionLabel, agentMarkState } from "./agent-mark";
import { useTurnOnAgent } from "./use-turn-on-agent";

/**
 * An agent's page before its conversation is on screen: while it is being
 * found, when it could not be read, and when the agent has not run yet.
 */
export function AgentConversationPending({
  agent,
  conversation,
  onOpenSettings,
  onRetry,
  onChanged,
  onOpenChat,
  canRun = false,
}: {
  agent: Agent;
  conversation: "loading" | "none" | "failed";
  canRun?: boolean;
  onOpenSettings?: (tab: AutomationTab) => void;
  onRetry?: () => void;
  /** The agent as saved, once it has been turned on here. */
  onChanged?: (agent: Agent) => void;
  onOpenChat?: (sessionId: string) => void;
}) {
  if (conversation === "loading") {
    return (
      <div data-testid="agent-conversation-loading">
        {/* An agent listed without a conversation has not run, so it waits in its first run's shape. */}
        {agent.conversationId === null ? <AgentFirstRunSkeleton enabled={agent.enabled} /> : <ChatSkeleton />}
      </div>
    );
  }
  if (conversation === "none") {
    // A new agent: its mark, that it is ready, what starts it, and a way to run it now.
    return (
      <div className={FIRST_RUN_LAYOUT} data-testid="agent-first-run">
        <AgentMark agent={agent} className="mb-1 size-14" ringClassName="ring-[var(--bg)]" state={agentMarkState(agent)} attentionLabel={agentAttentionLabel(agent)} />
        <p className="text-item-title text-puffle">{agent.enabled ? "Ready for its first run" : "Turned off"}</p>
        {agent.enabled && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-chip-fill px-3 py-1 text-caption text-puffle-muted [&_svg]:size-3.5">
            <TriggerIcon type={agent.trigger.type} />
            {triggerLabel(agent)}
          </span>
        )}
        {canRun && agent.enabled && agent.health?.status !== "needs_attention" && (
          <div className="mt-2"><AgentRunNow key={agent.agentId} agentId={agent.agentId} onOpenChat={onOpenChat} /></div>
        )}
        {!agent.enabled && onChanged && <AgentTurnOn agent={agent} onChanged={onChanged} />}
      </div>
    );
  }
  return (
    <EmptyState
      action={
        <div className="flex flex-wrap items-center justify-center gap-2">
          {onRetry && <ActionButton variant="primary" onClick={onRetry}>Try again</ActionButton>}
          {onOpenSettings && (
            <ActionButton variant="outline" onClick={() => onOpenSettings("settings")}>
              <SlidersIcon /> Open settings
            </ActionButton>
          )}
        </div>
      }
      description="Check your connection and try again. Its settings, activity and usage still open from here."
      icon={<AgentIcon />}
      title="This agent's conversation could not be opened"
    />
  );
}

const FIRST_RUN_LAYOUT = "flex flex-col items-center justify-center gap-3 p-16 text-center";

/** The first-run page's shape while it loads: the mark, the title, then the trigger or Turn on. */
export function AgentFirstRunSkeleton({ enabled }: { enabled: boolean }) {
  return (
    <div className={FIRST_RUN_LAYOUT}>
      <p className="sr-only" role="status">Opening agent</p>
      <Skeleton className="mb-1 size-14 rounded-full" />
      <SkeletonLine className="h-3 w-40" delay={90} line={20} />
      {enabled
        ? <Skeleton className="h-6 w-60 rounded-full" delay={180} />
        : <Skeleton className="mt-2 h-8 w-20 rounded-[8px]" delay={180} />}
    </div>
  );
}

/** Turning a disabled agent on from its page before it has run. */
function AgentTurnOn({ agent, onChanged }: { agent: Agent; onChanged: (agent: Agent) => void }) {
  const { turnOn, turningOn, error } = useTurnOnAgent(agent, onChanged);
  return (
    <div className="mt-2 flex flex-col items-center gap-2">
      <ActionButton disabled={turningOn} onClick={() => void turnOn()} variant="primary">
        {turningOn ? "Turning on..." : "Turn on"}
      </ActionButton>
      {error && <p className="text-caption text-puffle-attention" role="alert">{error}</p>}
    </div>
  );
}
