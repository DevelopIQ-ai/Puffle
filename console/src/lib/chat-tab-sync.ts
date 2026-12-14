import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";

export const CHAT_TERMINAL_ACTIVITY_KEY = "puffle:chat-terminal-activity";

export interface ChatTerminalActivity {
  readonly sessionId: string;
  readonly streamIndex?: number;
  readonly tenantKey: string;
  readonly turnId?: string;
}

export function parseChatTerminalActivity(value: string | null): ChatTerminalActivity | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { sessionId, streamIndex, tenantKey, turnId } = parsed as {
      sessionId?: unknown;
      streamIndex?: unknown;
      tenantKey?: unknown;
      turnId?: unknown;
    };
    return typeof sessionId === "string" && sessionId.length > 0
      && (
        streamIndex === undefined
        || (typeof streamIndex === "number" && Number.isSafeInteger(streamIndex) && streamIndex >= 0)
      )
      && typeof tenantKey === "string" && tenantKey.length > 0
      && (turnId === undefined || (typeof turnId === "string" && turnId.length > 0))
      ? {
          sessionId,
          ...(streamIndex === undefined ? {} : { streamIndex }),
          tenantKey,
          ...(turnId === undefined ? {} : { turnId })
        }
      : null;
  } catch {
    return null;
  }
}

export function terminalChatTurnId(
  events: readonly MessageStreamEvent[]
): string | undefined {
  if (events.at(-1)?.type === "session.failed") {
    const started = events.findLast((event) => event.type === "turn.started");
    return started?.type === "turn.started" && started.data.turnId.length > 0
      ? started.data.turnId
      : undefined;
  }
  const terminal = events.findLast((event) =>
    event.type === "turn.completed"
    || event.type === "turn.failed"
    || event.type === "turn.cancelled"
  );
  return terminal !== undefined && terminal.data.turnId.length > 0
    ? terminal.data.turnId
    : undefined;
}

export function readChatTerminalActivity(): ChatTerminalActivity | null {
  try {
    return parseChatTerminalActivity(
      localStorage.getItem(CHAT_TERMINAL_ACTIVITY_KEY)
    );
  } catch {
    return null;
  }
}

export function publishChatTerminalActivity(activity: ChatTerminalActivity): void {
  try {
    localStorage.setItem(CHAT_TERMINAL_ACTIVITY_KEY, JSON.stringify(activity));
  } catch {
    // Cross-tab convergence is opportunistic; durable replay remains authoritative.
  }
}

/**
 * Terminal activity from a flow this tab drove outside the live stream, like
 * an agent mention delivering its reply into the open chat. The storage
 * listener treats the synthetic event exactly like a sibling tab's write, so
 * the open transcript reloads and every other tab converges too.
 */
export function announceChatTerminalActivity(activity: ChatTerminalActivity): void {
  publishChatTerminalActivity(activity);
  try {
    window.dispatchEvent(new StorageEvent("storage", {
      key: CHAT_TERMINAL_ACTIVITY_KEY,
      newValue: JSON.stringify(activity)
    }));
  } catch {
    // The refresh is opportunistic; the stored transcript remains authoritative.
  }
}
