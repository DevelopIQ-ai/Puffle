import { parseAnswers } from "eve/client";
import type { Session } from "eve/sessions";
import { contentPhase, FACT_CATALOG } from "../../node_modules/eve/dist/src/protocol/session-events/catalog.js";
import type { McpChatEvent, McpChatSession, McpInputResponse } from "./mcp-server.ts";
import { TranscriptStreamProjector } from "./transcript-stream-events.ts";

type SessionAuth = Parameters<Session["send"]>[1]["auth"];
type StreamEvent = ReturnType<Session["stream"]> extends AsyncIterable<infer T> ? T : never;

export interface McpChatSessionOptions {
  /**
   * The source line where the saved turn `turns` turns before the newest began, when the chat
   * holds that many. Reading starts there, so a request costs its recent turns, not the chat.
   */
  readonly historyStart?: (turns: number) => Promise<number | null>;
}

/**
 * The MCP server reads a chat as the display events the transcript saves. Eve
 * records native facts, several to a line, so this folds the session's lines
 * through the transcript projection and numbers the display events it yields.
 * An index here is a display event, never a native line.
 */
export function mcpChatSession(session: Session, options: McpChatSessionOptions = {}): McpChatSession {
  const projector = new TranscriptStreamProjector();
  const events: McpChatEvent[] = [];
  let turns = 20;
  let truncated = false;
  let begun: Promise<void> | undefined;
  /** Chosen once, before the first line is read: indexes stay fixed for the handle's life. */
  const begin = () => begun ??= (async () => {
    // A failed lookup only costs speed: the whole chat is then read.
    const line = Number.isFinite(turns) ? await options.historyStart?.(turns).catch(() => null) ?? null : null;
    if (line === null || line <= 0) return;
    projector.append({ $eve: "position", next: line });
    truncated = true;
  })();

  /** Lines arrive in order from every reader, so one already folded is skipped. */
  const fold = (line: number, at: string, facts: readonly { type: string; data?: unknown }[]): void => {
    if (line < projector.nextIndex) return;
    if (line > projector.nextIndex) projector.append({ $eve: "position", next: line });
    const entry = projector.append({ at, facts });
    const projected = entry?.event.type === "puffle.native.line"
      ? (entry.event.data as { events?: readonly McpChatEvent[] } | undefined)?.events : undefined;
    // Text written before a tool call is a progress note, which the saved projection does not mark.
    const narration = new Set(facts.flatMap(fact => {
      const data = fact.data as { partId?: unknown; kind?: unknown; phase?: unknown } | undefined;
      return fact.type === "content.completed" && data?.kind === "text" && typeof data.partId === "string"
        && contentPhase(data.phase as Parameters<typeof contentPhase>[0]) === "narration" ? [data.partId] : [];
    }));
    for (const event of projected ?? []) {
      const data = event.data as { partId?: unknown } | undefined;
      events.push(event.type === "message.completed" && typeof data?.partId === "string" && narration.has(data.partId)
        ? { type: event.type, data: { ...data, finishReason: "tool-calls" } } : { type: event.type, data: event.data });
    }
  };

  /** Reads native events and folds each finished line; stops when `stop` says so. */
  const read = async (options: { follow: boolean; signal?: AbortSignal }, stop: () => boolean): Promise<void> => {
    await begin();
    let facts: { type: string; data?: unknown }[] = [];
    for await (const event of session.stream({ startIndex: projector.nextIndex, ...options })) {
      if (options.signal?.aborted) return;
      const { meta, ...fact } = event as StreamEvent;
      if (Object.hasOwn(FACT_CATALOG, fact.type)) facts.push(fact);
      if (meta.endOfLine === false) continue;
      if (facts.length > 0) fold(meta.position.line, meta.at, facts);
      facts = [];
      if (stop()) return;
    }
  };

  return {
    id: session.id,
    send: (message, options) => session.send(message, { auth: options.auth as SessionAuth }),
    respond: (responses: readonly McpInputResponse[], options) => session.respond(
      parseAnswers(responses.map(({ requestId, ...answer }) => ({ interactionId: requestId, ...answer }))),
      { auth: options.auth as SessionAuth }),
    cancel: () => session.cancel(),
    limitHistory(wanted) { if (begun === undefined) turns = Math.max(1, wanted); },
    historyTruncated: () => truncated,
    async getStreamTailIndex() {
      await read({ follow: false }, () => false);
      return events.length - 1;
    },
    async getEventStream(options = {}) {
      let index = Math.max(0, options.startIndex ?? 0);
      const stopped = new AbortController();
      return new ReadableStream<McpChatEvent>({
        async pull(controller) {
          try {
            if (index >= events.length) await read({ follow: true, signal: stopped.signal }, () => index < events.length);
          } catch (cause) {
            if (!stopped.signal.aborted) throw cause;
          }
          if (stopped.signal.aborted) return;
          if (index < events.length) controller.enqueue(events[index++]!);
          else controller.close();
        },
        cancel() { stopped.abort(); }
      }, { highWaterMark: 0 });
    }
  };
}
