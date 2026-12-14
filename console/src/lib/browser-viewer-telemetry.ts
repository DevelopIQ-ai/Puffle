export const BROWSER_VIEWER_METRIC_EVENT = "puffle:browser-viewer-metric";

/**
 * One moment in the browser pane's life: the open request, the control line
 * connecting, the first frame, a page that stops answering on a live line, a dropped line and its retry, and giving up.
 * `browser_trace_id` joins it to the server's `browser_step` events for the
 * same open. No URLs, frames, page text or input enter this channel.
 */
export interface BrowserViewerMetric {
  event: "browser_viewer_client";
  chat_session_id: string;
  browser_trace_id?: string;
  phase: "request" | "request_failed" | "socket_open" | "live" | "background" | "unresponsive" | "recovered" | "first_frame"
    | "reconnecting" | "socket_closed" | "frame_stall" | "frame_refresh" | "setup_failed" | "lost";
  duration_ms: number;
  occurred_at_ms: number;
  page_visibility: string;
  attempt?: number;
  close_code?: number;
  close_clean?: boolean;
  /** A fixed message from the pane's own code, such as "Target.attachToTarget timed out". */
  error?: string;
  http_status?: number;
  socket_open_ms?: number;
  targets_found_ms?: number;
  attached_ms?: number;
  first_frame_ms?: number;
}

export const BROWSER_VIEWER_PROPERTIES = [
  "chat_session_id", "browser_trace_id", "phase", "duration_ms", "occurred_at_ms", "page_visibility", "attempt",
  "close_code", "close_clean", "error", "http_status", "socket_open_ms", "targets_found_ms", "attached_ms", "first_frame_ms"
] as const satisfies readonly (keyof Omit<BrowserViewerMetric, "event">)[];

export function browserViewerMetric(
  sessionId: string,
  phase: BrowserViewerMetric["phase"],
  started: number,
  extra: Omit<Partial<BrowserViewerMetric>, "event" | "chat_session_id" | "phase" | "duration_ms" | "occurred_at_ms" | "page_visibility"> = {}
): void {
  if (typeof window === "undefined" || !sessionId) return;
  try {
    const detail: BrowserViewerMetric = {
      event: "browser_viewer_client", chat_session_id: sessionId, phase,
      duration_ms: Math.round(Math.max(0, performance.now() - started)), occurred_at_ms: Date.now(),
      page_visibility: document.visibilityState, ...extra,
      ...(extra.error === undefined ? {} : { error: extra.error.slice(0, 160) })
    };
    for (const name of ["socket_open_ms", "targets_found_ms", "attached_ms", "first_frame_ms"] as const) {
      if (detail[name] !== undefined) detail[name] = Math.round(detail[name]);
    }
    window.dispatchEvent(new CustomEvent(BROWSER_VIEWER_METRIC_EVENT, { detail }));
  } catch { /* Telemetry cannot affect the viewer. */ }
}
