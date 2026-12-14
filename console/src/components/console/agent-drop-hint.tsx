"use client";

import type { DraggedAgent } from "@/lib/agent-drag";
import { cn } from "@/lib/utils";
import { AgentMarkFor } from "./agent-mark";

/** Shown over the chat while an agent is dragged across it: a drop mentions it in the message. */
export function AgentDropHint({ agent }: { agent: DraggedAgent | null }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 z-50 flex items-center justify-center transition-opacity duration-150",
        agent === null ? "opacity-0" : "opacity-100"
      )}
    >
      {agent !== null && (
        <span className="flex max-w-[min(80%,360px)] items-center gap-2 rounded-full border border-border bg-popover px-3.5 py-1.5 text-body text-popover-foreground shadow-[var(--puffle-shadow)]">
          <AgentMarkFor agentId={agent.agentId} className="size-[18px]" />
          <span className="truncate">Drop to mention {agent.name}</span>
        </span>
      )}
    </div>
  );
}
