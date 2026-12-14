import { SpanStatusCode, type Attributes, type HrTime } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";

/** A detail span slower than this keeps its own PostHog event. */
export const DETAIL_SPAN_KEEP_MS = 5_000;
const MAX_TRACKED_SPANS = 8_192;

const durationMs = (value: HrTime): number => Array.isArray(value) && value.length === 2
  ? value[0] * 1_000 + value[1] / 1_000_000
  : 0;

/**
 * Executor stages, computer setup steps and sandbox SDK calls. Each one is a
 * separate PostHog event that carries only a name and a duration, and together
 * they are most of the project's AI events.
 */
export function detailSpanKey(name: string): string | undefined {
  const slug = (value: string) => value.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_|_$/gu, "");
  const plugin = /^ai\.puffle\.plugin\.(.+)$/u.exec(name);
  if (plugin) return `puffle.executor.${slug(plugin[1]!)}`;
  const computer = /^ai\.puffle\.computer\.(.+)$/u.exec(name);
  if (computer) return `puffle.computer.${slug(computer[1]!)}`;
  // Sandbox SDK spans are named `Class.method`, such as `Process.executeCommand`.
  if (/^[A-Z][A-Za-z]{1,40}\.[a-z][A-Za-z]{1,60}$/u.test(name)) return `puffle.sandbox.${slug(name)}`;
  return undefined;
}

interface Totals { ms: number; count: number }

function boundedSet<T>(target: Map<string, T>, key: string, value: T): void {
  if (!target.has(key) && target.size >= MAX_TRACKED_SPANS) {
    const oldest = target.keys().next().value;
    if (typeof oldest === "string") target.delete(oldest);
  }
  target.set(key, value);
}

/**
 * Folds fast, successful detail spans into their nearest exported ancestor as
 * `<key>_ms` and `<key>_count` totals, so a tool span still says how long each
 * executor or computer stage took. Failed or slow detail spans stay as their
 * own events, and so does every ancestor of one, so the slow path keeps its
 * tree. Children end before their parents, which is the only order this needs;
 * totals for a parent that never exports are evicted with the bounded map.
 */
export class DetailSpanFolder {
  private readonly pending = new Map<string, Map<string, Totals>>();
  private readonly keep = new Map<string, true>();

  fold(spans: readonly ReadableSpan[]): ReadableSpan[] {
    const ordered = spans.map((span, index) => ({ span, index }))
      .sort((left, right) => durationMs(left.span.endTime) - durationMs(right.span.endTime) || left.index - right.index);
    const dropped = new Set<number>();
    for (const { span, index } of ordered) {
      const context = span.spanContext();
      const id = `${context.traceId}:${context.spanId}`;
      const parent = span.parentSpanContext === undefined ? undefined : `${span.parentSpanContext.traceId}:${span.parentSpanContext.spanId}`;
      const key = detailSpanKey(span.name);
      const totals = this.pending.get(id);
      this.pending.delete(id);
      const forced = this.keep.has(id);
      this.keep.delete(id);
      const fold = key !== undefined && !forced && parent !== undefined
        && span.status.code !== SpanStatusCode.ERROR && durationMs(span.duration) < DETAIL_SPAN_KEEP_MS;
      if (fold) {
        dropped.add(index);
        const merged = totals ?? new Map<string, Totals>();
        const own = merged.get(key) ?? { ms: 0, count: 0 };
        merged.set(key, { ms: own.ms + durationMs(span.duration), count: own.count + 1 });
        const existing = this.pending.get(parent);
        if (existing === undefined) boundedSet(this.pending, parent, merged);
        else for (const [stage, value] of merged) {
          const current = existing.get(stage) ?? { ms: 0, count: 0 };
          existing.set(stage, { ms: current.ms + value.ms, count: current.count + value.count });
        }
        continue;
      }
      if (key !== undefined && parent !== undefined) boundedSet(this.keep, parent, true);
      if (totals !== undefined) {
        const attributes = span.attributes as Attributes;
        let folded = typeof attributes["puffle.detail_spans_folded"] === "number" ? attributes["puffle.detail_spans_folded"] as number : 0;
        for (const [stage, value] of totals) {
          attributes[`${stage}_ms`] = Math.round(value.ms);
          attributes[`${stage}_count`] = value.count;
          folded += value.count;
        }
        attributes["puffle.detail_spans_folded"] = folded;
      }
    }
    return spans.filter((_, index) => !dropped.has(index));
  }
}
