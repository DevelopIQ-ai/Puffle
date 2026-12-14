"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { listAgents, listConnections, type Agent, type ConnectionsResponse } from "@/lib/console-api";
import { AGENT_RUN_BLOCK_COPY, agentRunBlock } from "@/lib/agent-run-availability";
import type { ChatCommandId } from "@/lib/chat-commands";
import { pluginConnectionState, pluginSlug } from "@/lib/plugin-connections";
import { peekQuery } from "@/lib/query-cache";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AgentIcon, BrainIcon, ComposeIcon, FolderIcon, GaugeIcon, GlobeIcon, KeyIcon, MonitorIcon, PencilIcon,
  PlayIcon, PluginIcon, ScrollTextIcon, SearchIcon, UserPlusIcon
} from "@/components/ui/icons";
import { AgentAvatar } from "./agent-avatar";
import { agentAvatarState } from "@/lib/agent-avatar";
import { composerInset } from "./chat-column";
import { POPULAR_INTEGRATIONS } from "./connection-pane/data";
import { usePopoverHeight } from "./use-popover-height";
import { stepHighlight, useListTop } from "./menu-highlight";

const COMMAND_ICONS: Record<ChatCommandId, (props: { className?: string }) => ReactNode> = {
  plugins: PluginIcon,
  new: ComposeIcon,
  rename: PencilIcon,
  agent: AgentIcon,
  run: PlayIcon,
  instructions: ScrollTextIcon,
  memory: BrainIcon,
  drive: FolderIcon,
  invite: UserPlusIcon,
  usage: GaugeIcon,
  env: KeyIcon,
  computer: MonitorIcon,
  browser: GlobeIcon
};

export function ChatCommandIcon({ id }: { id: ChatCommandId }) {
  const Icon = COMMAND_ICONS[id];
  return <Icon />;
}

interface PickerItem {
  key: string;
  leading: ReactNode;
  name: string;
  trailing?: ReactNode;
  /** Shown but not pickable; the trailing text says why. */
  disabled?: boolean;
  onSelect: () => void;
}

/**
 * A searchable list a `/` command opens beside the composer: it takes the
 * keyboard while open, and escape or a click outside closes it. Escape and a
 * pick hand the keyboard back to the composer. With nothing to list yet it
 * shows placeholder rows, never a bare loading line, and a read that failed
 * says so with a way to try again.
 */
function CommandPicker({
  label,
  placeholder,
  items,
  pending,
  failure,
  empty,
  footer,
  onClose
}: {
  label: string;
  placeholder: string;
  items: readonly PickerItem[];
  /** The list has not arrived yet, so placeholder rows stand in for it. */
  pending?: boolean;
  /** Something could not be read: said above the rows, or in their place when there are none. */
  failure?: { message: string; onRetry: () => void };
  empty: string;
  footer?: { icon: ReactNode; label: string; onSelect: () => void };
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const fit = usePopoverHeight<HTMLDivElement>();
  // Read before the search box takes focus: the composer the command was picked from.
  const [returnTo] = useState(() => document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const giveBackFocus = () => { if (returnTo?.isConnected) returnTo.focus({ preventScroll: true }); };
  const choose = (item: PickerItem) => {
    if (item.disabled) return;
    item.onSelect();
    giveBackFocus();
  };
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const normalized = query.trim().toLowerCase();
  const shown = normalized === "" ? items : items.filter((item) => item.name.toLowerCase().includes(normalized));
  const index = Math.min(active, Math.max(shown.length - 1, 0));
  const list = useListTop<HTMLDivElement>(normalized);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [onClose]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      giveBackFocus();
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && shown.length > 0) {
      event.preventDefault();
      setActive(stepHighlight(index, event.key, shown.length, "command-picker"));
    } else if (event.key === "Enter" && shown.length > 0) {
      event.preventDefault();
      choose(shown[index]);
    }
  };

  return (
    <div
      aria-label={label}
      className={cn("absolute bottom-full z-20 mb-2 flex flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-[var(--puffle-shadow)]", composerInset)}
      ref={(element) => { root.current = element; fit.ref.current = element; }}
      role="dialog"
      style={fit.style}
    >
      <label className="flex h-10 shrink-0 items-center gap-2 border-border border-b px-4 text-muted-foreground">
        <SearchIcon aria-hidden className="size-4 shrink-0" />
        <input
          aria-label={placeholder}
          autoFocus
          className="min-w-0 flex-1 bg-transparent text-foreground text-sm outline-none placeholder:text-muted-foreground"
          onChange={(event) => { setQuery(event.target.value); setActive(0); }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          value={query}
        />
      </label>
      {failure && items.length > 0 && <FailureNotice failure={failure} />}
      <div aria-busy={pending} aria-label={label} className="min-h-0 overflow-y-auto py-1" ref={list} role="listbox">
        {pending ? (
          [0, 1, 2].map((row) => (
            <div className="mx-1 flex items-center gap-2.5 px-3 py-2" key={row}>
              <Skeleton className="size-5 rounded-full" delay={row * 80} />
              <Skeleton className="h-3 w-32" delay={row * 80} />
            </div>
          ))
        ) : failure && items.length === 0 ? (
          <FailureNotice failure={failure} />
        ) : shown.length === 0 ? (
          <p className="px-4 py-2 text-muted-foreground text-sm">{empty}</p>
        ) : shown.map((item, position) => (
          <div
            aria-disabled={item.disabled}
            aria-selected={position === index}
            className={cn(
              "mx-1 flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm",
              position === index && "bg-muted",
              item.disabled && "cursor-default text-muted-foreground"
            )}
            id={`command-picker-${position}`}
            key={item.key}
            onClick={() => choose(item)}
            onMouseEnter={() => setActive(position)}
            role="option"
          >
            <span aria-hidden className="flex size-5 shrink-0 items-center justify-center [&>img]:size-4 [&>span]:size-4 [&>svg]:size-4">{item.leading}</span>
            <span className="min-w-0 flex-1 truncate">{item.name}</span>
            {item.trailing}
          </div>
        ))}
      </div>
      {footer && (
        <button className="flex h-10 w-full shrink-0 items-center gap-2.5 border-border border-t px-4 text-muted-foreground text-sm hover:bg-muted hover:text-foreground" onClick={footer.onSelect} type="button">
          <span aria-hidden className="flex size-4 items-center justify-center [&>svg]:size-4">{footer.icon}</span>
          {footer.label}
        </button>
      )}
    </div>
  );
}

function FailureNotice({ failure }: { failure: { message: string; onRetry: () => void } }) {
  return (
    <div className="flex shrink-0 items-center gap-3 border-border border-b px-4 py-2 text-sm" role="alert">
      <span className="min-w-0 flex-1 text-muted-foreground">{failure.message}</span>
      <button className="shrink-0 rounded-md px-2 py-0.5 font-medium hover:bg-muted" onClick={failure.onRetry} type="button">Try again</button>
    </div>
  );
}

type PluginStatus = "connected" | "attention";

/** Only what needs saying: a plugin with nothing connected wears no pill. */
function StatusPill({ status }: { status: PluginStatus }) {
  return (
    <span className={cn(
      "shrink-0 rounded-full border px-2 py-0.5 text-chip animate-in fade-in-0 duration-150",
      status === "connected" && "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
      status === "attention" && "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
    )}>
      {status === "connected" ? "Connected" : "Needs attention"}
    </span>
  );
}

const STATUS_ORDER: Record<PluginStatus | "none", number> = { connected: 0, attention: 1, none: 2 };

/** Each catalog plugin's status here, or undefined while the workspace's connections are unknown. */
function pluginStatuses(inventory: ConnectionsResponse | null): ReadonlyMap<string, PluginStatus | null> | undefined {
  if (inventory?.external.status !== "ready") return undefined;
  const { integrations } = inventory.external;
  return new Map(POPULAR_INTEGRATIONS.map((item) => {
    const slug = pluginSlug(item);
    const held = integrations.find((entry) => entry.slug === slug)?.connections ?? [];
    const state = pluginConnectionState(slug, held, inventory.github?.accounts.length ?? 0);
    return [item.id, state === "available" ? null : state];
  }));
}

/**
 * `/plugins`: the catalog at once, with whether each plugin is connected here
 * from the last answer the console holds, refreshed as it opens. Picking one
 * opens its plugin page.
 */
export function PluginsPicker({ onOpenPlugin, onManage, onClose }: {
  onOpenPlugin: (pluginId: string) => void;
  onManage: () => void;
  onClose: () => void;
}) {
  const [inventory, setInventory] = useState<ConnectionsResponse | null>(() => peekQuery<ConnectionsResponse>(["connections"]) ?? null);
  const [settled, setSettled] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stale = false;
    void listConnections().then((next) => {
      if (stale) return;
      setInventory(next);
      setFailed(next.external.status === "failed");
    }, () => { if (!stale) setFailed(true); })
      .finally(() => { if (!stale) setSettled(true); });
    return () => { stale = true; };
  }, [attempt]);
  const statuses = useMemo(() => pluginStatuses(inventory), [inventory]);
  const rows = useMemo(() => statuses === undefined ? POPULAR_INTEGRATIONS
    : [...POPULAR_INTEGRATIONS].sort((a, b) => STATUS_ORDER[statuses.get(a.id) ?? "none"] - STATUS_ORDER[statuses.get(b.id) ?? "none"]),
  [statuses]);
  const waiting = statuses === undefined && !settled && !failed;

  return (
    <CommandPicker
      empty="No plugins match."
      failure={failed && statuses === undefined ? {
        message: "Which plugins are connected could not be checked.",
        onRetry: () => { setFailed(false); setSettled(false); setAttempt((count) => count + 1); }
      } : undefined}
      footer={{ icon: <PluginIcon />, label: "Manage plugins", onSelect: onManage }}
      items={rows.map((item) => {
        const status = statuses?.get(item.id) ?? null;
        return {
          key: item.id,
          leading: item.logo,
          name: item.title,
          trailing: waiting ? <Skeleton className="h-4 w-16 rounded-full" /> : status === null ? undefined : <StatusPill status={status} />,
          onSelect: () => onOpenPlugin(item.id)
        };
      })}
      label="Plugins"
      onClose={onClose}
      placeholder="Search plugins..."
    />
  );
}

/**
 * `/run`: the member's own agents, and picking one queues a run of it now. One
 * that is off or needs attention is listed but cannot be picked, and says why;
 * other members' agents are not theirs to run, so they are left out.
 */
export function RunAgentPicker({ userId, onRun, onClose }: {
  userId: string | null | undefined;
  onRun: (agent: Agent) => void;
  onClose: () => void;
}) {
  const [agents, setAgents] = useState<readonly Agent[] | null>(() => peekQuery<Agent[]>(["agents"]) ?? null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stale = false;
    void listAgents().then((list) => {
      if (stale) return;
      setAgents(list);
      setFailed(false);
    }, () => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [attempt]);
  const rows = useMemo(() => (agents ?? [])
    .map((agent) => ({ agent, block: agentRunBlock(agent, userId) }))
    .filter((row) => row.block !== "not_owner")
    .sort((a, b) => Number(a.block !== null) - Number(b.block !== null)), [agents, userId]);
  return (
    <CommandPicker
      empty="You have no agents to run."
      failure={failed && agents === null ? { message: "Your agents could not be loaded.", onRetry: () => { setFailed(false); setAttempt((count) => count + 1); } } : undefined}
      items={rows.map(({ agent, block }) => ({
        key: agent.agentId,
        leading: <AgentAvatar path={agent.avatarPath} state={agentAvatarState(agent)} />,
        name: agent.name,
        disabled: block !== null,
        trailing: block === null || block === "not_owner" ? undefined
          : <span className="shrink-0 text-chip text-muted-foreground">{AGENT_RUN_BLOCK_COPY[block]}</span>,
        onSelect: () => onRun(agent)
      }))}
      label="Run an agent"
      onClose={onClose}
      pending={agents === null && !failed}
      placeholder="Search agents..."
    />
  );
}
