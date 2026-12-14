import { CHAT_ERROR_NAMES, type ChatTraceFields } from "../../../agent/lib/chat-trace-contract";
import { dispatchChatTrace } from "./chat-trace-events";

export type { ChatTraceFields };

/** A finished read slower than this gets its own record. Faster ones are only counted. */
export const SLOW_STREAM_READ_MS = 1_000;
/** A read still in flight after this is reported while it hangs, in case it never ends. */
export const PENDING_STREAM_READ_MS = 5_000;

export interface StreamReadTotals {
  readonly requests: number;
  readonly incomplete: number;
  readonly failed: number;
  readonly bytes: number;
}

const EMPTY: StreamReadTotals = { requests: 0, incomplete: 0, failed: 0, bytes: 0 };
/** Counts per Eve session for this page load, so a replay can report what it cost. */
const totals = new Map<string, StreamReadTotals>();
const MAX_SESSIONS = 50;

export function streamReadTotals(sessionId: string): StreamReadTotals {
  return totals.get(sessionId) ?? EMPTY;
}

/** What one replay added to the session's read counts since `before`. */
export function streamReadsSince(sessionId: string, before: StreamReadTotals): ChatTraceFields {
  const now = streamReadTotals(sessionId);
  return {
    request_count: now.requests - before.requests,
    incomplete_reads: now.incomplete - before.incomplete,
    failed_reads: now.failed - before.failed,
    response_bytes: now.bytes - before.bytes
  };
}

function add(sessionId: string, change: (current: StreamReadTotals) => StreamReadTotals): StreamReadTotals {
  const next = change(streamReadTotals(sessionId));
  if (!totals.has(sessionId) && totals.size >= MAX_SESSIONS) totals.delete(totals.keys().next().value!);
  totals.set(sessionId, next);
  return next;
}

const whole = (value: number) => Math.max(0, Math.round(value));

export function traceErrorName(cause: unknown): NonNullable<ChatTraceFields["error_name"]> {
  let name: unknown;
  try { name = cause instanceof Error ? cause.name : undefined; } catch { /* a getter must not replace the failure */ }
  return CHAT_ERROR_NAMES.find(known => known === name) ?? "other";
}

export function traceEnvironment(): ChatTraceFields { return environment(); }

function environment(): ChatTraceFields {
  return {
    ...(typeof navigator === "undefined" ? {} : { online: navigator.onLine }),
    ...(typeof document === "undefined" ? {} : { visible: document.visibilityState === "visible" })
  };
}

export interface StreamReadTrace {
  /** The bearer was resolved and the request left for the network. */
  fetching(): void;
  /** Response headers arrived. */
  responded(status: number): void;
  finish(result: { readonly events: number; readonly bytes: number; readonly complete: boolean }): void;
  fail(cause: unknown, signal?: AbortSignal): void;
}

/**
 * Follows one Eve stream read. Every read is counted. A record is written
 * only for a read that is slow, cut short, failed, or still hanging, so a
 * healthy replay adds a summary and a stalled one names the request.
 */
export function traceStreamRead(
  sessionId: string,
  step: "tail" | "range",
  range?: { readonly start: number; readonly end: number },
  now: () => number = () => performance.now()
): StreamReadTrace {
  const startedAt = now();
  const index = add(sessionId, current => ({ ...current, requests: current.requests + 1 })).requests;
  let stage: NonNullable<ChatTraceFields["request_stage"]> = "auth";
  let fetchAt: number | undefined;
  let respondedAt: number | undefined;
  let status: number | undefined;
  let reportedPending = false;
  const identity = (): ChatTraceFields => ({
    replay_step: step,
    request_index: index,
    ...(range === undefined ? {} : { source_start_index: Math.max(0, range.start), source_end_index: Math.max(0, range.end) })
  });
  const timings = (): ChatTraceFields => ({
    duration_ms: whole(now() - startedAt),
    ...(fetchAt === undefined ? {} : { auth_ms: whole(fetchAt - startedAt) }),
    ...(fetchAt === undefined || respondedAt === undefined ? {} : { headers_ms: whole(respondedAt - fetchAt) }),
    ...(status === undefined ? {} : { http_status: status })
  });
  let pending: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    pending = undefined;
    reportedPending = true;
    dispatchChatTrace(sessionId, { phase: "replay", status: "pending", request_stage: stage, ...identity(), ...timings(),
      response_received: respondedAt !== undefined, ...environment() });
  }, PENDING_STREAM_READ_MS);
  (pending as { unref?: () => void }).unref?.();
  const settle = () => {
    if (pending !== undefined) clearTimeout(pending);
    pending = undefined;
  };
  let settled = false;
  return {
    fetching() { stage = "fetch"; fetchAt = now(); },
    responded(responseStatus) { stage = "body"; respondedAt = now(); status = responseStatus; },
    finish(result) {
      if (settled) return;
      settled = true;
      settle();
      const duration = now() - startedAt;
      add(sessionId, current => ({ ...current, bytes: current.bytes + result.bytes,
        incomplete: current.incomplete + (result.complete ? 0 : 1) }));
      if (duration < SLOW_STREAM_READ_MS && result.complete && !reportedPending) return;
      dispatchChatTrace(sessionId, { phase: "replay", status: result.complete ? "ready" : "partial", ...identity(), ...timings(),
        event_count: result.events, response_bytes: result.bytes, read_complete: result.complete, response_received: true });
    },
    fail(cause, signal) {
      if (settled) return;
      settled = true;
      settle();
      add(sessionId, current => ({ ...current, failed: current.failed + 1 }));
      // Which timer or navigation aborted the read is the caller's to say: the
      // enclosing replay record names a stall timeout apart from leaving the chat.
      dispatchChatTrace(sessionId, { phase: "replay", status: "failed", reason: signal?.aborted === true ? "aborted" : status !== undefined && status >= 400 ? "http" : "error",
        request_stage: stage, error_name: traceErrorName(cause), ...identity(), ...timings(),
        response_received: respondedAt !== undefined, ...(signal?.aborted === true ? {} : { abort_source: "none" as const }), ...environment() });
    }
  };
}

/** A fetch that reports when the request actually leaves, after the bearer is resolved. */
export function tracedFetch(read: StreamReadTrace, fetcher: typeof fetch = fetch): typeof fetch {
  return ((...request: Parameters<typeof fetch>) => {
    read.fetching();
    return fetcher(...request);
  }) as typeof fetch;
}

/**
 * Reports a failed chat read's backoff: once before the wait with the delay it
 * chose, and once after with how long the tab really waited, which is longer
 * when it was hidden or offline.
 */
export function traceReadRetry(
  sessionId: string,
  phase: "replay" | "history",
  replayId?: string
): (retry: { cause: unknown; failures: number; delayMs: number; waitedMs?: number }) => void {
  return ({ cause, failures, delayMs, waitedMs }) => {
    const status = (cause as { status?: unknown } | null)?.status;
    const name = traceErrorName(cause);
    dispatchChatTrace(sessionId, {
      phase, ...(phase === "replay" ? { replay_step: "retry" as const } : {}),
      ...(replayId === undefined ? {} : { replay_id: replayId }),
      status: waitedMs === undefined ? "waiting" : "ready",
      reason: waitedMs !== undefined ? "retry" : name === "TimeoutError" ? "timeout" : typeof status === "number" ? "http"
        : name === "TypeError" || name === "NetworkError" ? "network" : "error",
      error_name: name, request_attempt: failures, retry_delay_ms: whole(delayMs),
      ...(waitedMs === undefined ? {} : { duration_ms: whole(waitedMs) }),
      ...(typeof status === "number" && Number.isSafeInteger(status) && status >= 0 ? { http_status: status } : {}),
      ...environment()
    });
  };
}
