import { ApiError } from "./console-api";
import { consoleReplay } from "./session-replay";

export type ConnectionReadSurface = "connection_card" | "plugins_page";
export type ConnectionReadFailureReason = "timeout" | "aborted" | "http" | "network" | "unavailable";

/** Background connection reads show a fixed sentence, so the cause is recorded here instead. */
export function connectionReadFailureReason(cause: unknown): ConnectionReadFailureReason {
  if (cause instanceof DOMException && cause.name === "TimeoutError") return "timeout";
  if (cause instanceof DOMException && cause.name === "AbortError") return "aborted";
  if (cause instanceof ApiError) return "http";
  if (cause instanceof TypeError) return "network";
  return "unavailable";
}

export function reportConnectionReadFailure(surface: ConnectionReadSurface, cause: unknown, startedAt: number, failures: number): void {
  const reason = connectionReadFailureReason(cause);
  consoleReplay.captureException(new Error(`connection_read_failed:${reason}`), {
    surface,
    reason,
    failures,
    http_status: cause instanceof ApiError ? cause.status : undefined,
    elapsed_ms: Math.round(performance.now() - startedAt),
    // A hidden tab can be throttled or frozen while a provider sign-in is open.
    page_visibility: typeof document === "undefined" ? "unknown" : document.visibilityState
  });
}
