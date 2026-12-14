import type { ChatRequestTiming } from "./native-execution";
import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";
import { isRuntimeAuthoredMessage } from "../../../agent/lib/message-provenance.ts";
import { consoleReplay } from "./session-replay";
import { reportChatExperience } from "./console-api";
import { chatTraceId, type ChatTraceRecord } from "../../../agent/lib/chat-trace-contract";
import type { ChatTraceReporter } from "./chat-trace";

/**
 * What the person saw, measured in the browser and sent to PostHog through
 * the console's own API so the event is stamped with the verified org and
 * person rather than anything the page claims about itself.
 *
 * `chat_turn` (runtime) says how long the reply took to produce; these say how
 * long it took to reach the browser, its first visible text paint opportunity,
 * and what the person did while waiting. Legacy `first_text_seen` times event
 * arrival; it is not a paint measurement.
 */
export type ChatExperienceKind =
  | "attachments_ready"
  | "send_dispatched"
  | "response_accepted"
  | "receipt_received"
  | "first_text_event"
  | "first_text_painted"
  | "first_text_seen"
  | "reply_seen"
  | "cancelled_while_waiting"
  | "resent_while_waiting"
  | "tab_hidden_while_waiting"
  | "reconnecting"
  | "error_shown"
  | "trace";

export interface ChatExperienceEvent {
  readonly kind: ChatExperienceKind;
  trace?: ChatTraceRecord;
  /** Legacy dispatch-to-event timing, retained for existing dashboards. */
  readonly sinceSendMs?: number;
  readonly sinceSubmitMs?: number;
  readonly sinceDispatchMs?: number;
  readonly deliveryId?: string;
  readonly route?: "send" | "queue" | "steer";
  readonly sendType?: "first" | "follow_up";
  readonly attachmentType?: "none" | "image" | "pdf" | "file" | "mixed";
  readonly turnId?: string;
  /** A short stable code, never a message. */
  readonly code?: string;
  readonly replaySessionId?: string;
}

export interface ChatSubmitTiming {
  readonly submittedAt: number;
  paintExcluded: boolean;
}

export interface ChatSubmissionTiming {
  readonly deliveryId: string;
  readonly queueId?: string;
  /** Monotonic browser clock, captured before asynchronous file conversion. */
  readonly submittedAt?: number;
  readonly paintExcluded?: boolean;
  readonly route: NonNullable<ChatExperienceEvent["route"]>;
  readonly sendType: NonNullable<ChatExperienceEvent["sendType"]>;
  readonly attachmentType: NonNullable<ChatExperienceEvent["attachmentType"]>;
}

interface DeliveryTiming extends ChatSubmissionTiming {
  dispatchedAt?: number;
  turnId?: string;
  accepted: boolean;
  painted?: boolean;
  textArrived: boolean;
  paintExcluded: boolean;
}

export const CHAT_EXPERIENCE_MAX_BATCH = 20;

const sendBody = (sessionId: string, events: readonly ChatExperienceEvent[]): void => {
  // Beacons cannot carry a bearer token and can lose auth during Clerk's
  // cookie handoff. Keep delivery detached and allow in-flight unload delivery.
  void reportChatExperience(sessionId, events).catch(() => undefined);
};

/**
 * One per mounted workspace. Events wait until the chat has a session id (a
 * draft's first send mints one) and go out in small batches; nothing here
 * throws, blocks or retries.
 */
export class ChatExperienceReporter {
  trace?: ChatTraceReporter;
  private sessionId: string | undefined;
  private queue: ChatExperienceEvent[] = [];
  private sendStartedAt: number | undefined;
  private firstTextSeen = false;
  private turnId: string | undefined;
  private runtimeAuthoredTurnIds = new Set<string>();
  private deliveries = new Map<string, DeliveryTiming>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    sessionId: string | undefined,
    private readonly transport: (sessionId: string, events: readonly ChatExperienceEvent[]) => void = sendBody,
    private readonly now: () => number = () => performance.now()
  ) {
    this.sessionId = sessionId;
  }

  /** The chat now has (or changed) its session id; queued events can leave. */
  identify(sessionId: string): void {
    this.sessionId = sessionId;
    this.scheduleFlush();
  }

  /** True while a send has gone out and no reply text has come back yet. */
  get waiting(): boolean {
    return this.sendStartedAt !== undefined && !this.firstTextSeen;
  }

  sendStarted(options: { resent?: boolean } = {}): void {
    if (this.waiting || options.resent === true) this.record({ kind: "resent_while_waiting" });
    this.sendStartedAt = this.now();
    this.firstTextSeen = false;
    this.turnId = undefined;
  }

  submissionStarted(submission: ChatSubmissionTiming): void {
    this.trace?.record("delivery", { reason: submission.route, delivery_id: submission.deliveryId,
      ...(submission.queueId === undefined ? {} : { queue_id: submission.queueId }), status: "started" });
    if (this.deliveries.size >= CHAT_EXPERIENCE_MAX_BATCH) {
      this.deliveries.delete(this.deliveries.keys().next().value!);
    }
    this.deliveries.set(submission.deliveryId, {
      ...submission, accepted: false, textArrived: false,
      paintExcluded: submission.paintExcluded === true || typeof document !== "undefined" && document.visibilityState !== "visible"
    });
  }

  attachmentsReady(deliveryId: string): void {
    const delivery = this.deliveries.get(deliveryId);
    if (delivery) this.recordDelivery("attachments_ready", delivery);
  }

  dispatched(deliveryId: string): void {
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery || delivery.dispatchedAt !== undefined) return;
    delivery.dispatchedAt = this.now();
    this.recordDelivery("send_dispatched", delivery);
  }

  responseAccepted(deliveryId: string): void {
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery || delivery.accepted || delivery.dispatchedAt === undefined) return;
    delivery.accepted = true;
    this.recordDelivery("response_accepted", delivery);
    if (delivery.painted) this.deliveries.delete(deliveryId);
  }

  requestTiming(deliveryId: string, timing: ChatRequestTiming): void {
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery || delivery.dispatchedAt === undefined) return;
    this.trace?.record("delivery", {
      delivery_id: deliveryId,
      milestone: timing.phase === "auth" ? "request_auth" : "request_fetch",
      duration_ms: Math.round(Math.max(0, timing.durationMs)),
      elapsed_ms: Math.round(Math.max(0, this.now() - delivery.dispatchedAt)),
      ...(chatTraceId(timing.requestId) ? { request_id: timing.requestId } : {}),
      reason: timing.outcome === "failed" || (timing.httpStatus ?? 0) >= 400 ? "failed" : "completed",
      ...(timing.httpStatus === undefined ? {} : { http_status: timing.httpStatus })
    });
  }

  /** Only an exact delivery receipt may claim a turn. */
  bindTurn(deliveryId: string, turnId: string): void {
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery || delivery.dispatchedAt === undefined || delivery.turnId !== undefined) return;
    delivery.turnId = turnId;
    this.recordDelivery("receipt_received", delivery);
  }

  needsTextPaint(turnId: string): boolean {
    for (const delivery of this.deliveries.values()) {
      if (delivery.turnId === turnId && !delivery.paintExcluded && !delivery.painted) return true;
    }
    return false;
  }

  textPainted(turnId: string): void {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    for (const delivery of this.deliveries.values()) {
      if (delivery.turnId !== turnId || delivery.paintExcluded || delivery.painted || !delivery.textArrived) continue;
      this.recordDelivery("first_text_painted", delivery);
      delivery.painted = true;
      if (delivery.accepted) this.deliveries.delete(delivery.deliveryId);
    }
  }

  deliveryFailed(deliveryId: string): void {
    this.trace?.record("delivery", { reason: "failed", delivery_id: deliveryId, accepted: this.deliveries.get(deliveryId)?.accepted === true });
    // UI cleanup can miss one folded receipt. Exact server acceptance keeps
    // its timer alive until paint, cancellation, failure or mount cleanup.
    if (this.deliveries.get(deliveryId)?.accepted || this.deliveries.get(deliveryId)?.turnId !== undefined) return;
    this.deliveries.delete(deliveryId);
  }

  /** Browser timing cannot be reconstructed from durable history after remount. */
  resetDeliveries(): void {
    this.deliveries.clear();
  }

  /** Feed every live stream event; the reporter picks the ones that matter. */
  observe(event: MessageStreamEvent): void {
    if (event.type === "session.failed") this.resetDeliveries();
    if (event.type === "message.received" && isRuntimeAuthoredMessage(event.data)) {
      this.runtimeAuthoredTurnIds.add(event.data.turnId);
      return;
    }
    if (event.type === "message.received") {
      for (const deliveryId of event.meta?.deliveryIds ?? []) {
        this.bindTurn(deliveryId, event.data.turnId);
      }
    }
    if (
      (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.cancelled")
      && this.runtimeAuthoredTurnIds.delete(event.data.turnId)
    ) return;
    if (event.type === "message.appended" && !this.runtimeAuthoredTurnIds.has(event.data.turnId)) {
      for (const delivery of this.deliveries.values()) {
        if (delivery.turnId !== event.data.turnId || delivery.textArrived) continue;
        if (event.data.messageDelta.trim().length === 0) continue;
        delivery.textArrived = true;
        this.recordDelivery("first_text_event", delivery);
      }
    }
    if (event.type === "turn.failed" || event.type === "turn.cancelled") {
      for (const delivery of this.deliveries.values()) {
        if (delivery.turnId === event.data.turnId) delivery.paintExcluded = true;
      }
    }
    if (this.sendStartedAt === undefined) return;
    switch (event.type) {
      case "message.received":
        if (this.turnId === undefined) this.turnId = event.data.turnId;
        return;
      case "message.appended":
        if (this.runtimeAuthoredTurnIds.has(event.data.turnId)) return;
        if (!this.firstTextSeen && event.data.messageDelta.length > 0 && this.ownTurn(event.data.turnId)) {
          this.firstTextSeen = true;
          this.record({ kind: "first_text_seen" });
        }
        return;
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled":
        if (!this.ownTurn(event.data.turnId)) return;
        this.record({ kind: "reply_seen", code: event.type.slice("turn.".length) });
        this.sendStartedAt = undefined;
        return;
      default:
        return;
    }
  }

  cancelled(): void {
    this.trace?.record("delivery", { reason: "cancel" });
    if (this.waiting) this.record({ kind: "cancelled_while_waiting" });
    for (const delivery of this.deliveries.values()) delivery.paintExcluded = true;
  }

  tabHidden(): void {
    if (this.waiting) this.record({ kind: "tab_hidden_while_waiting" });
    for (const delivery of this.deliveries.values()) delivery.paintExcluded = true;
  }

  reconnecting(): void {
    this.trace?.record("stream", { reason: "reconnect" });
    this.record({ kind: "reconnecting" });
  }

  errorShown(code: string): void {
    this.trace?.record("lifecycle", { reason: "error" });
    this.record({ kind: "error_shown", code: code.slice(0, 64) });
  }

  /** Sends whatever is queued now, for unmount and page hide. */
  flush(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.sessionId === undefined || this.queue.length === 0) return;
    const events = this.queue;
    this.queue = [];
    this.transport(this.sessionId, events);
  }

  private ownTurn(turnId: string): boolean {
    return this.turnId === undefined || this.turnId === turnId;
  }

  private record(event: ChatExperienceEvent): void {
    const stamped: ChatExperienceEvent = {
      ...event,
      ...(this.sendStartedAt === undefined ? {} : { sinceSendMs: Math.max(0, this.now() - this.sendStartedAt) }),
      ...(this.turnId === undefined ? {} : { turnId: this.turnId })
    };
    this.enqueue(stamped);
  }

  private recordDelivery(kind: ChatExperienceKind, delivery: DeliveryTiming): void {
    this.trace?.record("delivery", { reason: kind === "response_accepted" ? "accepted" : kind === "first_text_painted" ? "completed" : "update",
      delivery_id: delivery.deliveryId, ...(delivery.turnId ? { turn_id: delivery.turnId } : {}), milestone: kind });
    const recordedAt = this.now();
    this.enqueue({
      kind, deliveryId: delivery.deliveryId, route: delivery.route,
      sendType: delivery.sendType, attachmentType: delivery.attachmentType,
      ...(delivery.submittedAt === undefined ? {} : { sinceSubmitMs: Math.max(0, recordedAt - delivery.submittedAt) }),
      ...(delivery.dispatchedAt === undefined ? {} : { sinceDispatchMs: Math.max(0, recordedAt - delivery.dispatchedAt) }),
      ...(delivery.turnId === undefined ? {} : { turnId: delivery.turnId })
    });
  }

  private enqueue(event: ChatExperienceEvent): void {
    const replaySessionId = consoleReplay.sessionId();
    const stamped = { ...event, ...(replaySessionId ? { replaySessionId } : {}) };
    if (this.queue.length >= CHAT_EXPERIENCE_MAX_BATCH) this.queue.shift();
    this.queue.push(stamped);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.sessionId === undefined || this.flushTimer !== undefined || this.queue.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, 2_000);
  }
}
