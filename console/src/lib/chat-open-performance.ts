export const CHAT_OPEN_METRIC_EVENT = "puffle:chat-open-metric";

/** Content-free properties shared by DevTools, PostHog and request logs. */
export interface ChatOpenMetric {
  event: "chat_open_started" | "chat_open_ready" | "chat_open_finished" | "chat_open_request";
  chat_open_id: string;
  chat_session_id: string;
  cache_hit: boolean;
  navigation_source: "sidebar" | "navigation";
  duration_ms?: number;
  status?: "ready" | "failed" | "cancelled" | "ok";
  messages?: number;
  history_complete?: boolean;
  page_visibility?: string;
  client_request_id?: string;
  request_id?: string;
  request_started_after_click_ms?: number;
  request_duration_ms?: number;
  http_status?: number;
  resource_timing_available?: boolean;
  network_duration_ms?: number;
  pre_request_ms?: number;
  dns_ms?: number;
  connect_ms?: number;
  response_wait_ms?: number;
  download_ms?: number;
  server_session_ms?: number;
  server_mapping_ms?: number;
  server_tenant_ms?: number;
  server_permission_ms?: number;
  server_lineage_ms?: number;
  server_history_ms?: number;
  server_total_ms?: number;
}

interface Attempt {
  id: string;
  sessionId: string;
  started: number;
  cacheHit: boolean;
  source: ChatOpenMetric["navigation_source"];
  settled: boolean;
}

const milliseconds = (value: number) => Math.round(Math.max(0, value));
const SERVER_STAGES = ["session", "mapping", "tenant", "permission", "lineage", "history", "total"] as const;

function dispatch(metric: ChatOpenMetric): void {
  if (typeof window === "undefined") return;
  try {
    const name = `puffle:${metric.event}`;
    performance.clearMeasures(name);
    const duration = metric.duration_ms ?? metric.request_duration_ms ?? 0;
    performance.measure(name, { start: Math.max(0, performance.now() - duration), duration, detail: metric });
  } catch { /* Older User Timing implementations still send the metric. */ }
  try { window.dispatchEvent(new CustomEvent(CHAT_OPEN_METRIC_EVENT, { detail: metric })); }
  catch { /* Measurement must never prevent a chat from opening. */ }
}

/** One instance belongs to one console mount; reset it before changing identity. */
export class ChatOpenPerformance {
  private attempt?: Attempt;

  constructor(private readonly emit = dispatch, private readonly now = () => performance.now()) {}

  begin(sessionId: string, cacheHit: boolean, source: ChatOpenMetric["navigation_source"] = "navigation"): string {
    this.cancel();
    const attempt = { id: crypto.randomUUID(), sessionId, started: this.now(), cacheHit, source, settled: false };
    this.attempt = attempt;
    this.record(attempt, { event: "chat_open_started", page_visibility: typeof document === "undefined" ? "unknown" : document.visibilityState });
    return attempt.id;
  }

  ready(sessionId: string, context: { messages: number; historyComplete: boolean }): void {
    const attempt = this.attempt;
    if (!attempt || attempt.sessionId !== sessionId || attempt.settled) return;
    attempt.settled = true;
    this.record(attempt, { event: "chat_open_ready", status: "ready", duration_ms: milliseconds(this.now() - attempt.started),
      messages: context.messages, history_complete: context.historyComplete });
  }

  fail(sessionId: string): void {
    if (this.attempt?.sessionId === sessionId) this.finish("failed");
  }

  cancel(): void {
    this.finish("cancelled");
    this.attempt = undefined;
  }

  /** Drop old-organization callbacks without attributing them to a new identity. */
  reset(): void { this.attempt = undefined; }

  /** Two frame boundaries give the committed transcript a paint opportunity.
   * This is a visible-frame checkpoint, not proof that every image has decoded. */
  afterHistoryFrame(root: HTMLElement, sessionId: string, context: { messages: number; historyComplete: boolean }): () => void {
    const attempt = this.attempt;
    const owner = root.ownerDocument;
    const view = owner.defaultView;
    if (!attempt || attempt.sessionId !== sessionId || attempt.settled || !view
      || typeof view.requestAnimationFrame !== "function" || typeof view.cancelAnimationFrame !== "function") return () => {};
    let frame = 0;
    const schedule = () => {
      if (owner.visibilityState !== "visible" || this.attempt !== attempt || attempt.settled) return;
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(() => {
        frame = view.requestAnimationFrame(() => {
          if (this.attempt !== attempt || owner.visibilityState !== "visible") return;
          const visible = [...root.querySelectorAll("[data-transcript-content], [aria-label='Chat workspace']")]
            .some(element => !element.closest("[hidden], [aria-hidden='true']") && element.getClientRects().length > 0);
          if (visible) this.ready(sessionId, context);
        });
      });
    };
    schedule();
    owner.addEventListener("visibilitychange", schedule);
    return () => { view.cancelAnimationFrame(frame); owner.removeEventListener("visibilitychange", schedule); };
  }

  request(sessionId: string, originalUrl: URL) {
    const attempt = this.attempt;
    if (!attempt || attempt.sessionId !== sessionId) return undefined;
    const started = this.now();
    const clientRequestId = crypto.randomUUID();
    const url = new URL(originalUrl);
    // A unique resource name avoids mixing concurrent refreshes of the same URL.
    // This opaque diagnostic key is neither authentication nor a cache key for
    // this private, no-store endpoint. Redirects preserve it with the cursor.
    url.searchParams.set("chatOpenRequest", clientRequestId);
    return {
      url,
      headers: { "x-puffle-chat-open-id": attempt.id, "x-puffle-history-client-request-id": clientRequestId },
      finish: (response?: Response, cancelled = false) => {
        if (this.attempt !== attempt) return;
        let timing: PerformanceResourceTiming | undefined;
        try {
          const timings = performance.getEntriesByName(url.href, "resource") as PerformanceResourceTiming[];
          timing = timings.find(entry => entry.responseEnd > 0);
        } catch { /* Resource Timing can be unavailable while chat transport works. */ }
        const metric: Partial<ChatOpenMetric> & Pick<ChatOpenMetric, "event"> = {
          event: "chat_open_request", client_request_id: clientRequestId,
          request_started_after_click_ms: milliseconds(started - attempt.started),
          request_duration_ms: milliseconds(this.now() - started),
          status: cancelled ? "cancelled" : response?.ok ? "ok" : "failed",
          http_status: response?.status,
          resource_timing_available: timing !== undefined
        };
        if (timing) {
          metric.network_duration_ms = milliseconds(timing.responseEnd - timing.startTime);
          // This includes connection setup/redirect/worker time. It is not the
          // exact internal queueing/stalled stage Chrome displays in DevTools.
          if (timing.requestStart > 0) metric.pre_request_ms = milliseconds(timing.requestStart - timing.startTime);
          metric.dns_ms = milliseconds(timing.domainLookupEnd - timing.domainLookupStart);
          metric.connect_ms = milliseconds(timing.connectEnd - timing.connectStart);
          // Failed fetches can expose responseStart = 0. That is missing
          // evidence, not a zero wait followed by a very long download.
          if (timing.requestStart > 0 && timing.responseStart >= timing.requestStart) {
            metric.response_wait_ms = milliseconds(timing.responseStart - timing.requestStart);
            metric.download_ms = milliseconds(timing.responseEnd - timing.responseStart);
          }
        }
        const requestId = response?.headers.get("x-puffle-history-request-id");
        if (requestId && /^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) metric.request_id = requestId;
        const serverTiming = response?.headers.get("server-timing") ?? "";
        for (const stage of SERVER_STAGES) {
          const match = serverTiming.match(new RegExp(`(?:^|,)\\s*${stage};dur=([0-9.]+)(?:\\s*,|$)`));
          const duration = match ? Number(match[1]) : NaN;
          if (Number.isFinite(duration)) metric[`server_${stage}_ms`] = milliseconds(duration);
        }
        this.record(attempt, metric);
      }
    };
  }

  private finish(status: "failed" | "cancelled"): void {
    const attempt = this.attempt;
    if (!attempt || attempt.settled) return;
    attempt.settled = true;
    this.record(attempt, { event: "chat_open_finished", status, duration_ms: milliseconds(this.now() - attempt.started) });
  }

  private record(attempt: Attempt, metric: Partial<ChatOpenMetric> & Pick<ChatOpenMetric, "event">): void {
    this.emit({ chat_open_id: attempt.id, chat_session_id: attempt.sessionId, cache_hit: attempt.cacheHit, navigation_source: attempt.source, ...metric });
  }
}
