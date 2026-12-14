"use client";

import { ChevronLeftIcon } from "@/components/ui/icons";
import { useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { Hint } from "@/components/ui/hint";
import { PaneBreadcrumb, type BreadcrumbStep } from "@/components/ui/pane-breadcrumb";
import type { Agent, AgentAvatarChange, OrgMember } from "@/lib/console-api";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { AGENT_AVATAR_PALETTE, AGENT_AVATAR_PICKER, AGENT_AVATAR_SHAPE_PICKER, agentAvatarShape, agentAvatarTone, automationAgentAvatarBodyPath } from "../../../../agent/lib/automation-agent-avatar-art.ts";
import { pathForAutomation } from "@/lib/console-routes";
import { cn } from "@/lib/utils";
import { AgentStatusPill } from "./automations-list/index";
import type { ChatOpeningContent, ComposerContext } from "./composer-context";
import { AgentSuggestions } from "./agent-starter";
import { AUTOMATION_CHAT_PROMPT } from "@/lib/agent-authoring-prompt";
import { AGENT_PAGES, type AutomationTab } from "./automation-form/detail-tabs";
import { AgentMark, agentAttentionLabel, agentMarkState } from "./agent-mark";
import { OwnerAvatar } from "./owner-avatar";
import { agentCreator } from "./agents-column";

/** One of an agent's pages: its conversation, or one of its own pages. */
export type AgentPage = "chat" | AutomationTab;

/**
 * An agent's page names the agent: its mark, its name, who made it and, when
 * it is not simply running, why. One of its own pages also says which; they
 * open from the agent's row in the agents list.
 */
export function AgentPageHeading({
  agent,
  members = [],
  page,
  onBack,
  onOpenChat,
  onChangeAvatar,
  backOnPhoneOnly = false,
}: {
  agent: Agent;
  /** Present when the viewer may edit the agent: clicking its puffle then picks its colour and character. */
  onChangeAvatar?: (change: AgentAvatarChange) => void;
  members?: readonly OrgMember[];
  page: AgentPage;
  /** Opens the agent's conversation, so the agent's own pages lead back to it from its name. */
  onOpenChat?: () => void;
  /** Back to the agents list, where the list is not beside the page. */
  onBack?: () => void;
  /** The agents list stands beside the page except on a phone, so only a phone needs the way back. */
  backOnPhoneOnly?: boolean;
}) {
  const state = agentMarkState(agent);
  const creator = agentCreator(members, agent.creatorId);
  const mark = <AgentMark agent={agent} className="size-[22px]" ringClassName="ring-[var(--bg)]" state={state} attentionLabel={agentAttentionLabel(agent)} />;
  const identity = (
    <>
      {!onChangeAvatar && mark}
      <span className="topbar-title truncate">{agent.name}</span>
      {agent.description && <span className="hidden truncate text-chat text-puffle-muted sm:inline">{agent.description}</span>}
    </>
  );
  return (
    <span className="topbar-heading flex min-w-0 items-center gap-2.5" data-testid="agent-page-heading">
      {onBack && <BackToAgents onBack={onBack} phoneOnly={backOnPhoneOnly} />}
      {onChangeAvatar && <AgentAvatarPicker agent={agent} onChange={onChangeAvatar}>{mark}</AgentAvatarPicker>}
      {page !== "chat" && onOpenChat ? (
        <Hint label="Open chat" side="bottom">
          <a
            className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[6px] transition-opacity hover:opacity-75"
            href={pathForAutomation(agent.agentId)}
            onClick={(event) => {
              // A modified or middle click opens the agent's chat in its own tab.
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onOpenChat();
            }}
          >
            {identity}
          </a>
        </Hint>
      ) : identity}
      {creator && (
        <OwnerAvatar
          ariaLabel={`Created by ${creator.name}`}
          className="size-[18px] text-[7px] font-medium"
          imageUrl={creator.imageUrl ?? null}
          name={creator.name}
          title={`Created by ${creator.name}`}
          tone={state === "disabled" ? "muted" : "color"}
        />
      )}
      {state !== "active" && (
        <span
          className={cn(
            "flex h-[22px] shrink-0 items-center rounded-full px-2 text-caption font-medium",
            state === "attention" ? "bg-puffle-attention/15 text-puffle-attention" : "bg-chip-fill text-puffle-muted",
          )}
        >
          {state === "attention" ? agentAttentionLabel(agent) : "Disabled"}
        </span>
      )}
      {page !== "chat" && (
        <span className="shrink-0 text-chat text-puffle-muted" data-testid="agent-page-name">
          <span aria-hidden className="mr-2.5">/</span>
          {AGENT_PAGES[page].label}
        </span>
      )}
    </span>
  );
}

/** The agent's puffle as a button that opens a choice of colours for it. */
function AgentAvatarPicker({ agent, onChange, children }: { agent: Agent; onChange: (change: AgentAvatarChange) => void; children: ReactNode }) {
  const tone = agentAvatarTone(agent.avatarPath);
  const shape = agentAvatarShape(agent.avatarPath);
  const [open, setOpen] = useState(false);
  /** Arrow keys move through one row of choices and pick as they go, like any radio group. */
  const step = <T,>(options: readonly T[], pick: (option: T) => void) => (event: KeyboardEvent<HTMLDivElement>) => {
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const index = radios.indexOf(document.activeElement as HTMLButtonElement);
    const delta = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
    const next = event.key === "Home" ? 0 : event.key === "End" ? radios.length - 1 : delta && index >= 0 ? (index + delta + radios.length) % radios.length : -1;
    if (next < 0 || index < 0) return;
    event.preventDefault();
    radios[next]!.focus();
    if (next !== index) pick(options[next]!);
  };
  const choice = (selected: boolean, label: string, src: string, pick: () => void, data: { "data-tone"?: string; "data-shape"?: string }) => (
    <button
      aria-checked={selected}
      aria-label={label}
      className={cn(
        "flex size-9 cursor-pointer items-center justify-center rounded-[8px] transition-colors hover:bg-chip-fill",
        selected && "bg-chip-fill ring-1 ring-foreground/20",
      )}
      key={label}
      onClick={() => {
        setOpen(false);
        if (!selected) pick();
      }}
      role="radio"
      tabIndex={selected ? 0 : -1}
      type="button"
      {...data}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img alt="" className="size-7 object-contain" draggable={false} src={src} />
    </button>
  );
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <Hint label="Change look" side="bottom">
        <PopoverTrigger asChild>
          <button
            aria-label={`Change ${agent.name}'s colour and character`}
            className="flex shrink-0 cursor-pointer rounded-full transition-transform hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--puffle-focus,currentColor)]"
            data-testid="agent-tone-trigger"
            type="button"
          >
            {children}
          </button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="start" className="w-auto p-2" data-testid="agent-tone-picker">
        <div className="grid grid-cols-5 gap-1 sm:grid-cols-9" role="radiogroup" aria-label="Character"
          onKeyDown={step(AGENT_AVATAR_SHAPE_PICKER, (option) => onChange({ avatarShape: option }))}>
          {AGENT_AVATAR_SHAPE_PICKER.map((option) => choice(option === shape, option, automationAgentAvatarBodyPath(tone, option),
            () => onChange({ avatarShape: option }), { "data-shape": option }))}
        </div>
        <div className="mt-2 grid grid-cols-7 gap-1 border-t border-border pt-2" role="radiogroup" aria-label="Colour"
          onKeyDown={step(AGENT_AVATAR_PICKER, (option) => onChange({ avatarTone: option }))}>
          {AGENT_AVATAR_PICKER.map((option) => choice(option === tone, AGENT_AVATAR_PALETTE[option].body, automationAgentAvatarBodyPath(option, shape),
            () => onChange({ avatarTone: option }), { "data-tone": option }))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The trail every page inside Agents opens on, and where the agent stands
 * when the page is one agent's.
 */
export function AgentsTrail({ steps, agent }: { steps: BreadcrumbStep[]; agent?: Agent }) {
  return (
    <>
      <PaneBreadcrumb steps={steps} />
      {agent && <AgentStatusPill automation={agent} className="shrink-0" />}
    </>
  );
}

/**
 * Where an Agents page names itself: the top bar, like a chat. A page the
 * Agents pane draws leaves it empty and renders its own trail into it through
 * `slotRef`, so the trail keeps the pane's own navigation.
 */
/** Back to the agents list; on wider screens the list is beside the page, so it can be phone only. */
export function BackToAgents({ onBack, phoneOnly = false }: { onBack: () => void; phoneOnly?: boolean }) {
  return (
    <button
      aria-label="Back to agents"
      className={cn(
        "-ml-1 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-puffle-muted hover:bg-[var(--hover)] hover:text-puffle",
        phoneOnly && "md:hidden",
      )}
      onClick={onBack}
      type="button"
    >
      <ChevronLeftIcon className="size-4" />
    </button>
  );
}

export function AgentsTopbarHeading({ children, slotRef, testId }: {
  children?: ReactNode;
  slotRef?: Ref<HTMLSpanElement>;
  testId?: string;
}) {
  return (
    <span className="topbar-heading flex min-w-0 items-center gap-3" data-testid={testId} ref={slotRef}>
      {children}
    </span>
  );
}

/** The composer on an agent's page talks to the agent: it asks what to ask it, and fixes its model there. */
export function agentComposerContext(agent: Agent, onChangeModel?: () => void): ComposerContext {
  return {
    ...(onChangeModel === undefined ? {} : { modelAction: { label: "Change agent model", onClick: onChangeModel } }),
    placeholder: `Ask ${agent.name} anything`,
  };
}

/** A new agent's chat, beside the agents list it will join; a phone, which shows one at a time, gets a way back. */
export function NewAgentTopbarHeading({ onBack }: { onBack: () => void }) {
  return (
    <AgentsTopbarHeading testId="new-agent-heading">
      <BackToAgents onBack={onBack} phoneOnly /><span className="topbar-title">New agent</span>
    </AgentsTopbarHeading>
  );
}

/**
 * A first message that is not the authoring prompt, such as a picked
 * suggestion, goes out after it, as the end of "My agent should:".
 */
function asAgentRequest(text: string): string {
  return /^\s*help me create an agent\b/i.test(text) ? text : `${AUTOMATION_CHAT_PROMPT}${text}`;
}

/**
 * The composer on the new agent page talks to Puffle about the agent it will
 * set up. It is the new chat composer, unframed, so the page reads as one.
 */
export const newAgentComposerContext: ComposerContext = {
  placeholder: "Help me create an agent that...",
  firstMessage: asAgentRequest,
};

/** What the new agent page opens on: one question, starting points that send when picked, and the directory. */
export function newAgentOpening(onOpenDirectory: () => void): ChatOpeningContent {
  return {
    heading: "What should your agent do?",
    suggestions: (send) => <AgentSuggestions onOpenDirectory={onOpenDirectory} onPick={send} />,
  };
}
