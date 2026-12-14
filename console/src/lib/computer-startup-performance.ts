export const COMPUTER_STARTUP_METRIC_EVENT = "puffle:computer-startup-metric";

export interface ComputerStartupMetric {
  event: "computer_startup_client";
  chat_session_id: string;
  computer_startup_trace_id: string;
  phase: "request" | "viewer_import" | "viewer_import_failed" | "connected" | "first_frame" | "observer_unavailable" | "disconnected";
  duration_ms: number;
  occurred_at_ms: number;
  page_visibility: string;
  method?: "GET" | "POST";
  request_started_at_ms?: number;
}

/** No signed viewer URLs, screen content or clipboard data enter this channel. */
export function computerStartupMetric(
  sessionId: string, traceId: string | undefined,
  phase: ComputerStartupMetric["phase"], started: number,
  extra: Pick<ComputerStartupMetric, "method" | "request_started_at_ms"> = {}
): void {
  if (typeof window === "undefined" || !traceId) return;
  try {
    window.dispatchEvent(new CustomEvent(COMPUTER_STARTUP_METRIC_EVENT, { detail: {
      event: "computer_startup_client", chat_session_id: sessionId, computer_startup_trace_id: traceId,
      phase, duration_ms: Math.round(Math.max(0, performance.now() - started)), occurred_at_ms: Date.now(),
      page_visibility: document.visibilityState, ...extra
    } satisfies ComputerStartupMetric }));
  } catch { /* Telemetry cannot affect the viewer. */ }
}

/** Observe a decoded pixel rectangle, completed update, drained render queue and
 * two visible animation frames. This is a paint opportunity, not an OS screenshot.
 * The guarded noVNC internals must be checked when updating that dependency. */
export function observeComputerFirstFrame(rfb: object, screen: HTMLElement, ready: () => void): (() => void) | undefined {
  const rectangle = Reflect.get(rfb, "_handleRect");
  const update = Reflect.get(rfb, "_framebufferUpdate");
  const display = Reflect.get(rfb, "_display");
  if (typeof rectangle !== "function" || typeof update !== "function" || !display || typeof display.pending !== "function") return;
  const owner = screen.ownerDocument;
  const view = owner.defaultView;
  if (!view) return;
  let pixels = false;
  let complete = false;
  let stopped = false;
  let frame = 0;
  const check = () => {
    if (stopped || frame !== 0 || !complete || owner.visibilityState !== "visible" || screen.getClientRects().length === 0) return;
    frame = view.requestAnimationFrame(() => {
      frame = 0;
      if (stopped) return;
      if (display.pending()) { check(); return; }
      frame = view.requestAnimationFrame(() => {
        frame = 0;
        if (stopped || owner.visibilityState !== "visible" || screen.getClientRects().length === 0) return;
        if (display.pending()) { check(); return; }
        cleanup();
        try { ready(); } catch { /* Observation cannot affect noVNC. */ }
      });
    });
  };
  function observedRectangle(this: object, ...args: unknown[]) {
    const rectangleInfo = Reflect.get(this, "_FBU");
    const encoding = rectangleInfo?.encoding;
    const result: unknown = Reflect.apply(rectangle, this, args);
    // Negative pseudo-encodings include cursor and resize, not desktop pixels.
    if (result === true && typeof encoding === "number" && encoding >= 0
      && rectangleInfo.width > 0 && rectangleInfo.height > 0) pixels = true;
    return result;
  }
  function observedUpdate(this: object, ...args: unknown[]) {
    const result: unknown = Reflect.apply(update, this, args);
    if (result === true && pixels) { complete = true; check(); }
    return result;
  }
  function cleanup() {
    stopped = true;
    view!.cancelAnimationFrame(frame);
    owner.removeEventListener("visibilitychange", check);
    if (Reflect.get(rfb, "_handleRect") === observedRectangle) Reflect.set(rfb, "_handleRect", rectangle);
    if (Reflect.get(rfb, "_framebufferUpdate") === observedUpdate) Reflect.set(rfb, "_framebufferUpdate", update);
  }
  if (!Reflect.set(rfb, "_handleRect", observedRectangle)) return;
  if (!Reflect.set(rfb, "_framebufferUpdate", observedUpdate)) { cleanup(); return; }
  owner.addEventListener("visibilitychange", check);
  return cleanup;
}
