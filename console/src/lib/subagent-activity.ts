/**
 * What a sub-agent is doing while the parent turn waits on it.
 *
 * A hand-off to a sub-agent is one tool call on the parent's stream, and the
 * parent appends nothing else until the child answers, so a chat that reads
 * only the parent shows a bare "Thinking" for as long as the child works. The
 * child has its own durable stream, and `agent.started` says where it is.
 * This module reads that stream, reduces it to messages the same way the
 * parent is reduced, and lifts the child's tool calls out as activity lines
 * the transcript can nest under the parent's "Calling subagent" row.
 */

import { legacyMessageReducer as defaultMessageReducer } from "./legacy-transcript";
import { browserActivityEvent } from "./browser-activity-event";
import { SessionExpiredError } from "./session-auth";
import { fetchSessionStream } from "./session-stream";
import { Conversation } from "../../node_modules/eve/dist/src/client/conversation.js";
import { readNdjsonStream } from "../../node_modules/eve/dist/src/client/ndjson.js";
import { createEventReader } from "../../node_modules/eve/dist/src/protocol/session-lines.js";
import type { ReadRecord } from "../../node_modules/eve/dist/src/protocol/session-events/envelope.js";
import { nativeChatEvents } from "./native-chat-events";
import { nativeTranscriptMessages } from "./native-transcript";
import { activeTurn } from "eve/events";
import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";
import type { TranscriptMessage as EveMessage } from "./transcript-message";
import type { SessionToken } from "./eve-chat";

/** Where a sub-agent call's child stream lives, from the parent's `agent.started`. */
export interface SubagentCall {
  callId: string;
  name: string;
  childStreamPath: string;
}

/**
 * The agent tool's receipt means the child is still working. Since eve 0.69 a
 * live call's receipt is the "Started task" text until `task.settled` replaces
 * it; saved history and older streams carry the working object.
 */
export function isWorkingAgentReceipt(output: unknown): boolean {
  if (typeof output === "string") return output.startsWith("Started task ");
  return output !== null && typeof output === "object"
    && "status" in output && output.status === "working"
    && "taskId" in output && typeof output.taskId === "string";
}

/** One thing the child did, in the shape the transcript's activity row takes. */
export interface SubagentStep {
  toolName: string;
  input: unknown;
  output?: unknown;
  state: "running" | "done" | "failed";
  errorText?: string;
}

/** The child stream so far, read as activity. */
export interface SubagentProgress {
  /** Calls the child has made, in order. */
  steps: readonly SubagentStep[];
  /** Next physical stream line, so a reconnect resumes rather than replays. */
  events: number;
  /** Whether the child's stream has reached a boundary and will say nothing more. */
  settled: boolean;
  /** The saved prefix has been read, so progress describes current work. */
  caughtUp?: boolean;
  /** The child stream could not be read, so its final state is unknown. */
  unavailable?: boolean;
  /** A temporary read failure is being retried. */
  reconnecting?: boolean;
  /** The child's latest text, when it has written any: what it is saying to the parent. */
  text?: string;
}

/**
 * Folds a parent stream into the child session each call reaches. The call
 * that opens a session announces it with `agent.started`; a later call that
 * continues the same agent by its task id announces only `task.started`, so it
 * reaches the session that task's first call opened.
 */
class SubagentCallIndex {
  readonly calls = new Map<string, SubagentCall>();
  private readonly byTask = new Map<string, SubagentCall>();

  /** Records an event and returns the call it announced, if any. */
  observe(event: MessageStreamEvent): SubagentCall | undefined {
    if (event.type === "agent.started") {
      const call = { callId: event.data.callId, name: event.data.name, childStreamPath: event.data.streamPath };
      if (event.data.taskId !== undefined) this.byTask.set(event.data.taskId, call);
      this.calls.set(call.callId, call);
      return call;
    }
    // Chats saved before eve 0.69 announced the child stream with `subagent.called`.
    const legacy = event as unknown as { type: string; data?: { callId?: unknown; name?: unknown; childStreamPath?: unknown } };
    if (legacy.type === "subagent.called") {
      const { callId, name, childStreamPath } = legacy.data ?? {};
      if (typeof callId !== "string" || typeof name !== "string" || typeof childStreamPath !== "string") return undefined;
      const call = { callId, name, childStreamPath };
      this.calls.set(callId, call);
      return call;
    }
    if (event.type === "task.started") {
      const opened = this.byTask.get(event.data.taskId);
      if (opened === undefined || opened.callId === event.data.callId) return undefined;
      const call = { ...opened, callId: event.data.callId };
      this.calls.set(call.callId, call);
      return call;
    }
    return undefined;
  }
}

/** Every sub-agent call announced on a stream, newest event winning. */
export function subagentCalls(events: readonly MessageStreamEvent[]): ReadonlyMap<string, SubagentCall> {
  const index = new SubagentCallIndex();
  for (const event of events) index.observe(event);
  return index.calls;
}

/** The child's tool calls, as activity lines. */
export function subagentSteps(messages: readonly EveMessage[], running = true): readonly SubagentStep[] {
  const steps: SubagentStep[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "dynamic-tool") continue;
      if (part.state === "output-error") {
        steps.push({ toolName: part.toolName, input: part.input, state: "failed", errorText: part.errorText });
      } else if (part.state === "output-available" && part.partial !== true) {
        // Terminal results retain their status even after the child settles.
        // Only the unfinished snapshots in the next branch depend on running.
        steps.push({ toolName: part.toolName, input: part.input, output: part.output, state: "done" });
      } else {
        steps.push({
          toolName: part.toolName,
          input: part.input,
          state: running ? "running" : "done",
          ...(running && part.state === "output-available" ? { output: part.output } : {})
        });
      }
    }
  }
  return steps;
}

/** The child's latest assistant text, when there is any worth showing. */
export function subagentText(messages: readonly EveMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const text = message.parts
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("")
      .replace(/\s+/gu, " ")
      .trim();
    if (text.length > 0) return text;
  }
  return undefined;
}

/** Whether an event ends the child's stream for good. */
export function isChildBoundary(event: MessageStreamEvent): boolean {
  return event.type === "session.completed" || event.type === "session.failed" || event.type === "session.waiting";
}

/**
 * Folds child stream events into progress as they arrive. One instance per
 * child; feed it every event in order, including across reconnects.
 */
export class SubagentProgressReducer {
  private readonly reducer = defaultMessageReducer();
  private data = this.reducer.initial();
  private count = 0;
  private settled = false;
  private running = true;
  private readonly partials = new Map<string, unknown>();

  push(event: MessageStreamEvent): void {
    if (event.type === "action.partial" && event.data.result.kind === "tool-result") {
      this.partials.set(event.data.result.callId, event.data.result.output);
    }
    if (event.type === "action.result") this.partials.delete(event.data.result.callId);
    this.data = this.reducer.reduce(this.data, browserActivityEvent(event));
    this.count += 1;
    if (isChildBoundary(event)) this.settled = true;
    if (event.type === "turn.started") this.running = true;
    if (event.type === "turn.completed" || event.type === "turn.cancelled" || event.type === "turn.failed") this.running = false;
  }

  get progress(): SubagentProgress {
    const messages = this.data.messages.map(message => ({ ...message, parts: message.parts.map(part =>
      part.type !== "dynamic-tool" || !this.partials.has(part.toolCallId)
        || part.state !== "input-streaming" && part.state !== "input-available" && !(part.state === "output-available" && part.partial === true) ? part
        : { ...part, state: "output-available" as const, partial: true as const, output: this.partials.get(part.toolCallId) }) }));
    const text = subagentText(messages);
    return {
      steps: subagentSteps(messages, !this.settled && this.running),
      events: this.count,
      settled: this.settled,
      ...(text === undefined ? {} : { text })
    };
  }
}

const IDLE_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 8_000;

/**
 * Follows a child stream until it settles or the caller aborts, calling
 * `onProgress` after every batch of events. Eve closes an idle stream after a
 * few seconds, so the read reconnects from where it left off, with a backoff
 * that stays short while the child is expected to keep talking.
 */
export async function followSubagentStream(options: {
  path: string;
  token: SessionToken;
  signal: AbortSignal;
  onProgress: (progress: SubagentProgress) => void;
  fetcher?: typeof fetch;
}): Promise<void> {
  const fetcher = options.fetcher ?? fetch;
  const reducer = new SubagentProgressReducer();
  const stream = new SubagentStreamReader();
  let backoff = IDLE_RECONNECT_MS;
  let reconnecting = false;
  let tailIndex: number | undefined;
  const progress = (): SubagentProgress => ({
    ...(stream.progress ?? reducer.progress),
    events: stream.cursor,
    caughtUp: tailIndex !== undefined && stream.cursor > tailIndex
  });

  while (!options.signal.aborted && !progress().settled) {
    const separator = options.path.includes("?") ? "&" : "?";
    let read = 0;
    try {
      const response = await fetchSessionStream(options.token, `${options.path}${separator}${tailIndex === undefined ? "includeTailIndex=1&" : ""}startIndex=${stream.cursor}`, {
        headers: { accept: "application/x-ndjson" },
        signal: options.signal
      }, fetcher);
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        options.onProgress({ ...progress(), settled: true, unavailable: true });
        return;
      }
      if (!response.ok || response.body === null) throw new Error(`child stream answered ${response.status}`);
      tailIndex ??= Number(response.headers.get("x-eve-stream-tail-index") ?? -1);
      if (reconnecting) {
        reconnecting = false;
        options.onProgress({ ...progress(), reconnecting: false });
      }
      const eventsRead = await readNdjson(response.body, stream, (event) => {
        reducer.push(event);
        read += 1;
      }, () => options.onProgress(progress()), options.signal);
      read = eventsRead;
    } catch (cause) {
      if (options.signal.aborted) return;
      if (cause instanceof SyntaxError) throw cause;
      if (cause instanceof SessionExpiredError) {
        options.onProgress({ ...progress(), settled: true, unavailable: true });
        return;
      }
      void cause;
      reconnecting = true;
      options.onProgress({ ...progress(), reconnecting: true });
    }
    if (options.signal.aborted || progress().settled) break;
    backoff = read > 0 ? IDLE_RECONNECT_MS : Math.min(backoff * 2, MAX_RECONNECT_MS);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, backoff);
      options.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
  options.onProgress({ ...progress(), reconnecting: false });
}

/** Resolve several calls from one authorized parent-stream read. */
export async function findSubagentCalls(options: {
  sessionId: string;
  callIds: readonly string[];
  token: SessionToken;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<ReadonlyMap<string, SubagentCall>> {
  const wanted = new Set(options.callIds);
  const found = new Map<string, SubagentCall>();
  if (wanted.size === 0) return found;
  let response: Response;
  try {
    response = await fetchSessionStream(options.token, `/eve/v1/session/${encodeURIComponent(options.sessionId)}/stream?startIndex=0`, {
      headers: { accept: "application/x-ndjson" },
      signal: options.signal
    }, options.fetcher);
  } catch (cause) {
    if (cause instanceof SessionExpiredError) return found;
    throw cause;
  }
  if (!response.ok || response.body === null) return found;
  const done = new AbortController();
  const stop = () => done.abort();
  options.signal.addEventListener("abort", stop, { once: true });
  const index = new SubagentCallIndex();
  try {
    await readNdjson(response.body, new SubagentStreamReader(), (event) => {
      const call = index.observe(event);
      if (call === undefined || !wanted.has(call.callId)) return;
      found.set(call.callId, call);
      if (found.size === wanted.size) done.abort();
    }, () => undefined, done.signal);
  } catch (cause) {
    if (!done.signal.aborted) throw cause;
  } finally {
    options.signal.removeEventListener("abort", stop);
  }
  return found;
}

/**
 * Finds one call's child stream by reading the parent session's own stream.
 * A settled chat opens on a cursor without its event body, so the
 * `agent.started` announcement is not in memory; this reads it back only
 * when someone expands that row.
 */
export async function findSubagentCall(options: {
  sessionId: string;
  callId: string;
  token: SessionToken;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<SubagentCall | undefined> {
  return (await findSubagentCalls({ ...options, callIds: [options.callId] })).get(options.callId);
}

export class SubagentStreamReader {
  readonly #conversation = new Conversation();
  readonly #reader = createEventReader();
  #native = false;
  cursor = 0;

  get progress(): SubagentProgress | undefined {
    if (!this.#native) return undefined;
    const state = this.#conversation.state;
    const view = this.#conversation.view;
    const latest = view.session.latestTurnId;
    const settled = view.session.status === "ended" || latest !== undefined && view.turns[latest]?.status === "settled";
    const messages = nativeTranscriptMessages(state);
    const text = subagentText(messages);
    return { steps: subagentSteps(messages, !settled && activeTurn(state.view) !== undefined),
      events: this.cursor, settled, ...(text === undefined ? {} : { text }) };
  }

  read(record: ReadRecord): readonly MessageStreamEvent[] {
    switch (record.kind) {
      case "transport":
        if (record.record.$eve === "position") this.cursor = Math.max(this.cursor, record.record.next);
        return [];
      case "unknown-transport": return [];
      case "invalid": {
        const value = record.value;
        if (typeof value !== "object" || value === null || !("type" in value) || typeof value.type !== "string") {
          throw new SyntaxError("Invalid child stream record.");
        }
        this.cursor += 1;
        return [value as MessageStreamEvent];
      }
      case "commit":
      case "progress": {
        this.#native = true;
        const events = this.#reader.read(record.line, this.cursor++);
        for (const event of events) this.#conversation.observe(event);
        this.#conversation.advancePosition(this.cursor);
        return events.flatMap(event => nativeChatEvents(this.#conversation.state, event));
      }
    }
  }
}

export async function readNdjson(
  body: ReadableStream<Uint8Array>,
  stream: SubagentStreamReader,
  onEvent: (event: MessageStreamEvent) => void,
  onBatch: () => void,
  signal: AbortSignal
): Promise<number> {
  const from = stream.cursor;
  let batch: ReturnType<typeof setTimeout> | undefined;
  try {
    for await (const record of readNdjsonStream(body, { signal })) {
      for (const event of stream.read(record)) onEvent(event);
      batch ??= setTimeout(() => { batch = undefined; onBatch(); }, 0);
    }
  } finally {
    clearTimeout(batch);
    onBatch();
  }
  return stream.cursor - from;
}
