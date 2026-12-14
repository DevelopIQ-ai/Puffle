"use client";

import { EllipsisIcon, PencilIcon, PlusIcon } from "@/components/ui/icons";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FilterMenu, filterGroup } from "@/components/ui/filter-menu";
import { Hint } from "@/components/ui/hint";
import { IconButton } from "@/components/ui/icon-button";
import { SearchBar } from "@/components/ui/search-bar";
import { Skeleton } from "@/components/ui/skeleton";
import { endAgentDrag, startAgentDrag } from "@/lib/agent-drag";
import { agentHandle } from "@/lib/agent-mentions";
import type { Agent, OrgMember } from "@/lib/console-api";
import { pathForAutomation } from "@/lib/console-routes";
import { replyExcerpt } from "@/lib/reply-excerpt";
import { cn } from "@/lib/utils";
import { AgentPageMenuItems, type AutomationTab } from "./automation-form/detail-tabs";
import { TriggerIcon } from "./automation-trigger/trigger-type-select";
import { triggerLabel } from "./automations-list/index";
import { AgentMark, agentAttentionLabel, agentMarkState } from "./agent-mark";

/** Radix reserves "" for "nothing chosen", so everyone has a value of its own. */
const ANYONE = "anyone";
/** One row's shape, shared by agents, the draft and their loading placeholders. */
const AGENT_ROW = "flex items-center rounded-[var(--radius-sm)] px-[9px] py-2";
/** No taller than the row's two lines of text, from the name's capitals to the summary's baseline. */
const AGENT_ROW_MARK = "size-7";
/** A row's name over its one-line summary, set close together. */
const AGENT_ROW_TEXT = "flex min-w-0 flex-1 flex-col";
/** How long a click on the agent already open waits for a second click before it opens the agent again. */
const DOUBLE_CLICK_MS = 450;

/** The agents in list order: the ones that need attention, then the rest that run, then the disabled. */
export function orderAgents(agents: readonly Agent[]): { live: Agent[]; disabled: Agent[] } {
  const enabled = agents.filter((agent) => agent.enabled);
  return {
    live: [
      ...enabled.filter((agent) => agent.health?.status === "needs_attention"),
      ...enabled.filter((agent) => agent.health?.status !== "needs_attention"),
    ],
    disabled: agents.filter((agent) => !agent.enabled),
  };
}

/** The agent Agents opens on when none is named: the first one in the list. */
export function firstAgent(agents: readonly Agent[]): Agent | undefined {
  const { live, disabled } = orderAgents(agents);
  return live[0] ?? disabled[0];
}

/** Drags an agent as a small card of its mark over its name. */
function setAgentDragImage(dataTransfer: DataTransfer, row: HTMLElement, name: string) {
  const card = document.createElement("div");
  card.className = "agent-drag-card";
  const mark = row.querySelector("svg")?.cloneNode(true);
  if (mark) card.append(mark);
  card.append(Object.assign(document.createElement("span"), { textContent: name }));
  document.body.append(card);
  dataTransfer.setDragImage(card, card.offsetWidth / 2, 20);
  window.setTimeout(() => card.remove());
}

/** The member who made an agent, by the id the agent records. */
export function agentCreator(members: readonly OrgMember[], id: string | undefined): OrgMember | undefined {
  if (!id) return undefined;
  return members.find((member) => `clerk:${member.userId}` === id || member.userId === id);
}

/**
 * Whether this member may change an agent: its owner always can, and a
 * teammate once the owner shares it with them or the whole workspace. Rows
 * without sharing data stay owner-only; the server's own check decides the rest.
 */
export function agentEditableBy(agent: Agent | null | undefined, member: OrgMember | undefined): boolean {
  const creatorId = agent?.creatorId;
  if (creatorId === undefined || member === undefined) return true;
  if (creatorId === member.userId || creatorId === `clerk:${member.userId}`) return true;
  const sharing = agent?.sharing;
  if (sharing === undefined) return false;
  return sharing.orgWide || sharing.editors.some((editor) => editor === member.userId || editor === `clerk:${member.userId}`);
}

/**
 * Every agent in the workspace, beside the page of the one that is open. It
 * stays put while agents are opened, so moving between them is one click.
 */
export function AgentsColumn({
  agents,
  members,
  loading,
  selectedId,
  onSelect,
  onOpenSection,
  onNewAgent,
  onRename,
  drafting = false,
  className,
}: {
  agents: readonly Agent[];
  members: readonly OrgMember[];
  loading: boolean;
  selectedId: string | null;
  onSelect: (agentId: string) => void;
  onOpenSection: (agentId: string, tab: AutomationTab) => void;
  onNewAgent: () => void;
  /** Saves a new name for an agent this member may change; double-clicking its row starts it. */
  onRename?: (agentId: string, name: string) => void;
  /** A new agent is being made beside the list, so it leads the list as a draft. */
  drafting?: boolean;
  className?: string;
}) {
  const [search, setSearch] = useState("");
  const [creator, setCreator] = useState(ANYONE);
  // The scrollbar shows while the list is being scrolled and fades a moment after.
  const [scrolling, setScrolling] = useState(false);
  const scrollIdle = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(scrollIdle.current), []);
  const onScroll = () => {
    setScrolling(true);
    window.clearTimeout(scrollIdle.current);
    scrollIdle.current = window.setTimeout(() => setScrolling(false), 900);
  };
  const creators = useMemo(() => {
    const ids = new Set(agents.flatMap((agent) => agent.creatorId ? [agent.creatorId] : []));
    return [...ids].map((id) => {
      const member = agentCreator(members, id);
      return { value: id, label: member?.you ? "Me" : member?.name ?? "Workspace member" };
    });
  }, [agents, members]);
  const { live, disabled } = useMemo(() => {
    const query = search.trim().toLowerCase();
    return orderAgents(agents.filter((agent) =>
      (creator === ANYONE || agent.creatorId === creator)
      && (!query || [agent.name, agent.description, agent.legacyName].some(value => value?.toLowerCase().includes(query)))));
  }, [agents, creator, search]);
  const you = members.find((member) => member.you);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // Opening an agent from the draft drops the draft row and shifts the list,
  // so the second click of a double-click can land on the next row or on
  // empty space below the list. The rename follows the row the first click hit.
  const lastClick = useRef<{ agentId: string; at: number } | null>(null);
  const recentClick = () => {
    const first = lastClick.current;
    return first !== null && Date.now() - first.at < 800 ? first.agentId : null;
  };
  // A click on the agent already open waits a moment, so a double-click
  // renames it in place instead of leaving its settings first.
  const pendingOpen = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(pendingOpen.current), []);
  const open = (agentId: string) => {
    window.clearTimeout(pendingOpen.current);
    if (agentId === selectedId) pendingOpen.current = window.setTimeout(() => onSelect(agentId), DOUBLE_CLICK_MS);
    else onSelect(agentId);
  };
  const startRename = (agentId: string | null) => {
    const target = recentClick() ?? agentId;
    if (target === null || !agentEditableBy(agents.find((agent) => agent.agentId === target), you)) return;
    window.clearTimeout(pendingOpen.current);
    setRenamingId(target);
  };
  const row = (agent: Agent) => (
    <AgentRow
      agent={agent}
      key={agent.agentId}
      onClicked={() => { lastClick.current = { agentId: agent.agentId, at: Date.now() }; }}
      onEndRename={() => setRenamingId(null)}
      onMenuRename={onRename !== undefined && agentEditableBy(agent, you) ? () => { window.clearTimeout(pendingOpen.current); setRenamingId(agent.agentId); } : undefined}
      onRename={onRename === undefined ? undefined : (name) => onRename(agent.agentId, name)}
      onStartRename={onRename === undefined ? undefined : () => startRename(agent.agentId)}
      renaming={renamingId === agent.agentId}
      onOpenSection={(tab) => onOpenSection(agent.agentId, tab)}
      onSelect={() => open(agent.agentId)}
      selected={agent.agentId === selectedId}
    />
  );

  return (
    <aside
      aria-label="Agents"
      className={cn("agents-column flex min-h-0 w-[var(--agents-column-width)] shrink-0 flex-col border-r border-puffle-column-border bg-puffle-column", className)}
      data-testid="agents-column"
    >
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 pr-2.5 pl-[19px]">
        <span className="text-item-title text-puffle">Agents</span>
        <Hint label="New agent" side="bottom">
          <IconButton aria-label="New agent" className="[&_svg]:size-4" data-tour="automations-new" onClick={onNewAgent}>
            <PlusIcon />
          </IconButton>
        </Hint>
      </header>
      <div className="shrink-0 px-2.5 pb-2">
        <SearchBar
          aria-label="Search agents"
          className="min-w-0"
          endAdornment={(
            <FilterMenu
              groups={[filterGroup({
                label: "Created by",
                options: [{ value: ANYONE, label: "Anyone" }, ...creators],
                value: creator,
                onValueChange: setCreator,
                defaultValue: ANYONE,
              })]}
              label="Filter agents"
              variant="inline"
            />
          )}
          onChange={(event) => setSearch(event.target.value)}
          text="Search agents"
          type="search"
          value={search}
        />
      </div>
      <div
        className="agents-list-scroll scroll-fade-bottom min-h-0 flex-1 overflow-y-auto px-2.5 pb-6"
        data-scrolling={scrolling ? "" : undefined}
        onDoubleClick={onRename === undefined ? undefined : (event) => {
          if (event.defaultPrevented || recentClick() === null) return;
          window.getSelection()?.removeAllRanges();
          startRename(null);
        }}
        onScroll={onScroll}
      >
        {drafting && (
          <div aria-current="page" className={cn(AGENT_ROW, "mb-0.5 gap-2.5 bg-puffle-row-active")} data-testid="agent-draft-row">
            <AgentMark className={cn(AGENT_ROW_MARK, "text-puffle-muted")} state="draft" />
            <span className={AGENT_ROW_TEXT}>
              <span className="truncate text-item-title text-puffle">New agent</span>
              <span className="truncate text-caption text-puffle-muted">Describe it in the chat</span>
            </span>
          </div>
        )}
        {loading ? (
          <ul aria-busy className="flex flex-col gap-1">
            {Array.from({ length: 6 }, (_, index) => (
              <li className={cn(AGENT_ROW, "gap-2.5")} key={index}>
                <Skeleton className={cn(AGENT_ROW_MARK, "rounded-full")} />
                <span className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-3 w-1/2" delay={index * 60} />
                  <Skeleton className="h-2.5 w-4/5" delay={index * 60} />
                </span>
              </li>
            ))}
          </ul>
        ) : drafting && agents.length === 0 ? null : live.length + disabled.length === 0 ? (
          <div className="px-4 pt-12 text-center">
            <p className="text-item-title text-puffle">{agents.length ? "No matching agents" : "No agents yet"}</p>
            <p className="mt-1 text-caption text-puffle-muted">
              {agents.length ? "Try a different search or filter." : "Agents you make show up here."}
            </p>
          </div>
        ) : (
          <>
            <ul className="flex flex-col gap-1">{live.map(row)}</ul>
            {disabled.length > 0 && (
              <section aria-label="Disabled agents" className="mt-5">
                <h3 className="px-[9px] pb-1.5 text-caption text-puffle-muted">Disabled</h3>
                <ul className="flex flex-col gap-1">{disabled.map(row)}</ul>
              </section>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

/** The line under the name, like a chat's preview: what needs doing, the latest reply, or when it runs. */
function AgentRowSummary({ agent, attention }: { agent: Agent; attention: boolean }) {
  if (attention) return <span className="truncate text-caption font-medium text-puffle-attention">{agentAttentionLabel(agent)}</span>;
  const preview = agent.lastMessagePreview ? replyExcerpt(agent.lastMessagePreview, 120) : "";
  if (preview) return <span className="truncate text-caption text-puffle-muted">{preview}</span>;
  return (
    <span className="flex min-w-0 items-center gap-1 text-caption text-puffle-muted [&_svg]:size-3 [&_svg]:shrink-0">
      <TriggerIcon type={agent.trigger.type} />
      <span className="truncate">{triggerLabel(agent)}</span>
    </span>
  );
}

/** Edits an agent's name in its row; hands back the trimmed name, or null when cancelled. */
function AgentNameInput({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const [value, setValue] = useState(name);
  // Enter or Escape ends the edit before the input's blur, which then has nothing to save.
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(save ? value.trim() : null);
  };
  return (
    <input
      aria-label="Agent name"
      autoFocus
      className="w-full min-w-0 bg-transparent p-0 text-item-title text-puffle outline-none"
      maxLength={120}
      onBlur={() => finish(true)}
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        // Enter or Escape while an input method is composing picks or drops a word; keyCode 229 is Safari's version.
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") finish(true);
        else if (event.key === "Escape") finish(false);
      }}
      value={value}
    />
  );
}

function AgentRow({
  agent,
  selected,
  onSelect,
  onOpenSection,
  onClicked,
  renaming,
  onStartRename,
  onMenuRename,
  onEndRename,
  onRename,
}: {
  agent: Agent;
  selected: boolean;
  onSelect: () => void;
  onOpenSection: (tab: AutomationTab) => void;
  onClicked: () => void;
  renaming: boolean;
  onStartRename?: () => void;
  /** Starts a rename from the row's menu; absent when this member may not change the agent. */
  onMenuRename?: () => void;
  onEndRename: () => void;
  onRename?: (name: string) => void;
}) {
  const state = agentMarkState(agent);
  const off = state === "disabled";
  const [hovered, setHovered] = useState(false);
  // Rename starts once the menu has closed, so returning focus to the menu button does not end it.
  const renameFromMenu = useRef(false);
  const mark = (
    // The row says "Needs attention" in words, so its mark carries no badge.
    <AgentMark
      className={AGENT_ROW_MARK}
      agent={agent}
      glancing={hovered}
      state={state === "attention" ? "active" : state}
    />
  );
  return (
    <li
      className={cn(
        AGENT_ROW,
        "group/row relative transition-colors",
        selected || renaming ? "bg-puffle-row-active" : "hover:bg-puffle-row-hover",
      )}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {renaming ? (
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {mark}
          <span className={AGENT_ROW_TEXT}>
            <AgentNameInput
              name={agent.name}
              onDone={(name) => {
                onEndRename();
                if (name && name !== agent.name) onRename?.(name);
              }}
            />
            <span className="truncate text-caption text-puffle-muted">Enter to save, Esc to cancel</span>
          </span>
        </div>
      ) : (
        <a
          aria-current={selected ? "page" : undefined}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
          href={pathForAutomation(agent.agentId)}
          onClick={(event) => {
            // A modified or middle click opens the agent's link in its own tab.
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            // The second click of a double-click starts a rename; it does not open another agent.
            if (event.detail > 1) return;
            if (event.detail === 1) onClicked();
            onSelect();
          }}
          onDoubleClick={onStartRename === undefined ? undefined : (event) => {
            event.preventDefault();
            window.getSelection()?.removeAllRanges();
            onStartRename();
          }}
          onDragEnd={endAgentDrag}
          onDragStart={(event) => {
            const mentionable = agent.enabled && agentHandle(agent.name) !== "";
            startAgentDrag(event.dataTransfer, event.currentTarget.href, mentionable ? { agentId: agent.agentId, name: agent.name, legacyName: agent.legacyName } : null);
            setAgentDragImage(event.dataTransfer, event.currentTarget, agent.name);
          }}
        >
          {mark}
          <span className={AGENT_ROW_TEXT}>
            <span className="flex min-w-0 items-center gap-2">
              <span className={cn("min-w-0 flex-1 truncate text-item-title", off ? "text-puffle-muted" : "text-puffle")}>{agent.name}</span>
              {/* Room for the row's menu, which shows over this corner on hover. */}
              <span aria-hidden className="w-5 shrink-0" />
            </span>
            <AgentRowSummary agent={agent} attention={state === "attention"} />
          </span>
        </a>
      )}
      {!renaming && <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            aria-label={`More for ${agent.name}`}
            className="absolute top-2 right-2.5 flex size-5 cursor-pointer items-center justify-center rounded-[6px] bg-puffle-row-hover text-puffle opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100"
            type="button"
          >
            <EllipsisIcon className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="min-w-44"
          onCloseAutoFocus={(event) => {
            if (renameFromMenu.current) {
              renameFromMenu.current = false;
              event.preventDefault();
              onMenuRename?.();
              return;
            }
            // Focus returns to this button, unless something on the opened page already took it.
            const focused = document.activeElement;
            if (focused !== null && focused !== document.body && !focused.closest('[role="menu"]')) event.preventDefault();
          }}
        >
          {onMenuRename !== undefined && (
            <>
              <DropdownMenuItem onSelect={() => { renameFromMenu.current = true; }}>
                <PencilIcon /> Rename
                <DropdownMenuShortcut>Double-click</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <AgentPageMenuItems onOpen={onOpenSection} />
        </DropdownMenuContent>
      </DropdownMenu>}
    </li>
  );
}
