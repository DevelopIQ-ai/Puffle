import { isGoalDispatchMarker } from "./goal-dispatch-marker.ts";
import { isRuntimeAuthoredMessage } from "./message-provenance.ts";
import { projectionEvents } from "./transcript-turn-projection.ts";
import { TranscriptStreamProjector, transcriptWireRecords, type HistoricalSessionEvent } from "./transcript-stream-events.ts";

export interface CompletedEveTurn {
  turnId: string;
  sequence: number;
  eventAt: Date;
  eventId: string;
  lines: { role: "user" | "assistant"; text: string }[];
}

export function completedTurnsFromEvents(events: readonly HistoricalSessionEvent[]): CompletedEveTurn[] {
  const lines = new Map<string, { role: "user" | "assistant"; text: string }[]>();
  for (const event of events) {
    if (typeof event.data?.turnId !== "string") continue;
    if (event.type === "message.received") {
      const current = lines.get(event.data.turnId) ?? [];
      if (
        typeof event.data.message === "string" && event.data.message.trim()
        && !isRuntimeAuthoredMessage(event.data)
        && !isGoalDispatchMarker(event.data.message)
      ) current.push({ role: "user", text: event.data.message });
      lines.set(event.data.turnId, current);
    }
    if (event.type === "message.completed" && event.data.message?.trim()) {
      const current = lines.get(event.data.turnId) ?? [];
      current.push({ role: "assistant", text: event.data.message });
      lines.set(event.data.turnId, current);
    }
  }
  const completed: CompletedEveTurn[] = [];
  const identities = new Set<string>();
  for (const event of events) {
    if (event.type !== "turn.completed") continue;
    if (typeof event.data.turnId !== "string" || !Number.isSafeInteger(event.data.sequence) || event.data.sequence! < 0) {
      throw new Error("eve_turn_invalid_identity");
    }
    const eventAt = new Date(event.meta.at);
    if (Number.isNaN(eventAt.getTime())) throw new Error("eve_turn_invalid_time");
    const identity = `${event.data.turnId}\u0000${event.data.sequence}`;
    if (identities.has(identity)) throw new Error("eve_turn_ambiguous_duplicate");
    identities.add(identity);
    const eventId = typeof event.meta.id === "string" && event.meta.id.length > 0
      ? event.meta.id
      : `legacy:${event.data.turnId}:${event.data.sequence}:${event.meta.at}`;
    completed.push({
      turnId: event.data.turnId,
      sequence: event.data.sequence!,
      eventAt,
      eventId,
      lines: lines.get(event.data.turnId) ?? []
    });
  }
  return completed;
}

export async function readEveSession(input: {
  baseUrl: string;
  sessionId: string;
  orgId: string;
  token: string;
  maxEvents?: number;
  maxBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ events: HistoricalSessionEvent[]; tailIndex: number }> {
  const maxEvents = input.maxEvents ?? 20_000;
  const maxBytes = input.maxBytes ?? 20_000_000;
  const timeoutMs = input.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("eve_stream_invalid_bound");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new Error("eve_stream_timeout_bound");
  }
  const url = new URL(`/eve/v1/session/${encodeURIComponent(input.sessionId)}/stream`, input.baseUrl);
  url.searchParams.set("startIndex", "0");
  url.searchParams.set("includeTailIndex", "1");
  url.searchParams.set("follow", "0");
  const stop = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, timeoutMs);
  timeout.unref?.();
  try {
    const response = await (input.fetchImpl ?? fetch)(url, {
      cache: "no-store",
      headers: {
        authorization: `Bearer ${input.token}`,
        "x-puffle-org": input.orgId
      },
      redirect: "error",
      signal: stop.signal
    });
    if (!response.ok) throw new Error(`eve_stream_${response.status}`);
    const tailHeader = response.headers.get("x-eve-stream-tail-index");
    if (tailHeader === null || !/^-?\d+$/.test(tailHeader)) throw new Error("eve_stream_missing_tail");
    const tailIndex = Number(tailHeader);
    if (!Number.isSafeInteger(tailIndex) || tailIndex < -1) throw new Error("eve_stream_invalid_tail");
    if (tailIndex + 1 > maxEvents) throw new Error("eve_stream_event_bound");
    const events: HistoricalSessionEvent[] = [];
    const projector = new TranscriptStreamProjector();
    if (tailIndex === -1) {
      await response.body?.cancel();
      return { events, tailIndex };
    }
    for await (const { value } of transcriptWireRecords(response, { signal: stop.signal, maxBytes })) {
      const entry = projector.append(value, tailIndex);
      if (entry !== undefined && entry.event.type !== "puffle.native.progress-skip") {
        events.push(...projectionEvents(entry.event) as HistoricalSessionEvent[]);
        if (events.length > maxEvents) throw new Error("eve_stream_event_bound");
      }
      if (projector.nextIndex > tailIndex) break;
    }
    if (projector.nextIndex !== tailIndex + 1) throw new Error("eve_stream_incomplete");
    return { events, tailIndex };
  } catch (error) {
    if (timedOut) throw new Error("eve_stream_timeout");
    throw error;
  } finally {
    clearTimeout(timeout);
    stop.abort();
  }
}
