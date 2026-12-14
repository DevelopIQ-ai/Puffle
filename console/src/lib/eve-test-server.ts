import type { SessionEvent } from "eve/client";
import type { StoredLine, TransportRecord } from "../../node_modules/eve/dist/src/protocol/session-events/envelope.js";
import { linesOf } from "../../node_modules/eve/dist/src/protocol/session-lines.js";

/** Native HTTP fixture. Clients own admission, receipts, projection and lifecycle. */

export interface MockEvePost {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

export interface MockEveServer {
  /** Message-route POSTs received so far, in order. */
  readonly posts: MockEvePost[];
  /** Appends a native publication and broadcasts its durable physical lines. */
  readonly emit: (...events: SessionEvent[]) => void;
  /** Sends uncounted transport records; ending a lease also closes its readers. */
  readonly transport: (...records: TransportRecord[]) => void;
  /** Overrides the response for the next message-route POST. */
  readonly queuePostResponse: (response: Response) => void;
  /** Resolves once the client has opened a session stream. */
  readonly streamOpened: () => Promise<void>;
}

const STREAM_VERSION = "27";

export function mockEveServer(
  t: { mock: { method: (target: object, name: string, impl: unknown) => unknown } },
  options: { sessionId: string; fallback?: typeof globalThis.fetch },
): MockEveServer {
  const { sessionId } = options;
  const posts: MockEvePost[] = [];
  const lines: StoredLine<SessionEvent, SessionEvent>[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const postResponses: Response[] = [];
  const streamWaiters: (() => void)[] = [];
  const encoder = new TextEncoder();
  const encode = (records: readonly unknown[]) => encoder.encode(records.map(record => JSON.stringify(record)).join("\n") + "\n");
  const broadcast = (records: readonly unknown[], close = false) => {
    if (records.length === 0) return;
    const bytes = encode(records);
    for (const stream of streams.slice()) {
      try {
        stream.enqueue(bytes);
        if (!close) continue;
        stream.close();
      } catch {
        // A cancelled read does not remove the durable publication.
      }
      const index = streams.indexOf(stream);
      if (index >= 0) streams.splice(index, 1);
    }
  };

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://eve-fixture.invalid");
    if (!url.pathname.includes("/eve/")) return options.fallback?.(input, init) ?? new Response("not found", { status: 404 });
    if (init?.method === "POST") {
      posts.push({
        url: String(input),
        body: init.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>),
      });
      const queued = postResponses.shift();
      if (queued !== undefined) return queued;
      return Response.json({ ok: true, status: "accepted", sessionId, deliveryId: `delivery-${posts.length}`, inbox: "fixture-inbox" }, { status: 202 });
    }
    const requested = Number(url.searchParams.get("startIndex") ?? 0);
    const from = requested < 0 ? Math.max(0, lines.length + requested) : requested;
    const follow = url.searchParams.get("follow") !== "false";
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (opened) => {
        controller = opened;
        opened.enqueue(encode([{ $eve: "position", next: from }, ...lines.slice(from)]));
        if (follow) streams.push(opened);
        else opened.close();
        for (const waiter of streamWaiters.splice(0)) waiter();
      },
      cancel: () => {
        const index = streams.indexOf(controller);
        if (index >= 0) streams.splice(index, 1);
      },
    });
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson", "x-eve-stream-version": STREAM_VERSION,
        "x-eve-stream-tail-index": String(lines.length - 1) },
    });
  });

  return {
    posts,
    emit: (...events: SessionEvent[]) => {
      const publication = linesOf(events, new Date().toISOString());
      lines.push(...publication);
      broadcast(publication);
    },
    transport: (...records: TransportRecord[]) => broadcast(records,
      records.some(record => record.$eve === "stream.ended" || record.$eve === "stream.lease-ended")),
    queuePostResponse: (response: Response) => {
      postResponses.push(response);
    },
    streamOpened: () =>
      streams.length > 0 ? Promise.resolve() : new Promise((resolve) => streamWaiters.push(resolve)),
  };
}
