/**
 * Eve cancels a turn cooperatively: the console's cancel request travels
 * through the session workflow, the turn workflow, and a workflow stream before
 * the step running the model call sees its abort signal, and each hop is a
 * queued job. That can take minutes. The console also writes the stop straight
 * into the chat's row, and the model transport here polls that row while a call
 * is in flight, so the call aborts within one poll of the click. Calls of one
 * chat in one process share each read (`sharedMemberStopCheck`), so the row is
 * read about once per poll interval however many requests are open.
 *
 * Eve only settles a turn as cancelled when its own abort signal fires, so the
 * abort reason here deliberately does not borrow eve's cancellation name: a
 * model error under that name is classified terminal and fails the whole
 * session. An unrecognised error instead parks the session as waiting with a
 * `turn.failed` that carries this name, the console reads that name back as a
 * stop, and eve's own cancel, when it lands, finds nothing left to stop.
 */

import type { SessionView, TurnSettledData } from "eve/events";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";

export const MEMBER_STOPPED_ERROR_NAME = "MemberStoppedTurnError";
export const MEMBER_STOPPED_MESSAGE = "The member stopped this run.";
export const DEFAULT_STOP_POLL_MS = 2_000;

export class MemberStoppedTurnError extends Error {
  constructor() {
    super(MEMBER_STOPPED_MESSAGE);
    this.name = MEMBER_STOPPED_ERROR_NAME;
  }
}

/**
 * The provider SDK wraps a body that fails mid-stream in its own call error and
 * keeps the real reason as the cause. Eve records the name of the error it is
 * given, so the member stop has to be dug back out of that chain.
 */
export function memberStopOf(error: unknown): Error | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ((current as { name?: unknown }).name === MEMBER_STOPPED_ERROR_NAME) return current as Error;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function isMemberStop(error: unknown): boolean {
  return memberStopOf(error) !== undefined;
}

/** The sequence in an eve turn id (`turn_3` is 3), or undefined for any other shape. */
export function turnSequenceOf(turnId: string | undefined): number | undefined {
  const match = turnId === undefined ? null : /^turn_(\d+)$/.exec(turnId);
  if (match === null) return undefined;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? sequence : undefined;
}

/**
 * Eve records a terminal turn error's name under `details.name` and its text
 * as `message` on `turn.failed` (and `step.failed`/`session.failed`). A member
 * stop reaches this process as one of those events, so readers that never see
 * the thrown error itself match on the recorded fields: the name is the
 * reliable field, the message is the fallback for a payload that dropped
 * `details`.
 */
export function isMemberStopFailureData(
  data: { readonly details?: unknown; readonly message?: unknown; readonly error?: unknown } | undefined
): boolean {
  if (data === undefined) return false;
  if (typeof data.error === "object" && data.error !== null) {
    const error = data.error as { readonly name?: unknown; readonly message?: unknown };
    if (error.name === MEMBER_STOPPED_ERROR_NAME || error.message === MEMBER_STOPPED_MESSAGE) return true;
  }
  const details = data.details;
  if (typeof details === "object" && details !== null
    && (details as { readonly name?: unknown }).name === MEMBER_STOPPED_ERROR_NAME) {
    return true;
  }
  return data.message === MEMBER_STOPPED_MESSAGE;
}

export function isCancelledTurn(data: { readonly outcome: string; readonly error?: unknown }): boolean {
  return data.outcome === "cancelled" || data.outcome === "failed" && isMemberStopFailureData(data);
}

/** A fatal session ends its open turns as cancelled in the same native commit. */
export function settledTurnData(data: TurnSettledData, view?: SessionView): TurnSettledData {
  if (view === undefined || data.outcome !== "cancelled") return data;
  const tables = sessionTables(view);
  const closedAt = tables.turns[data.turnId]?.closedAt;
  if (tables.session.outcome !== "failed" || closedAt === undefined || closedAt !== tables.session.closedAt) return data;
  return { ...data, outcome: "failed", error: tables.session.error ?? { code: "SESSION_FAILED", message: "The session failed." } };
}

interface SharedStopRead {
  readonly at: number;
  readonly value: Promise<boolean>;
}

const SHARED_STOP_READ_RETENTION_MS = 60_000;
const sharedStopReads = new Map<string, SharedStopRead>();

/**
 * One stop flag read for every model request of one chat in this process. A
 * read younger than `maxAgeMs` answers the next check, and a read still in
 * flight is joined instead of repeated, so the check before a request and the
 * poll while it streams cost one statement per interval, not one per request.
 * A failed read is not reused.
 */
export function sharedMemberStopCheck(
  key: string,
  stopRequested: () => Promise<boolean>,
  maxAgeMs = DEFAULT_STOP_POLL_MS - 250,
  now: () => number = Date.now
): () => Promise<boolean> {
  return () => {
    const at = now();
    const existing = sharedStopReads.get(key);
    if (existing !== undefined && at - existing.at < maxAgeMs) return existing.value;
    if (sharedStopReads.size > 0) {
      for (const [entryKey, entry] of sharedStopReads) {
        if (at - entry.at > SHARED_STOP_READ_RETENTION_MS) sharedStopReads.delete(entryKey);
      }
    }
    const value = stopRequested();
    const read = { at, value };
    sharedStopReads.set(key, read);
    value.catch(() => {
      if (sharedStopReads.get(key) === read) sharedStopReads.delete(key);
    });
    return value;
  };
}

/** Test seam. */
export function forgetSharedStopReads(): void {
  sharedStopReads.clear();
}

export interface StopWatchOptions {
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Asks whether the member has stopped. A check that throws is ignored: the
 * database being slow must not end a turn on its own.
 */
export async function memberStopRequested(stopRequested: () => Promise<boolean>): Promise<boolean> {
  try {
    return await stopRequested();
  } catch {
    return false;
  }
}

/**
 * Polls the member's stop flag until told to stop watching, and aborts the
 * controller with `MemberStoppedTurnError` once the member has stopped. Every
 * model transport that holds a call open shares this one loop, so a failed
 * check means "not stopped" everywhere and the poll interval is one number.
 */
export function watchMemberStop(
  stopRequested: () => Promise<boolean>,
  controller: AbortController,
  options: StopWatchOptions = {}
): () => void {
  const pollMs = options.pollMs ?? DEFAULT_STOP_POLL_MS;
  const sleep = options.sleep ?? defaultSleep;
  let watching = true;
  void (async () => {
    while (watching) {
      await sleep(pollMs);
      if (!watching) return;
      if (await memberStopRequested(stopRequested)) {
        controller.abort(new MemberStoppedTurnError());
        return;
      }
    }
  })();
  return () => {
    watching = false;
  };
}

/**
 * Wraps a fetch so every request first checks whether the member has asked to
 * stop, then keeps checking while the response head and body are outstanding.
 * A stop aborts the request with `MemberStoppedTurnError`.
 */
export function fetchWithMemberStop(
  base: typeof fetch,
  stopRequested: () => Promise<boolean>,
  options: StopWatchOptions = {}
): typeof fetch {
  return async (input, init) => {
    if (await memberStopRequested(stopRequested)) throw new MemberStoppedTurnError();

    const controller = new AbortController();
    const abortWithCaller = () => controller.abort(init?.signal?.reason);
    if (init?.signal?.aborted) abortWithCaller();
    else init?.signal?.addEventListener("abort", abortWithCaller, { once: true });

    const stopPolling = watchMemberStop(stopRequested, controller, options);
    const stopWatching = () => {
      stopPolling();
      init?.signal?.removeEventListener("abort", abortWithCaller);
    };

    try {
      const response = await base(input, { ...init, signal: controller.signal });
      if (response.body === null) {
        stopWatching();
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(streamController) {
          try {
            const result = await reader.read();
            if (result.done) {
              stopWatching();
              streamController.close();
            } else {
              streamController.enqueue(result.value);
            }
          } catch (error) {
            stopWatching();
            const reason = controller.signal.aborted && isMemberStop(controller.signal.reason)
              ? controller.signal.reason
              : error;
            void reader.cancel(reason).catch(() => undefined);
            streamController.error(reason);
          }
        },
        cancel(reason) {
          stopWatching();
          controller.abort(reason);
          return reader.cancel(reason);
        }
      });
      return new Response(body, response);
    } catch (error) {
      stopWatching();
      throw controller.signal.aborted && isMemberStop(controller.signal.reason)
        ? controller.signal.reason
        : error;
    }
  };
}
