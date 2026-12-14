import { useEffect, useMemo, useRef, useState } from "react";
import type { TranscriptMessage as EveMessage } from "@/lib/transcript-message";
import { listConnectionWaits, peekConnections, type ConnectionWaitCard } from "@/lib/console-api";
import { connectionLabel } from "../../../../agent/lib/connection-display-name";
import { copyTranscriptIdentity } from "@/lib/historical-transcript";

/** Quick reads while a card is about to appear, then slower ones while it waits. */
const FAST_POLL_MS = 2_000;
const FAST_POLLS = 30;
const SLOW_POLL_MS = 10_000;
/** How often, and how many times, the chat re-attaches to follow a woken call. */
const RESUME_INTERVAL_MS = 3_000;
const RESUME_TRIES = 10;
const EMPTY_WAITS: ReadonlyMap<string, ConnectionWaitCard> = new Map();

/** A connect call paused on its card until the person finishes it. */
export interface OpenConnectionWait {
  readonly callId: string;
  /** The service's name as a person reads it, such as "PostHog" or "Google Calendar". */
  readonly name: string;
}

/** A service's name as its card shows it: the catalog's label once read, else its display name. */
export function connectionServiceName(service: string, sessionId: string | undefined): string {
  const external = peekConnections(sessionId)?.external;
  const label = external?.status === "ready" ? external.integrations.find(item => item.slug === service)?.label : undefined;
  return connectionLabel(service, label);
}

/** The status line shown while the chat waits on connection cards. */
export function connectionWaitLabel(waits: readonly OpenConnectionWait[]): string | undefined {
  const names = [...new Set(waits.map(wait => wait.name))];
  if (names.length === 0) return undefined;
  const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  // One wording for every card: a person finishing an account's setup, or
  // renewing it, is still connecting it from where they sit. The server ends
  // an unfinished wait on its own after a while, so no deadline is shown.
  return `Waiting for you to connect ${joined}`;
}

/**
 * A connect call parked on its card has no tool output while it waits, so the
 * chat would draw nothing for the person to act on. This fills each parked
 * call's part with the card it would have returned, read from the server's
 * record of the wait, so the ordinary connection card renders unchanged.
 *
 * The call is woken on the server, which this tab's stream does not see once
 * it stopped at the wait. So when a wait finishes, `onWaitFinished` asks the
 * chat to re-attach and follow the woken call, until its result arrives; until
 * then the call's recorded result (or card) is drawn in its place.
 */
export function useParkedConnectionMessages(
  messages: readonly EveMessage[],
  sessionId: string | undefined,
  running: boolean,
  onWaitFinished?: () => void
): {
  messages: readonly EveMessage[];
  /** Calls still paused on a card the person has not finished. */
  waiting: readonly OpenConnectionWait[];
} {
  const parked = useMemo(() => parkedConnectCalls(messages), [messages]);
  const key = parked.join(",");
  const [snapshot, setSnapshot] = useState<{ sessionId: string; waits: ReadonlyMap<string, ConnectionWaitCard> }>();
  const waits = snapshot !== undefined && snapshot.sessionId === sessionId ? snapshot.waits : EMPTY_WAITS;
  // Read through refs so a change in running state or callback identity does
  // not restart the reads.
  const runningRef = useRef(running);
  runningRef.current = running;
  const finishedRef = useRef(onWaitFinished);
  finishedRef.current = onWaitFinished;

  useEffect(() => {
    if (sessionId === undefined || key.length === 0) return;
    // Reads follow the server's record, not the chat's running state, which can
    // read idle while eve holds the call on its sign-in wait:
    // - while a wait is open or finished but its call has not returned, keep
    //   reading, so the card stays current and the result can be drawn;
    // - while a call has no wait yet and the chat runs, keep reading: it can
    //   take a while to reach its card. A chat that is not running and has no
    //   wait for the call is retried briefly while the wait is being saved;
    // - a failed read is retried quickly, then slowly until a read succeeds.
    // A call left in old history ends when its wait expires.
    const wanted = key.split(",");
    let stopped = false;
    let polls = 0;
    let live = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      let missing = false;
      let failed = false;
      try {
        const waits = await listConnectionWaits(sessionId);
        if (stopped) return;
        const next = new Map(waits.map(wait => [wait.callId, wait] as const));
        setSnapshot({ sessionId, waits: next });
        live = wanted.some(callId => ["waiting", "completed"].includes(next.get(callId)?.status ?? ""));
        missing = wanted.some(callId => !next.has(callId));
      } catch {
        // Keep the last known state and try again.
        failed = true;
      }
      if (stopped) return;
      polls++;
      const early = polls < FAST_POLLS;
      if (!live && !failed && !(missing && (runningRef.current || early))) return;
      timer = setTimeout(() => void load(), early ? FAST_POLL_MS : SLOW_POLL_MS);
    };
    void load();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [sessionId, key]);

  // A call whose wait finished on the server, and whose result this tab has not
  // received: re-attach until it arrives (the key changes) or the tries run out.
  const woken = parked.filter(callId => ["completed", "resolved", "expired"].includes(waits.get(callId)?.status ?? "")).join(",");
  useEffect(() => {
    if (woken.length === 0) return;
    let tries = 0;
    finishedRef.current?.();
    const timer = setInterval(() => {
      if (++tries >= RESUME_TRIES) clearInterval(timer);
      finishedRef.current?.();
    }, RESUME_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [sessionId, woken]);

  const drawn = useMemo(() => {
    const outputs = new Map<string, Record<string, unknown>>();
    for (const callId of parked) {
      const wait = waits.get(callId);
      // An expired wait's call is over even if the chat never heard: its card
      // is not drawn as live, so nobody connects for a request that stopped.
      if (wait === undefined || wait.status === "expired") continue;
      outputs.set(callId, wait.status === "resolved" && wait.result !== undefined ? wait.result : wait.card);
    }
    if (outputs.size === 0) return messages;
    return messages.map(message => {
      if (!message.parts.some(part => part.type === "dynamic-tool" && isParkedConnectCall(part) && outputs.has(part.toolCallId))) return message;
      return copyTranscriptIdentity(message, {
        ...message,
        parts: message.parts.map(part => part.type === "dynamic-tool" && isParkedConnectCall(part) && outputs.has(part.toolCallId)
          ? { ...part, state: "output-available" as const, output: outputs.get(part.toolCallId), partial: undefined }
          : part)
      } as EveMessage);
    });
  }, [messages, waits, parked]);

  const waiting = useMemo(() => parked.flatMap(callId => {
    const wait = waits.get(callId);
    if (wait === undefined || wait.status !== "waiting") return [];
    const card = wait.card as { service?: unknown };
    const service = wait.service ?? (typeof card.service === "string" ? card.service : undefined);
    if (service === undefined) return [];
    return [{ callId, name: connectionServiceName(service, sessionId) }];
  }), [parked, waits, sessionId]);

  return { messages: drawn, waiting };
}

type ToolPartLike = { type: string; toolName?: string; toolCallId?: string; state?: string; input?: unknown };

function isParkedConnectCall(part: ToolPartLike): part is ToolPartLike & { toolCallId: string } {
  return part.toolName === "workspace"
    && typeof part.toolCallId === "string"
    && part.state === "input-available"
    && typeof part.input === "object" && part.input !== null
    && (part.input as { action?: unknown }).action === "connection_connect";
}

/**
 * Connect calls that may be parked on their card. A call with a later message
 * from the person is not: a new message withdraws a waiting sign-in, so that
 * call is not drawn as waiting even while its record has not expired yet.
 */
function parkedConnectCalls(messages: readonly EveMessage[]): string[] {
  const calls: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      calls.length = 0;
      continue;
    }
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type === "dynamic-tool" && isParkedConnectCall(part)) calls.push(part.toolCallId);
    }
  }
  return calls;
}
