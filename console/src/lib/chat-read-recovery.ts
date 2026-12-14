import { SessionExpiredError, SessionTokenLookupError } from "./session-auth";

/** A read's auth refusal stops its other readers too; HTTP acceptance still stands. */
export function terminalChatReadAuthError(cause: unknown): boolean {
  if (cause instanceof SessionExpiredError) return true;
  if (cause instanceof SessionTokenLookupError) return !retryableChatRead(cause.cause);
  const status = (cause as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
}

/** Retry reads only. An uncertain message submission must never be replayed here. */
export async function recoverChatRead<T>(
  read: () => Promise<T>,
  signal: AbortSignal,
  wait = waitForChatReadRecovery,
  /** A read someone is watching gives up after this many tries, so they can be offered a retry. */
  attempts = Infinity,
  /** Told about each failed read before the wait, and again once the wait is over. */
  onRetry?: (retry: { cause: unknown; failures: number; delayMs: number; waitedMs?: number }) => void
): Promise<T> {
  for (let failures = 0; ; failures += 1) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (cause) {
      signal.throwIfAborted();
      const failure = cause instanceof SessionTokenLookupError ? cause.cause : cause;
      if (!retryableChatRead(failure) || failures + 1 >= attempts) throw cause;
      const error = failure as { retryAfterMs?: number; headers?: Readonly<Record<string, string>> };
      const header = error.headers?.["retry-after"];
      const headerDelay = header === undefined ? 0
        : Number.isFinite(Number(header)) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
      const retryAfter = error.retryAfterMs ?? (Number.isFinite(headerDelay) ? headerDelay : 0);
      // Spread returning clients out. After the initial attempts, each failed
      // read makes at most one attempt every 30-45 seconds during an outage.
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5));
      const delayMs = Math.max(delay + Math.random() * delay / 2, retryAfter);
      const waitingSince = Date.now();
      try { onRetry?.({ cause: failure, failures: failures + 1, delayMs }); } catch { /* telemetry never owns a read */ }
      await wait(delayMs, signal);
      // A hidden or offline tab holds the retry past its delay, so report how long it really was.
      try { onRetry?.({ cause: failure, failures: failures + 1, delayMs, waitedMs: Date.now() - waitingSince }); } catch { /* as above */ }
    }
  }
}

function retryableChatRead(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  if (cause.name === "TimeoutError" || cause.name === "ClerkOfflineError") return true;
  if (cause.message === "Session stream disconnected." && cause.cause instanceof TypeError) return true;
  if (cause instanceof TypeError && /fetch|network|load failed/i.test(cause.message)) return true;
  const { status, code } = cause as Error & { status?: number; code?: string };
  return status === 408 || status === 425 || status === 429 || (status !== undefined && status >= 500)
    || (status === 202 && code === "history_rebuilding");
}

/** One timer per failed read; hidden/offline tabs wait for an event, not a poll. */
export function waitForChatReadRecovery(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const due = Date.now() + milliseconds;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("online", check);
      window.removeEventListener("offline", check);
      document.removeEventListener("visibilitychange", check);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { cleanup(); reject(signal.reason); };
    const check = () => {
      clearTimeout(timer);
      if (navigator.onLine === false || document.visibilityState === "hidden") return;
      const remaining = due - Date.now();
      if (remaining > 0) timer = setTimeout(check, remaining);
      else { cleanup(); resolve(); }
    };
    window.addEventListener("online", check);
    window.addEventListener("offline", check);
    document.addEventListener("visibilitychange", check);
    signal.addEventListener("abort", abort, { once: true });
    check();
  });
}
