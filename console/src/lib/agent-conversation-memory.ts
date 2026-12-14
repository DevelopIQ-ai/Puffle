/**
 * The conversation this browser last opened for each agent. An agent page
 * opened by its address otherwise waits on the whole Agents list to learn
 * which conversation to show. The id is only a hint: the chat's own access
 * check still runs, and the Agents list replaces a stale one when it arrives.
 */

const STORAGE_KEY = "puffle:agent-conversations";
const MAX_ENTRIES = 100;

type Entries = Record<string, string>;

function entryKey(tenantKey: string, userId: string, agentId: string): string {
  return JSON.stringify([tenantKey, userId, agentId]);
}

function read(storage: Pick<Storage, "getItem">): Entries {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1].length > 0));
  } catch {
    return {};
  }
}

function write(storage: Pick<Storage, "setItem">, entries: Entries): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // A refused store costs the next visit its head start, nothing more.
  }
}

export function recallAgentConversation(
  storage: Pick<Storage, "getItem">,
  tenantKey: string,
  userId: string,
  agentId: string
): string | undefined {
  return read(storage)[entryKey(tenantKey, userId, agentId)];
}

export function rememberAgentConversation(
  storage: Pick<Storage, "getItem" | "setItem">,
  tenantKey: string,
  userId: string,
  agentId: string,
  sessionId: string
): void {
  const key = entryKey(tenantKey, userId, agentId);
  const entries = read(storage);
  if (entries[key] === sessionId) return;
  delete entries[key];
  // Insertion order is recency, so the oldest entries are the ones dropped.
  const kept = Object.entries(entries).slice(-(MAX_ENTRIES - 1));
  write(storage, { ...Object.fromEntries(kept), [key]: sessionId });
}

export function forgetAgentConversation(
  storage: Pick<Storage, "getItem" | "setItem">,
  tenantKey: string,
  userId: string,
  agentId: string
): void {
  const key = entryKey(tenantKey, userId, agentId);
  const entries = read(storage);
  if (!(key in entries)) return;
  delete entries[key];
  write(storage, entries);
}
