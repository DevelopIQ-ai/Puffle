export const TRANSCRIPT_METRIC_EVENT = "puffle:transcript-metric";

const MAX_BUFFERED_METRICS = 100;
const SLOW_SCROLL_FRAME_MS = 50;
const METRIC_NAMES: readonly TranscriptMetricName[] = ["hydrate", "project", "render", "slow-scroll-frame"];

export type TranscriptMetricName = "hydrate" | "project" | "render" | "slow-scroll-frame";

export interface TranscriptMetric {
  name: TranscriptMetricName;
  duration: number;
  sessionId?: string;
  events?: number;
  messages?: number;
  parts?: number;
  domNodes?: number;
}

const metrics: TranscriptMetric[] = [];

/** Records a bounded diagnostic that is visible to DevTools and test harnesses. */
export function recordTranscriptMetric(metric: TranscriptMetric): void {
  metrics.push(metric);
  if (metrics.length > MAX_BUFFERED_METRICS) metrics.splice(0, metrics.length - MAX_BUFFERED_METRICS);

  if (typeof performance !== "undefined" && typeof performance.measure === "function") {
    try {
      const measureName = `puffle:transcript:${metric.name}`;
      performance.clearMeasures(measureName);
      performance.measure(measureName, {
        start: 0,
        duration: metric.duration,
        detail: metric
      });
    } catch {
      // Older Performance implementations do not accept measure options.
    }
  }

  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new window.CustomEvent(TRANSCRIPT_METRIC_EVENT, { detail: metric }));
  }
}

/** Returns a copy so diagnostics cannot mutate the bounded buffer. */
export function readTranscriptMetrics(): readonly TranscriptMetric[] {
  return [...metrics];
}

export function clearTranscriptMetrics(): void {
  metrics.length = 0;
  if (typeof performance === "undefined" || typeof performance.clearMeasures !== "function") return;
  for (const name of METRIC_NAMES) performance.clearMeasures(`puffle:transcript:${name}`);
}

/** Reports only delayed frames, keeping ordinary scrolling free of metric noise. */
export function observeTranscriptScrollFrame(
  startedAt: number,
  context: Omit<TranscriptMetric, "name" | "duration">,
  now = performance.now()
): void {
  const duration = now - startedAt;
  if (duration < SLOW_SCROLL_FRAME_MS) return;
  recordTranscriptMetric({ ...context, duration, name: "slow-scroll-frame" });
}
