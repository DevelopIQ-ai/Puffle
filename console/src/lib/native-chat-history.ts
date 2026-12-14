import type { ClientSession, ConversationState, SessionStreamEvent } from "eve/client";
import { Conversation } from "../../node_modules/eve/dist/src/client/conversation.js";
import { nativeChatEvents } from "./native-chat-events";
import type { TranscriptEvent } from "./transcript-events";
type SessionStreamOptions = NonNullable<Parameters<ClientSession["stream"]>[0]>;

export interface NativeHistoryCommit {
  readonly events: readonly TranscriptEvent[];
  readonly cursor: number;
  readonly state: ConversationState;
}

/** Read-only projection. Only complete native commits become display events or continuation seeds. */
export class NativeChatHistory {
  readonly #conversation = new Conversation();
  readonly #session: ClientSession;
  #events: readonly SessionStreamEvent[];

  constructor(session: ClientSession, events: readonly SessionStreamEvent[] = []) {
    this.#session = session;
    this.#events = events;
    for (const event of events) this.#conversation.observe(event);
    this.#conversation.discardUncommitted();
    if (events.length === 0) this.#conversation.advancePosition(session.state.streamIndex);
  }

  get nativeEvents(): readonly SessionStreamEvent[] { return this.#events; }
  get state(): ConversationState { return this.#conversation.state; }
  get cursor(): number { return this.#conversation.view.position; }
  get closed(): boolean { return this.#conversation.view.session.status === "ended"; }

  replay(events: readonly SessionStreamEvent[], cursor: number): readonly TranscriptEvent[] {
    const projected: TranscriptEvent[] = [];
    const pending: SessionStreamEvent[] = [];
    const committed: SessionStreamEvent[] = [];
    for (const event of events) {
      if (this.#conversation.observe(event)) pending.push(event);
      if (event.meta.endOfLine === false) continue;
      const line = pending.splice(0);
      committed.push(...line);
      const state = this.state;
      for (const value of line) projected.push(...nativeChatEvents(state, value, this.#session.id));
    }
    this.#conversation.discardUncommitted();
    this.#conversation.advancePosition(cursor);
    const last = committed.at(-1);
    if (last !== undefined) committed[committed.length - 1] = { ...last, meta: { ...last.meta, next: cursor } };
    this.#events = [...this.#events, ...committed];
    return projected;
  }

  async *read(options: SessionStreamOptions = {}): AsyncGenerator<NativeHistoryCommit> {
    const stop = new AbortController();
    const signal = options.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, options.signal]);
    const from = options.startIndex ?? this.cursor;
    const pending: { readonly event: SessionStreamEvent; readonly observedAt: string }[] = [];
    try {
      for await (const event of this.#session.stream({ ...options, maxBytes: options.maxBytes ?? 32 * 1024 * 1024,
        maxLines: options.maxLines ?? 100_000, signal, startIndex: this.cursor })) {
        if (this.#conversation.observe(event)) pending.push({ event, observedAt: new Date().toISOString() });
        if (event.meta.endOfLine === false) continue;
        const committed = pending.splice(0);
        this.#events = [...this.#events, ...committed.map(value => value.event)];
        const state = this.state;
        yield { cursor: this.cursor, state, events: committed.flatMap(value => value.event.meta.position.line < from ? []
          : nativeChatEvents(state, value.event, this.#session.id, value.observedAt)) };
      }
      signal.throwIfAborted();
      const cursor = this.#session.state.streamIndex;
      if (cursor > this.cursor) {
        this.#conversation.advancePosition(cursor);
        const last = this.#events.at(-1);
        if (last !== undefined) this.#events = [...this.#events.slice(0, -1),
          { ...last, meta: { ...last.meta, next: cursor } }];
        yield { cursor: this.cursor, state: this.state, events: [] };
      }
    } finally {
      stop.abort();
      this.#conversation.discardUncommitted();
    }
  }
}
