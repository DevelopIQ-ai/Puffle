import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";
import type { TranscriptMessage as EveMessage } from "./transcript-message";
import { createContext } from "react";
import { CHAT_TRACE_MAX_ROWS, CHAT_TRACE_EVENT_TYPES, chatTraceCards, chatTraceId, type ChatTraceFields, type ChatTracePhase, type ChatTraceReason, type ChatTraceRow, type ChatTraceSource } from "../../../agent/lib/chat-trace-contract";
import { messageDeliveryIds, messageSources } from "./eve-chat";
import { transcriptMessageSequence, transcriptMessageSessionId } from "./historical-transcript";
import { reportChatExperience } from "./console-api";
import { consoleReplay } from "./session-replay";
import type { ChatExperienceEvent } from "./chat-experience";

/** Structural tail only. Text, URLs, tool arguments/results and typed card values never enter it. */
export function traceMessageRows(messages: readonly EveMessage[], origin?: (message: EveMessage) => ChatTraceSource): ChatTraceRow[] {
  return messages.slice(-CHAT_TRACE_MAX_ROWS).flatMap(message => {
    if (!chatTraceId(message.id)) return [];
    const cards = message.parts.flatMap(part => part.type === "dynamic-tool" && chatTraceId(part.toolCallId)
      ? [{ id: part.toolCallId, state: part.state }] : []).slice(-12);
    const deliveryIds = messageDeliveryIds(message).filter(chatTraceId).slice(-12);
    const sessionId = transcriptMessageSessionId(message);
    return [{ id: message.id, role: message.role, parts: message.parts.length, sources: messageSources(message).length,
      text_chars: message.parts.reduce((total, part) => total + (part.type === "text" ? part.text.length : 0), 0),
      ...(chatTraceId(message.metadata?.turnId) ? { turn_id: message.metadata.turnId } : {}),
      ...(deliveryIds.length ? { delivery_ids: deliveryIds } : {}),
      ...(chatTraceId(sessionId) ? { source_session_id: sessionId } : {}),
      ...(transcriptMessageSequence(message) === undefined ? {} : { turn_sequence: transcriptMessageSequence(message) }),
      ...(origin ? { source: origin(message) } : {}), ...(cards.length ? { cards } : {}) }];
  });
}

/** Growing text is checkpointed, not exported per token. */
export const traceRowsKey = (rows: readonly ChatTraceRow[]) => rows.map(({ text_chars: _length, ...structure }) => structure);
export { CHAT_TRACE_MAX_ROWS } from "../../../agent/lib/chat-trace-contract";

function sameTraceScope(before: ChatTraceRow, after: ChatTraceRow): boolean {
  return before.role === after.role && !(before.source_session_id !== undefined
    && after.source_session_id !== undefined && before.source_session_id !== after.source_session_id);
}

/**
 * Eve's delivery ids accumulate over a turn, so a steer carries the ids of the
 * messages before it in its turn. Each message's own delivery is its last id.
 */
function sameTraceDelivery(before: ChatTraceRow, after: ChatTraceRow): boolean {
  const own = before.delivery_ids?.at(-1);
  return before.role === "user" && sameTraceScope(before, after) && own !== undefined && own === after.delivery_ids?.at(-1);
}

/** Pair only one-to-one identities; ambiguous aliases remain visible as losses. */
function matchTraceRows(before: readonly ChatTraceRow[], after: readonly ChatTraceRow[]): Map<number, number> {
  const matches = new Map<number, number>();
  const used = new Set<number>();
  for (let index = 0; index < before.length; index++) {
    const prior = before[index]!;
    const candidates = after.flatMap((row, next) => !used.has(next) && row.id === prior.id && sameTraceScope(prior, row)
      && (!(prior.delivery_ids?.length && row.delivery_ids?.length) || sameTraceDelivery(prior, row)) ? [next] : []);
    if (candidates.length !== 1) continue;
    matches.set(index, candidates[0]!);
    used.add(candidates[0]!);
  }
  for (let index = 0; index < before.length; index++) {
    if (matches.has(index)) continue;
    const prior = before[index]!;
    const candidates = after.flatMap((row, next) => !used.has(next) && sameTraceDelivery(prior, row) ? [next] : []);
    if (candidates.length !== 1) continue;
    const next = candidates[0]!;
    if (before.filter((row, previous) => !matches.has(previous) && sameTraceDelivery(row, after[next]!)).length !== 1) continue;
    matches.set(index, next);
    used.add(next);
  }
  return matches;
}

function tabIdentity(): string {
  try {
    const key = "puffle:chat-trace-tab";
    const stored = sessionStorage.getItem(key);
    if (stored && /^[a-f0-9-]{36}$/i.test(stored)) return stored;
    const id = crypto.randomUUID();
    sessionStorage.setItem(key, id);
    return id;
  } catch { return crypto.randomUUID(); }
}

const MAX_QUEUE = 20;
const FLUSH_MS = 5_000;
const MAX_RECORD_BYTES = 24_000;
const MAX_BATCH_BYTES = 48_000;
// Next replaces this at build time; standalone browser harnesses have no process global.
const FRONTEND_COMMIT = (() => {
  try { return process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT ?? "local"; }
  catch { return "local"; }
})();
const wireBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
export const ChatTraceContext = createContext<ChatTraceReporter | null>(null);
type Transport = (sessionId: string, events: readonly ChatExperienceEvent[]) => Promise<{ accepted: number }>;

/** Independent of replay/React crashes. Telemetry never owns a chat operation or retries a write. */
export class ChatTraceReporter {
  readonly mountId = crypto.randomUUID();
  private readonly startedAt = performance.now();
  private readonly tabId = tabIdentity();
  private sequence = 0;
  private dropped = 0;
  private failures = 0;
  private unaccepted = 0;
  private acknowledged = 0;
  private queue: ChatExperienceEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private previous?: { rows: readonly ChatTraceRow[]; fields: ChatTraceFields; key: string };
  private streamCount = 0;
  private lastStreamSequence?: number;
  private streamTurn?: string;
  private lastStreamAt = 0;

  constructor(private sessionId?: string, private readonly transport: Transport = reportChatExperience) {}
  matches(sessionId: string): boolean { return this.sessionId === sessionId; }
  heartbeat(): void {
    if (this.previous?.fields.running || this.failures > 0 || this.unaccepted > 0) {
      this.record("health", { reason: "snapshot", running: this.previous?.fields.running, event_count: this.streamCount,
        ...(this.lastStreamSequence === undefined ? {} : { event_sequence: this.lastStreamSequence }) });
    }
  }

  identify(id: string): void {
    if (this.sessionId !== undefined && this.sessionId !== id) {
      void this.flush();
      this.previous = undefined;
      this.lastStreamSequence = undefined;
      this.streamTurn = undefined;
      this.lastStreamAt = 0;
    }
    this.sessionId = id;
    this.schedule();
  }

  record(phase: ChatTracePhase, fields: ChatTraceFields = {}): void {
    const replaySessionId = consoleReplay.sessionId();
    const event: ChatExperienceEvent = { kind: "trace", trace: { ...fields, phase,
      frontend_commit: FRONTEND_COMMIT,
      mount_id: this.mountId, tab_id: this.tabId, elapsed_ms: Math.max(0, Math.round(performance.now() - this.startedAt)), trace_sequence: ++this.sequence, recorded_at_ms: Date.now(),
      dropped_events: this.dropped, transport_failures: this.failures, unaccepted_events: this.unaccepted, last_ack_sequence: this.acknowledged },
      ...(replaySessionId ? { replaySessionId } : {}) };
    // Keep even a busy card-heavy snapshot below fetch keepalive's shared body budget.
    while (wireBytes(event) > MAX_RECORD_BYTES && ((event.trace?.before?.length ?? 0) + (event.trace?.after?.length ?? 0) > 0)) {
      const current = event.trace!;
      event.trace = { ...current, before: current.before?.slice(1), after: current.after?.slice(1), truncated: true,
        rows_omitted: (current.rows_omitted ?? 0) + 1 };
    }
    if (this.queue.length === MAX_QUEUE) { this.queue.shift(); this.dropped++; event.trace = { ...event.trace!, dropped_events: this.dropped }; }
    this.queue.push(event);
    this.schedule();
  }

  reconcile(rows: readonly ChatTraceRow[], fields: ChatTraceFields): void {
    // A token moves the stream cursor, not message structure. Checkpoint it on
    // structural changes instead of shipping two full snapshots for every token.
    const { stream_index: _cursor, ...structuralFields } = fields;
    const key = JSON.stringify([traceRowsKey(rows), structuralFields]);
    const previous = this.previous;
    const before = previous?.rows ?? [];
    const matches = matchTraceRows(before, rows);
    const afterById = new Map(rows.map(row => [row.id, row]));
    const textRegressed = [...matches].some(([priorIndex, nextIndex]) => {
      const prior = before[priorIndex]!;
      const next = rows[nextIndex]!;
      return prior.text_chars !== undefined && next.text_chars !== undefined && next.text_chars < prior.text_chars;
    });
    if (previous?.key === key && !textRegressed) { this.previous = { rows, fields, key }; return; }
    const data = { ...fields, before, after: rows, before_count: before.length, after_count: rows.length };
    this.record("reconcile", { ...data, reason: previous === undefined ? "initial" : previous.fields.source !== fields.source ? "source_changed" : "update" });
    if (rows.length !== afterById.size || rows.some((row, index) => rows.slice(index + 1).some(next => sameTraceDelivery(row, next)))) {
      this.record("anomaly", { ...data, reason: "duplicate_message" });
    }
    if (previous) {
      const sharedOrder = [...matches].sort(([a], [b]) => a - b).map(([, index]) => index);
      const anomalies: ChatTraceReason[] = [];
      if (sharedOrder.some((index, previous) => previous > 0 && index < sharedOrder[previous - 1]!)) anomalies.push("order_changed");
      // Tail eviction and explicit older-page changes are visible but not incidents.
      if (fields.truncated !== true && previous.fields.truncated !== true && matches.size < before.length) anomalies.push("message_removed");
      if ([...matches].some(([prior, next]) => rows[next]!.parts < before[prior]!.parts || rows[next]!.sources < before[prior]!.sources)) anomalies.push("parts_removed");
      if (textRegressed) anomalies.push("text_regressed");
      for (const reason of anomalies) this.record("anomaly", { ...data, reason });
    }
    this.previous = { rows, fields, key };
  }

  observe(event: MessageStreamEvent): void {
    if (!("data" in event) || !CHAT_TRACE_EVENT_TYPES.includes(event.type)) return;
    this.streamCount++;
    const data = event.data as { sequence?: number; turnId?: string };
    const sequence = data.sequence;
    // Eve sequence identifies a run, not a contiguous event index. Never call a skipped run a lost event.
    if (sequence !== undefined && this.lastStreamSequence !== undefined && sequence < this.lastStreamSequence) {
      this.record("stream", { reason: "sequence_regressed", event_sequence: sequence, event_type: event.type });
    }
    if (sequence !== undefined) this.lastStreamSequence = sequence;
    if (chatTraceId(data.turnId)) this.streamTurn = data.turnId;
    if (event.type === "message.appended" && Date.now() - this.lastStreamAt < FLUSH_MS) return;
    this.lastStreamAt = Date.now();
    this.record("stream", { event_type: event.type, event_count: this.streamCount,
      ...(chatTraceId(event.meta?.id) ? { event_id: event.meta.id } : {}),
      ...(this.streamTurn ? { turn_id: this.streamTurn } : {}),
      ...(sequence === undefined ? {} : { event_sequence: sequence }),
      terminal: ["turn.completed", "turn.failed", "turn.cancelled", "session.completed", "session.failed", "session.waiting"].includes(event.type) });
    if (event.type.startsWith("input.") || event.type.startsWith("approval.") || event.type.startsWith("authorization.")) {
      for (const card of chatTraceCards(event.type, event.data)) this.record("card", { ...card, event_type: event.type, ...(this.streamTurn ? { turn_id: this.streamTurn } : {}) });
    }
  }

  async flush(): Promise<void> {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.sessionId === undefined || this.queue.length === 0) return;
    const events = this.queue;
    this.queue = [];
    const sessionId = this.sessionId;
    let batch: ChatExperienceEvent[] = [];
    const send = async () => {
      const sending = batch;
      batch = [];
      try {
        const receipt = await this.transport(sessionId, sending);
        const accepted = Number.isSafeInteger(receipt?.accepted) ? Math.min(sending.length, Math.max(0, receipt.accepted)) : 0;
        if (accepted === sending.length) this.acknowledged = Math.max(this.acknowledged, sending.at(-1)?.trace?.trace_sequence ?? 0);
        else this.unaccepted += sending.length - accepted;
      } catch { this.failures++; this.unaccepted += sending.length; }
    };
    for (const event of events) {
      if (batch.length && wireBytes({ events: [...batch, event] }) > MAX_BATCH_BYTES) await send();
      batch.push(event);
    }
    if (batch.length) await send();
  }

  private schedule(): void {
    if (this.sessionId === undefined || this.timer !== undefined || this.queue.length === 0) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, FLUSH_MS);
    this.timer.unref?.();
  }
}
