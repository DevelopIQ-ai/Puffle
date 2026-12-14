import { SessionStore, type ClientSessionState, type ConversationState, type MessageContent,
  type PrepareSend, type RespondTurnOptions, type SendTurnOptions, type SessionStoreInit, type SessionStoreSnapshot, type SessionStreamEvent } from "eve/client";
import type { TranscriptAnswer, TranscriptMessageData } from "./transcript-message";
import type { TranscriptEvent } from "./transcript-events";
import { nativeTranscriptMessages } from "./native-transcript";
import { nativeChatEvents } from "./native-chat-events";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { InputResponseRejectedError } from "./input-response-error";

const VIEW_PUBLISH_INTERVAL_MS = 16;

export interface ChatRequestTiming {
  readonly phase: "auth" | "fetch";
  readonly durationMs: number;
  readonly outcome: "completed" | "failed";
  readonly httpStatus?: number;
  readonly requestId?: string;
}

export interface ChatSendOptions extends SendTurnOptions {
  readonly onRequestTiming?: (timing: ChatRequestTiming) => void;
  readonly onAcceptedDeliveryId?: (deliveryId: string) => void;
}

export interface ExecutionSnapshot {
  readonly data: TranscriptMessageData;
  readonly conversation: ConversationState & { readonly events: readonly SessionStreamEvent[] };
  readonly events: readonly TranscriptEvent[];
  readonly session: ClientSessionState | undefined;
  readonly status: "ready" | "submitted" | "streaming" | "error" | "resuming";
  readonly error: Error | undefined;
}

export interface NativeExecutionOptions extends Omit<SessionStoreInit, "initialEvents" | "prewarm"> {
  readonly initialEvents?: readonly TranscriptEvent[];
  readonly nativeEvents?: readonly SessionStreamEvent[];
  readonly prewarm?: boolean;
  readonly resume?: boolean;
  readonly prepareSend?: PrepareSend;
  readonly onEvent?: (event: TranscriptEvent) => void;
  readonly onFinish?: (snapshot: ExecutionSnapshot) => void;
  readonly onError?: (error: Error) => void;
  readonly onSessionChange?: (session: ClientSessionState | undefined) => void;
}

/** One native actor owns transport and recovery; app state here is display-only. */
export class NativeExecution {
  readonly #store: SessionStore;
  #options: NativeExecutionOptions;
  #native?: SessionStoreSnapshot;
  #snapshot?: ExecutionSnapshot;
  #events: readonly TranscriptEvent[] = [];
  #initialEvents: readonly TranscriptEvent[];
  #eventCount = 0;
  #observed = new WeakMap<SessionStreamEvent, string>();
  #callbacks: { readonly run: () => void; readonly cursor?: number; readonly event?: SessionStreamEvent }[] = [];
  #notified = { line: -1, index: -1 };
  #scheduled = false;
  #lifetime = 0;
  #submitting = 0;

  constructor(options: NativeExecutionOptions) {
    this.#options = options;
    this.#initialEvents = options.initialEvents ?? [];
    this.#store = new SessionStore({ ...options, prewarm: false, optimistic: false,
      initialEvents: options.nativeEvents, followWhile: options.followWhile ?? (() => false) });
    this.#store.subscribe(() => this.#schedule());
    this.#store.setCallbacks({
      prepareSend: input => this.#options.prepareSend?.(input) ?? input,
      onEvent: event => {
        this.#observed.set(event, new Date().toISOString());
        this.#callbacks.push({ event, cursor: event.meta.position.line + 1, run: () => {
          const snapshot = this.#store.snapshot;
          for (const projected of nativeChatEvents(snapshot, event, snapshot.session?.sessionId, this.#observed.get(event))) {
            this.#options.onEvent?.(projected);
          }
        } });
      },
      onFinish: () => {
        const snapshot = this.getSnapshot();
        this.#callbacks.push({ run: () => this.#options.onFinish?.(snapshot) });
      },
      onSessionChange: session => { this.#callbacks.push({ cursor: session?.streamIndex,
        run: () => this.#options.onSessionChange?.(session) }); },
      onError: error => { this.#callbacks.push({ run: () => this.#options.onError?.(error) }); }
    });
  }

  setOptions(options: NativeExecutionOptions): void { this.#options = options; }
  readonly subscribe = (listener: () => void) => {
    let pending: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = this.#store.subscribe(() => {
      if (pending !== undefined) return;
      pending = setTimeout(() => { pending = undefined; listener(); }, VIEW_PUBLISH_INTERVAL_MS);
    });
    return () => { clearTimeout(pending); unsubscribe(); };
  };
  readonly observe = () => this.#store.observe();
  readonly getSnapshot = (): ExecutionSnapshot => {
    const native = this.#store.snapshot;
    if (native === this.#native && this.#snapshot !== undefined) return this.#snapshot;
    if (native.events.length < this.#eventCount) { this.#events = []; this.#eventCount = 0; }
    const added = native.events.slice(this.#eventCount).flatMap(event =>
      nativeChatEvents(native, event, native.session?.sessionId, this.#observed.get(event)));
    if (added.length > 0) this.#events = [...this.#events, ...added];
    this.#eventCount = native.events.length;
    this.#native = native;
    return this.#snapshot = { data: { messages: nativeTranscriptMessages(native) }, conversation: native,
      events: native.events.length === 0 ? this.#initialEvents : this.#events, session: native.session,
      status: native.status === "idle" ? native.error === undefined ? "ready" : "error"
        : native.status === "resuming" ? "resuming" : this.#submitting > 0 ? "submitted" : "streaming", error: native.error };
  };

  readonly send = async (message: MessageContent, options: ChatSendOptions = {}) => {
    this.#submitting++;
    const lifetime = this.#lifetime;
    try {
      const delivery = await this.#store.send({ ...options, message });
      if (lifetime === this.#lifetime) options.onAcceptedDeliveryId?.(delivery.deliveryId);
      return delivery;
    } finally { this.#submitting--; this.#native = undefined; }
  };
  readonly respond = async (answers: readonly TranscriptAnswer[], options?: RespondTurnOptions) => {
    const delivery = await this.#store.send({ ...options,
      answers: answers.map(({ requestId, ...value }) => ({ interactionId: requestId, ...value })) });
    this.#store.follow(delivery);
    await new Promise<void>((resolve, reject) => {
      const signal = options?.signal;
      const finish = (error?: unknown) => {
        unsubscribe();
        signal?.removeEventListener("abort", check);
        if (error === undefined) resolve();
        else reject(error);
      };
      const check = () => {
        if (signal?.aborted) return finish(signal.reason);
        const snapshot = this.#store.snapshot;
        if (snapshot.session?.sessionId !== delivery.sessionId) {
          return finish(new Error("The chat changed before Puffle confirmed this answer."));
        }
        const tables = sessionTables(snapshot.view);
        const responses = Object.values(tables.responses).filter(response => response.deliveryId === delivery.deliveryId);
        if (answers.every(answer => responses.some(response => response.interactionId === answer.requestId && response.outcome !== undefined))) {
          return finish(responses.some(response => response.outcome !== "applied") ? new InputResponseRejectedError() : undefined);
        }
        const outcome = tables.deliveries[delivery.deliveryId]?.outcome;
        if (outcome === "refused" || outcome === "failed" || outcome === "ignored") return finish(new InputResponseRejectedError());
        // A settled delivery or an ended session brings no later response outcome, so the
        // questions decide: one still open, or closed without acceptance, was not answered.
        if (outcome !== undefined || tables.session.status === "ended") {
          const unanswered = answers.some(answer => {
            const question = tables.interactions[answer.requestId];
            return question !== undefined && (question.status !== "settled" || question.outcome !== "accepted");
          });
          return finish(unanswered ? new InputResponseRejectedError() : undefined);
        }
        if (snapshot.error !== undefined) finish(snapshot.error);
      };
      const unsubscribe = this.#store.subscribe(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });
    return delivery;
  };
  readonly cancel = () => this.#store.cancel();
  readonly follow = (receipt: Parameters<SessionStore["follow"]>[0]) => this.#store.follow(receipt);
  readonly resume = () => this.#store.resume();
  readonly prewarm = () => this.#store.prewarm();
  readonly reset = () => {
    this.#lifetime++; this.#callbacks = []; this.#events = []; this.#initialEvents = []; this.#eventCount = 0; this.#observed = new WeakMap();
    this.#notified = { line: -1, index: -1 };
    this.#native = undefined; this.#snapshot = undefined;
    this.#store.newSession();
  };

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    const lifetime = this.#lifetime;
    // Resume can defer publication past several commits. Flush only the published source coverage.
    queueMicrotask(() => {
      this.#scheduled = false;
      if (lifetime !== this.#lifetime) { if (this.#callbacks.length > 0) this.#schedule(); return; }
      const cursor = this.#store.snapshot.session?.streamIndex ?? 0;
      for (const callback of this.#callbacks.splice(0)) {
        if (lifetime !== this.#lifetime) break;
        if (callback.cursor !== undefined && callback.cursor > cursor) { this.#callbacks.push(callback); continue; }
        const position = callback.event?.meta.position;
        if (position !== undefined) {
          if (position.line < this.#notified.line || position.line === this.#notified.line && position.index <= this.#notified.index) continue;
          this.#notified = position;
        }
        callback.run();
      }
    });
  }
}

export type ExecutionAgent = ExecutionSnapshot & Pick<NativeExecution,
  "send" | "respond" | "cancel" | "follow" | "resume" | "prewarm" | "reset">;
