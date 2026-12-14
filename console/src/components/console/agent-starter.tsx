"use client";

import { BlocksIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { directoryPluginName } from "./automation-directory";
import { ConnectorBrand } from "./connector-brand";
import { composerColumn } from "./chat-column";
import { cn } from "@/lib/utils";

/**
 * Things most workspaces want an agent for on day one, said the way a person
 * would ask, each led by the service it mostly works in.
 */
const STARTERS: readonly { request: string; plugin: string }[] = [
  { request: "Brief me every weekday morning on today's meetings, who is attending, and what I should prepare for each.", plugin: "google-calendar-composio" },
  { request: "Round up my meeting notes every evening.", plugin: "notion" },
  { request: "Summarize new support emails daily and flag anything urgent.", plugin: "gmail-composio" },
  { request: "Every Friday, write a weekly business review with revenue and new signups.", plugin: "stripe" },
];

/**
 * Starting points under the new agent composer, the composer's width so the
 * list lines up under it. Picking one sends it, as a chat opener does.
 */
export function AgentSuggestions({ onPick, onOpenDirectory }: { onPick: (request: string) => void; onOpenDirectory?: () => void }) {
  return (
    <div className={cn(composerColumn, "flex shrink-0 flex-col items-center gap-3 pb-4")}>
      <ul aria-label="Suggestions" className="flex w-full flex-col gap-0.5" data-testid="agent-suggestions">
        {STARTERS.map((starter) => (
          <li key={starter.request}>
            <button
              className="flex w-full cursor-pointer items-center gap-3 rounded-[var(--puffle-radius-lg)] px-3 py-2.5 text-left text-body text-puffle-muted transition-colors hover:bg-[var(--hover)] hover:text-puffle"
              onClick={() => onPick(starter.request)}
              type="button"
            >
              <span aria-hidden className="flex size-[18px] shrink-0 [&>span]:size-full">
                <ConnectorBrand integration={starter.plugin} name={directoryPluginName(starter.plugin)} />
              </span>
              <span className="min-w-0 truncate">{starter.request}</span>
            </button>
          </li>
        ))}
      </ul>
      {onOpenDirectory && (
        <ActionButton onClick={onOpenDirectory} variant="outline">
          <BlocksIcon /> Agents directory
        </ActionButton>
      )}
    </div>
  );
}
