import type { ChatListView, ChatSummary } from "./console-api";

/**
 * Which chats this browser has read, so the sidebar can put a dot on the ones
 * it has not: a chat whose last activity landed after the last time it was on
 * screen here is unread, the way codex marks a finished task nobody has looked
 * at yet.
 *
 * The record is the browser's own, in localStorage: what someone has seen is a
 * fact about their screen, not about the chat, so it lives beside the screen
 * that saw it. The first visit seeds every chat as seen, because opening the
 * console for the first time must not turn its whole history into news.
 */
export type SeenChats = Readonly<Record<string, string>>;

const STORAGE_KEY = "puffle:chats-seen";

export function loadSeenChats(storage: Pick<Storage, "getItem">): SeenChats | null {
  const raw = storage.getItem(STORAGE_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string"
      )
    );
  } catch {
    return null;
  }
}

export function storeSeenChats(storage: Pick<Storage, "setItem">, seen: SeenChats): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(seen));
  } catch {
    // A full or refused store loses nothing durable: the dots reset, the chats stay.
  }
}

/** Every listed chat marked seen as it stands now, for the first visit. */
export function seedSeenChats(chats: readonly ChatSummary[]): SeenChats {
  return Object.fromEntries(chats.map((chat) => [sessionIdOf(chat), chat.updatedAt]));
}

/** The same record with this chat seen up to `updatedAt`; the same object when it already was. */
export function markChatSeen(seen: SeenChats, sessionId: string, updatedAt: string): SeenChats {
  const held = seen[sessionId];
  if (held !== undefined && held >= updatedAt) return seen;
  return { ...seen, [sessionId]: updatedAt };
}

/** A failed latest read returns selection ownership to the rows still displayed. */
export function chatViewAfterFailedRead(
  failedRequestIsCurrent: boolean,
  requestedView: ChatListView,
  displayedView: ChatListView
): ChatListView {
  return failedRequestIsCurrent ? displayedView : requestedView;
}

/**
 * The chats whose last activity this browser has not seen. A chat mid-turn is
 * not unread, it is working: the dot that says so takes over until the turn
 * settles, and what it settled into is what there is to read. Read-only team
 * chats are available for reference, not inbox items. The chat on screen is
 * being read right now, so it is never behind.
 */
export function unreadChatIds(
  chats: readonly ChatSummary[],
  seen: SeenChats,
  activeSessionId: string | null
): ReadonlySet<string> {
  const unread = new Set<string>();
  for (const chat of chats) {
    const sessionId = sessionIdOf(chat);
    if (!chat.canContinue || sessionId === activeSessionId || chat.status === "running") continue;
    const held = seen[sessionId];
    if (held === undefined || held < chat.updatedAt) unread.add(sessionId);
  }
  return unread;
}

function sessionIdOf(chat: ChatSummary): string {
  return chat.conversationKey.replace(/^console:/, "");
}

/**
 * Combines the durable and in-memory history of a chat before replaying its
 * current session. The indexed row comes first because it owns the canonical
 * oldest-to-newest order; local rollover state fills the short window before
 * that row has been refreshed in this tab.
 */
export function mergePriorSessionIds(
  currentSessionId: string,
  ...sources: readonly (readonly (string | null | undefined)[] | undefined)[]
): string[] {
  const merged = new Set<string>();
  for (const source of sources) {
    for (const sessionId of source ?? []) {
      if (sessionId !== null && sessionId !== undefined && sessionId !== currentSessionId) merged.add(sessionId);
    }
  }
  return [...merged];
}
