import { BILLING_SETTINGS } from "./edition-flags";

export type ConsoleView =
  | "chats"
  | "automations"
  | "setup"
  | "memory"
  | "drives"
  | "instructions"
  | "skills"
  | "connections"
  | "models"
  | "environment"
  | "mcp"
  | "experimental"
  | "billing"
  | "organization"
  | "members"
  | "account";

export type SubscriptionSubTab = "overview" | "usage";

const VIEW_PATHS: Record<Exclude<ConsoleView, "chats">, string> = {
  automations: "/agents",
  setup: "/setup",
  memory: "/settings/memory",
  drives: "/drives",
  connections: "/plugins",
  models: "/settings/models",
  environment: "/settings/environment",
  mcp: "/settings/mcp",
  experimental: "/settings/experimental",
  organization: "/settings",
  members: "/settings/members",
  account: "/settings/account",
  instructions: "/settings/instructions",
  skills: "/settings/skills",
  billing: "/settings/subscription"
};

export function pathForConsoleView(view: Exclude<ConsoleView, "chats">): string {
  return VIEW_PATHS[view];
}

export function pathForSubscriptionSubTab(subTab: SubscriptionSubTab): string {
  if (subTab === "overview") return "/settings/subscription";
  return `/settings/subscription/${subTab}`;
}

export function subscriptionSubTabForPath(pathname: string): SubscriptionSubTab {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  if (path === "/settings/subscription/usage") return "usage";
  return "overview";
}

/**
 * The reserved segments under /agents. An agent id is a uuid, so
 * neither can ever shadow a real one, and both stay addressable: a directory
 * link and a half-filled new agent both survive a reload.
 */
export const AUTOMATION_DIRECTORY_PATH_ID = "directory";

export function pathForAutomation(automationId?: string | null): string {
  if (!automationId) return VIEW_PATHS.automations;
  if (automationId === "new") return "/agents/new";
  return `/agents/${encodeURIComponent(automationId)}`;
}

export function isConsoleView(value: string | null): value is ConsoleView {
  return value === "chats" || (value !== null && Object.hasOwn(VIEW_PATHS, value) && (BILLING_SETTINGS || value !== "billing"));
}

export function consoleViewForPath(pathname: string): Exclude<ConsoleView, "chats"> | null {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  if (path === "/skills") return "skills";
  if (path === "/settings/organization") return "organization";
  if (/^\/settings\/(?:billing|subscription)(?:\/|$)/.test(path)) return BILLING_SETTINGS ? "billing" : null;
  if (path === "/agents" || path.startsWith("/agents/") || path === "/automations" || path.startsWith("/automations/")) return "automations";
  return (Object.entries(VIEW_PATHS).find(([, candidate]) => candidate === path)?.[0] as Exclude<ConsoleView, "chats"> | undefined) ?? null;
}

export function initialConsoleView(pathname: string, pendingView: ConsoleView | null): ConsoleView {
  return consoleViewForPath(pathname) ?? pendingView ?? "chats";
}

/**
 * An agent's own pages beside its conversation, by the path segment that
 * addresses each: `/agents/<id>/activity` and so on.
 */
const AGENT_SECTIONS = ["runs", "settings", "usage"] as const;
export type AgentSection = (typeof AGENT_SECTIONS)[number];
const AGENT_SECTION_SEGMENTS: Record<AgentSection, string> = { runs: "activity", settings: "settings", usage: "usage" };

export function agentSectionForSegment(segment: string): AgentSection | null {
  return AGENT_SECTIONS.find((section) => AGENT_SECTION_SEGMENTS[section] === segment) ?? null;
}

export function pathForAgentSection(automationId: string, section: AgentSection): string {
  return `${pathForAutomation(automationId)}/${AGENT_SECTION_SEGMENTS[section]}`;
}

/** The agent page an address names, or null for the agent's conversation and every other page. */
export function agentSectionForPath(pathname: string): AgentSection | null {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  const match = /^\/(?:agents|automations)\/[^/]+\/([^/]+)$/.exec(path);
  return match === null ? null : agentSectionForSegment(match[1]);
}

export function automationIdForPath(pathname: string): string | null | undefined {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  if (path === "/agents" || path === "/automations") return null;
  const match = /^\/(?:agents|automations)\/(?:id:)?([^/]+)(?:\/(?:activity|settings|usage))?$/.exec(path);
  if (match === null) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

export function chatSessionForPath(pathname: string): string | null | undefined {
  if (pathname === "/") return null;
  const match = /^\/chats\/([^/]+)\/?$/.exec(pathname);
  if (match === null) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

type ChatRollover = Readonly<{
  from: string;
  to: string;
  priorSessionIds?: readonly string[];
}>;

/**
 * Opening the chat already held by the workspace should only return to its
 * screen. Replaying it would discard the live client stream that is still
 * carrying the just-sent message. A sidebar or browser-history entry can still
 * hold a retired session id while its asynchronous rollover is being indexed,
 * so every retired id in the live rollover must reuse that workspace too.
 */
export function reusesOpenChat(
  targetSessionId: string,
  activeSessionId: string | null,
  rolled: ChatRollover | null = null
): boolean {
  if (targetSessionId === activeSessionId) return true;
  if (activeSessionId === null || rolled?.to !== activeSessionId) return false;
  return (
    targetSessionId === rolled.from ||
    rolled.priorSessionIds?.includes(targetSessionId) === true
  );
}

/** The live session behind a chat, including an in-place rollover. */
export function activeChatSession(
  openSessionId: string | null,
  startedSessionId: string | null,
  rolled: ChatRollover | null
): string | null {
  if (openSessionId === null) return startedSessionId;
  return rolled?.from === openSessionId ? rolled.to : openSessionId;
}

type NextRouteTree = [unknown, Record<string, NextRouteTree>?, ...unknown[]];

function nextRouteSegment(segment: unknown): string | null {
  if (typeof segment === "string") return segment.startsWith("__PAGE__") ? "__PAGE__" : segment;
  if (Array.isArray(segment) && typeof segment[0] === "string" && typeof segment[1] === "string") {
    return `${segment[0]}=${segment[1]}`;
  }
  return null;
}

function nextRouteOfTree(tree: unknown): string | null {
  if (!Array.isArray(tree)) return null;
  const [segment, children] = tree as NextRouteTree;
  const name = nextRouteSegment(segment);
  if (name === null) return null;
  if (children === undefined || children === null || typeof children !== "object") return name;
  const parts: string[] = [];
  for (const key of Object.keys(children).sort()) {
    const child = nextRouteOfTree(children[key]);
    if (child === null) return null;
    parts.push(`${key}:${child}`);
  }
  return parts.length === 0 ? name : `${name}/${parts.join(",")}`;
}

/**
 * The Next.js page a browser-history entry was written under, without its
 * search. The console moves between its addresses with its own history calls,
 * and every entry it writes carries the page that was mounted at the time. A
 * reload mounts a different page under the same history, so an older entry
 * names a page that is no longer the one on screen.
 */
export function nextRouteOfHistoryState(state: unknown): string | null {
  if (state === null || typeof state !== "object") return null;
  const internals = (state as { __PRIVATE_NEXTJS_INTERNALS_TREE?: { tree?: unknown } }).__PRIVATE_NEXTJS_INTERNALS_TREE;
  return internals === undefined ? null : nextRouteOfTree(internals.tree);
}
