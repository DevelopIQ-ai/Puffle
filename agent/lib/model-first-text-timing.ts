import type { LanguageModelV4 } from "@ai-sdk/provider";
import { trace, type Span, type SpanContext } from "@opentelemetry/api";
import type { SpanProcessor } from "@opentelemetry/sdk-trace-base";

const storeKey = Symbol.for("puffle.model-first-text.recording-spans.v1");
const state = globalThis as typeof globalThis & { [storeKey]?: Map<string, Span> };
const recordingSpans = state[storeKey] ??= new Map<string, Span>();
const maxRecordingSpans = 4_096;
const spanKey = (context: SpanContext) => `${context.traceId}:${context.spanId}`;

/** Eve activates a span-context reference, not the recording generation itself. */
export const modelFirstTextTimingSpanProcessor: SpanProcessor = {
  onStart(span) {
    if (span.attributes["gen_ai.operation.name"] !== "chat" || !span.isRecording()) return;
    const key = spanKey(span.spanContext());
    if (!recordingSpans.has(key) && recordingSpans.size >= maxRecordingSpans) {
      recordingSpans.delete(recordingSpans.keys().next().value!);
    }
    recordingSpans.set(key, span);
  },
  onEnd(span) {
    const key = spanKey(span.spanContext());
    if (Object.is(recordingSpans.get(key), span)) recordingSpans.delete(key);
  },
  async forceFlush() {},
  async shutdown() { recordingSpans.clear(); }
};

/** The recording generation span for the model call running now, if any. */
export function activeGenerationSpan(): Span | undefined {
  const active = trace.getActiveSpan();
  const span = active?.isRecording() ? active : active && recordingSpans.get(spanKey(active.spanContext()));
  return span?.isRecording() ? span : undefined;
}

/** Measure provider time to text on Eve's existing per-request generation span. */
export function withModelFirstTextTiming(model: LanguageModelV4): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() { return model.supportedUrls; },
    doGenerate: (call) => model.doGenerate(call),
    async doStream(call) {
      const span = activeGenerationSpan();
      const startedAt = performance.now();
      const result = await model.doStream(call);
      if (!span?.isRecording()) return result;
      let recorded = false;
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            if (!recorded && chunk.type === "text-delta" && chunk.delta.length > 0) {
              recorded = true;
              span.setAttribute("$ai_time_to_first_token", (performance.now() - startedAt) / 1_000);
            }
            controller.enqueue(chunk);
          }
        }))
      };
    }
  };
}
