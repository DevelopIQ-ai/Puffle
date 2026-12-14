import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import type { ExecutorStageObserver } from "@puffle/executor";

export interface PluginTraceScope {
  readonly orgId: string;
  readonly sessionId?: string;
  readonly callId?: string;
  readonly integration?: string;
}

const SLOW_STEP_MS = 1_000;

function scopeAttributes(scope: PluginTraceScope): Record<string, string> {
  return {
    "ai.settings.context.puffle.organization": scope.orgId,
    ...(scope.sessionId === undefined ? {} : { "ai.settings.context.puffle.session": scope.sessionId }),
    ...(scope.callId === undefined ? {} : { "gen_ai.tool.call.id": scope.callId }),
    ...(scope.integration === undefined ? {} : { "puffle.plugin.integration": scope.integration })
  };
}

function logStep(step: string, scope: PluginTraceScope, latencyMs: number, failed: boolean, ids: { traceId: string; spanId: string }, extra: Record<string, string | number> = {}): void {
  if (!failed && latencyMs < SLOW_STEP_MS) return;
  console.info(JSON.stringify({
    event: "plugin_step", step, ...scope, ...extra, latency_ms: latencyMs,
    status: failed ? "failed" : "completed", trace_id: ids.traceId, span_id: ids.spanId
  }));
}

const FAILURE_MESSAGE_LIMIT = 300;

/** The error's class and first line, bounded. A step's own error carries no connector arguments or credentials. */
function stepFailure(step: string, cause: unknown): string {
  const name = cause instanceof Error ? cause.name : typeof cause;
  const message = cause instanceof Error ? cause.message.split("\n", 1)[0]!.trim() : "";
  const text = message.length > 0 ? `${name}: ${message}` : `plugin ${step} failed (${name})`;
  return text.length > FAILURE_MESSAGE_LIMIT ? `${text.slice(0, FAILURE_MESSAGE_LIMIT - 3)}...` : text;
}

/** The executor reports only that a stage failed, so the message names the stage and its target. */
function stageFailure(stage: string, timing: { readonly app?: string; readonly tool?: string }): string {
  const target = [timing.app, timing.tool].filter((part): part is string => part !== undefined).join(".");
  return `plugin ${stage} failed${target.length > 0 ? ` for ${target}` : ""}`;
}

/** Timing metadata only. Connector arguments, results and credentials stay out. */
export async function tracePluginStep<T>(step: string, scope: PluginTraceScope, work: () => Promise<T>): Promise<T> {
  return trace.getTracer("puffle.plugins").startActiveSpan(`ai.puffle.plugin.${step}`, async span => {
    span.setAttributes(scopeAttributes(scope));
    const started = performance.now();
    let failed = false;
    try {
      return await work();
    } catch (cause) {
      failed = true;
      span.setStatus({ code: SpanStatusCode.ERROR, message: stepFailure(step, cause) });
      throw cause;
    } finally {
      const latencyMs = Math.round(performance.now() - started);
      span.setAttribute("puffle.plugin.step_ms", latencyMs);
      const { traceId, spanId } = span.spanContext();
      span.end();
      logStep(step, scope, latencyMs, failed, { traceId, spanId });
    }
  });
}

/**
 * The stages one stage encloses. `tool_call` is the SDK's whole call, so it
 * contains the approval decision and the runner round trips it made; the
 * children are not additive with their parent. Account resolution, worker
 * loading, provider latency and decoding are still inside `tool_call`
 * minus its children.
 */
const ENCLOSES: Partial<Record<string, string>> = {
  tool_call: "call_profile,call_prepare,provider_observe,approval_context,approval_policy,call_dispatch,runtime_call,runner_rpc",
  call_dispatch: "runtime_call,runner_rpc",
  discovery_list: "runtime_inspect,runner_rpc",
  approval_context: "runtime_inspect,runner_rpc",
  runtime_inspect: "runner_rpc",
  runtime_call: "runner_rpc",
  runtime_build: "runner_rpc"
};

export interface PluginStageObserver extends ExecutorStageObserver {
  /**
   * Parent later stages under the plugin step active now. The executor is
   * opened in one step (`execution_open`) and used in another
   * (`execution_drive`), so the caller attaches inside the step that does
   * the work, or the stages land under the open.
   */
  attach(): void;
}

/**
 * Records the executor's internal stages (catalog discovery, the provider
 * call, approval resolution, each runner round trip) as spans under the
 * plugin step attached most recently. The SDK reports a stage after it
 * finishes, from inside its own fibers, so the span is written with the
 * stage's real start and end times rather than opened around it, and the
 * parent is the attached context, not whatever is active at report time.
 */
export function pluginStageObserver(scope: PluginTraceScope, fixedParent = false): PluginStageObserver {
  let parent = context.active();
  const tracer = trace.getTracer("puffle.plugins");
  const observe = ((stage, timing) => {
    const latencyMs = Math.max(0, timing.endedAt - timing.startedAt);
    const span = tracer.startSpan(`ai.puffle.plugin.${stage}`, { startTime: timing.startedAt }, parent);
    const encloses = ENCLOSES[stage];
    span.setAttributes({
      ...scopeAttributes(scope),
      "puffle.plugin.step_ms": latencyMs,
      ...(encloses === undefined ? {} : { "puffle.plugin.encloses": encloses }),
      ...(timing.app === undefined ? {} : { "puffle.plugin.app": timing.app }),
      ...(timing.tool === undefined ? {} : { "puffle.plugin.tool": timing.tool }),
      ...(timing.connectMs === undefined ? {} : { "puffle.plugin.connect_ms": timing.connectMs })
    });
    if (!timing.ok) span.setStatus({ code: SpanStatusCode.ERROR, message: stageFailure(stage, timing) });
    const { traceId, spanId } = span.spanContext();
    span.end(timing.endedAt);
    logStep(stage, scope, latencyMs, !timing.ok, { traceId, spanId }, {
      ...(timing.app === undefined ? {} : { app: timing.app }),
      ...(timing.tool === undefined ? {} : { tool: timing.tool }),
      ...(timing.connectMs === undefined ? {} : { connect_ms: timing.connectMs })
    });
  }) as PluginStageObserver;
  observe.attach = () => { if (!fixedParent) parent = context.active(); };
  return observe;
}
