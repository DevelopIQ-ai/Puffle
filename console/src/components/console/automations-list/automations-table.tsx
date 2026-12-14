"use client";

import { DataTable } from "@/components/ui/data-table";
import { Hint } from "@/components/ui/hint";
import { IconButton } from "@/components/ui/icon-button";
import { AGENT_PAGES, type AutomationTab } from "../automation-form/detail-tabs";
import { OwnerAvatar } from "../owner-avatar";
import { AgentAvatar } from "../agent-avatar";
import { agentAvatarState } from "@/lib/agent-avatar";
import { StatusPill, type StatusPillTone } from "@/components/ui/status-pill";
import { scheduleTriggerLabel, webhookTriggerLabel } from "@/lib/automation-editor";
import type { Agent } from "@/lib/console-api";
import { TruncatedText } from "./truncated-text";

/** What starts an automation, in a few words for the list. */
export function triggerLabel(automation: Agent): string {
  if (automation.trigger.type === "manual") return "On demand";
  if (automation.trigger.type === "schedule") return scheduleTriggerLabel(automation.trigger);
  if (automation.trigger.type === "webhook") return webhookTriggerLabel(automation.trigger);
  // Legacy triggers left over from before the hard cut.
  return automation.trigger.type;
}

/** Where an agent stands, in the words and tone its status pill uses. */
export function agentStatus(automation: Agent): { label: string; tone: StatusPillTone } {
  if (!automation.enabled) return { label: "Paused", tone: "neutral" };
  if (automation.health?.status === "needs_attention") return { label: "Needs attention", tone: "warning" };
  if ((automation.health?.consecutiveFailures ?? 0) > 0) return { label: "Last run failed", tone: "warning" };
  return { label: "Enabled", tone: "positive" };
}

/** An agent's status pill, the same in the list and on the agent's own page. */
export function AgentStatusPill({ automation, className }: { automation: Agent; className?: string }) {
  const { label, tone } = agentStatus(automation);
  return <StatusPill className={className} tone={tone}>{label}</StatusPill>;
}

/** Every automation in the workspace, one row each. */
export function AutomationsTable({
  automations,
  creatorName,
  creatorImage,
  onOpen,
  onOpenSection,
  loading = false,
}: {
  automations: readonly Agent[];
  creatorName: (id: string) => string;
  /** That person's picture, when their account has one. */
  creatorImage?: (id: string) => string | null;
  onOpen: (agentId: string) => void;
  /** Opens one of an agent's own pages from its row's menu. */
  onOpenSection?: (agentId: string, tab: AutomationTab) => void;
  /** Draws the list's own shape while the automations are on their way. */
  loading?: boolean;
}) {
  return (
    <DataTable
      bleed
      loading={loading}
      columns={[
        {
          key: "title",
          header: "Title",
          // No width of its own: the title takes what the other columns leave,
          // about a third on a wide screen, so Title, Trigger and Creator sit
          // evenly apart. It gives way when Status needs its minimum on a
          // narrow one, and a long name is cut short rather than wrapped.
          render: (item) => (
            <button
              className="flex w-full min-w-0 items-center overflow-hidden text-left transition-colors group-hover:text-[#3F3F3F] dark:group-hover:text-foreground"
              // The row opens the agent too; the button keeps it reachable by
              // keyboard without opening it twice.
              onClick={(event) => {
                event.stopPropagation();
                onOpen(item.agentId);
              }}
              type="button"
            >
              <AgentAvatar path={item.avatarPath} state={agentAvatarState(item)} className="mr-2" />
              <span className="flex min-w-0 flex-1 flex-col">
                <TruncatedText text={item.name} />
                {item.description && <TruncatedText className="text-caption text-puffle-muted" text={item.description} />}
              </span>
            </button>
          ),
        },
        // Trigger and Creator take equal shares, so the three text columns
        // start at even steps across the row.
        { key: "trigger", header: "Trigger", width: "w-[27%]", render: (item) => <TruncatedText text={triggerLabel(item)} /> },
        {
          key: "creator",
          header: "Creator",
          width: "w-[27%]",
          // The person, in their own colour, and their name beside them.
          render: (item) => {
            const name = item.creatorId ? creatorName(item.creatorId) : "Workspace member";
            return (
              <span className="flex min-w-0 items-center gap-2">
                <OwnerAvatar
                  ariaLabel={name}
                  className="size-5 shrink-0 text-[8px] font-medium"
                  imageUrl={item.creatorId ? creatorImage?.(item.creatorId) ?? null : null}
                  name={name}
                  title={name}
                />
                <TruncatedText className="flex-1" text={name} />
              </span>
            );
          },
        },
        {
          key: "status",
          header: "Status",
          // A narrow column, so the state sits near the row's end and still
          // starts under its heading like every other column.
          width: "w-[140px]",
          // A label only: the agent's own settings turn it on or off.
          render: (item) => <AgentStatusPill automation={item} />,
        },
        {
          key: "actions",
          header: <span className="sr-only">Settings</span>,
          // Always there, so the columns stand still while the rows arrive.
          // Wide enough for the button inside the cell's padding, so nothing
          // spills past the table and scrolls it sideways.
          width: "w-[60px]",
          align: "right",
          skeleton: false,
          // Straight to the agent's Settings, whose tabs hold its Activity and
          // Usage too. Its icon is Settings' own two sliders, so it reads as a
          // page, not a menu.
          render: (item) => onOpenSection && <AgentSettingsButton agent={item} onOpen={() => onOpenSection(item.agentId, "settings")} />,
        },
      ]}
      rowKey={(item) => item.agentId}
      // Anywhere in an agent's row opens its conversation.
      onRowClick={(item) => onOpen(item.agentId)}
      // An automation that is on is the one worth reading: it says so in the
      // weight of its own row, not only in the pill at the end of it.
      rowClassName={(item) =>
        item.enabled
          ? "[&>td]:font-normal [&>td]:text-[#3F3F3F] dark:[&>td]:text-foreground"
          : undefined
      }
      rows={automations}
    />
  );
}

/**
 * The button at the end of an agent's row. No fill of its own: the icon
 * brightens, and an invisible margin either side, inside the cell's padding,
 * takes a near miss as a click too. A click never reaches the row, which would
 * open the agent's conversation instead.
 */
function AgentSettingsButton({ agent, onOpen }: { agent: Agent; onOpen: () => void }) {
  const { label, icon: Icon } = AGENT_PAGES.settings;
  return (
    <Hint label={label}>
      <IconButton
        aria-label={`${label} for ${agent.name}`}
        className="relative ml-auto size-8 before:absolute before:inset-y-0 before:-inset-x-3 before:content-[''] hover:bg-transparent [&_svg]:size-4"
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
      >
        <Icon />
      </IconButton>
    </Hint>
  );
}
