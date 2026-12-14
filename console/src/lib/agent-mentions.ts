import { automationAgentAliasMatches } from "../../../agent/lib/automation-agent-mention-pattern";

/** The server's immutable mention receipt, derived without Node-only imports. */
export async function agentMentionRequestTurnId(sessionId: string, clientMessageId: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(["chat", 1, "chat", `chat:${sessionId}:${clientMessageId.toLowerCase()}`]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `chat-mention-request:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The composer's `@` menu: an at sign typed where a word can start opens the
 * org's agents, and picking one writes its `@handle` into the draft. Sending
 * that message invokes the agent and its answer lands in the same chat, like
 * the Slack `@agent-name` flow.
 */

/** An `@` the caret is still inside, and whatever has been typed after it. */
export interface AgentMention {
  /** Index of the `@` itself. */
  start: number;
  /** The characters between the `@` and the caret. */
  query: string;
}

/** A handle is letters, numbers, dashes and underscores; spaces stay legal so
 * `@tech meme` can still narrow on a multi-word agent name while typed. */
const QUERY = /^$|^[\p{L}\p{N}_-][\p{L}\p{N}_ -]*$/u;

/** Whether the text carries an `@word` where a word can start. */
export function hasAgentMention(text: string): boolean {
  return /(?:^|[\s(])@[\p{L}\p{N}]/u.test(text);
}

export function agentNameMentioned(name: string, text: string, legacyName?: string): boolean {
  return automationAgentAliasMatches([name, ...(legacyName ? [legacyName] : [])].flatMap(alias =>
    [`@${alias.normalize("NFKC").trim()}`, `@${agentHandle(alias)}`]), text).length > 0;
}

/** Said when an agent the draft already mentions is picked or dropped again, which adds nothing. */
export function agentAlreadyMentionedNotice(name: string): string {
  return `${name} is already mentioned in this message`;
}

/**
 * The mention the caret sits in, or null when the caret is not after an at
 * sign that starts a word. An `@` mid-word (an email address) is not a menu.
 */
export function agentMentionAt(text: string, caret: number): AgentMention | null {
  const upToCaret = text.slice(0, caret);
  const start = upToCaret.lastIndexOf("@");
  if (start === -1) return null;
  const before = start === 0 ? "" : text[start - 1];
  if (before !== "" && !/[\s(]/.test(before)) return null;
  const query = upToCaret.slice(start + 1);
  if (!QUERY.test(query)) return null;
  return { start, query };
}

/** The handle an agent answers to, matching the runtime's mention form. */
export function agentHandle(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "");
}

export interface MentionableAgent {
  name: string;
  enabled: boolean;
  description?: string;
  legacyName?: string;
  standingInstructions?: string;
}

/**
 * The agents a mention offers: enabled ones narrowed by the query, with handle
 * prefix matches ahead of name matches ahead of description matches.
 */
export function matchAgents<T extends MentionableAgent>(agents: readonly T[], query: string): T[] {
  // An agent whose name slugs to nothing answers to a hash handle nobody can
  // type, so the menu leaves it out rather than offer a mention that matches
  // no agent.
  const available = agents.filter((agent) => agent.enabled && agentHandle(agent.name) !== "");
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...available];
  const ranked: { rank: number; agent: T }[] = [];
  for (const agent of available) {
    const handle = agentHandle(agent.name);
    const name = agent.name.toLowerCase();
    const rank = handle.startsWith(needle) || name.startsWith(needle) ? 0
      : handle.includes(needle) || name.includes(needle) ? 1 : 2;
    if (rank === 2 && ![agent.description, agent.legacyName, agent.standingInstructions].some(value => value?.toLowerCase().includes(needle))) continue;
    ranked.push({ rank, agent });
  }
  return ranked.sort((left, right) => left.rank - right.rank).map((entry) => entry.agent);
}

/**
 * The draft with the mention completed as the agent's handle. A trailing
 * space follows it so the request the member types next does not run into the
 * handle itself.
 */
export function applyAgentMention(
  text: string,
  mention: AgentMention,
  name: string
): { text: string; caret: number } {
  const head = `${text.slice(0, mention.start)}@${agentHandle(name)} `;
  const rest = text.slice(mention.start + 1 + mention.query.length);
  return { text: `${head}${rest.startsWith(" ") ? rest.slice(1) : rest}`, caret: head.length };
}
