import { trace } from "@opentelemetry/api";
import type { runExecutorOperation } from "./executor.ts";
import { inExecutorOperationBatch } from "./executor-operation-scope.ts";

type ExecutorOperationResult = Awaited<ReturnType<typeof runExecutorOperation>>;

/**
 * The executor outcome on the active `run` tool span, so a trace says why a
 * call ended without a separate event: status, effect, replay, failure code and
 * origin, and the stage timings. Enum values and counts only; the connector's
 * result and its error text stay in the tool result.
 */
export function recordExecutorOutcome(
  properties: { integration: string; tool: string; status: string; total_ms: number; preflight_ms: number; replay_ms: number; execution_ms: number },
  operation: ExecutorOperationResult | undefined
): void {
  // A batch's operations share one tool span; the batch records one summary.
  if (inExecutorOperationBatch()) return;
  const run = operation?.status === "attempted" ? operation.run : undefined;
  const failure = run?.status === "failed" ? run.failure : undefined;
  try {
    trace.getActiveSpan()?.setAttributes({
      "puffle.executor.integration": properties.integration,
      "puffle.executor.operation": properties.tool,
      "puffle.executor.status": properties.status,
      "puffle.executor.total_ms": properties.total_ms,
      "puffle.executor.preflight_ms": properties.preflight_ms,
      "puffle.executor.replay_ms": properties.replay_ms,
      "puffle.executor.execution_ms": properties.execution_ms,
      ...(operation !== undefined && "effect" in operation ? { "puffle.executor.effect": operation.effect } : {}),
      ...(operation?.status === "attempted" && operation.replayed === true ? { "puffle.executor.replayed": true } : {}),
      ...(operation?.status === "not_started" && operation.dependencyFailureCode !== undefined
        ? { "puffle.executor.failure_code": operation.dependencyFailureCode } : {}),
      ...(failure === undefined ? {} : {
        "puffle.executor.failure_code": failure.code,
        "puffle.executor.failure_origin": failure.origin,
        "puffle.executor.failure_retryable": failure.retryable
      }),
      ...(run?.retrySafe === undefined ? {} : { "puffle.executor.retry_safe": run.retrySafe }),
      ...(run?.status === "completed" && run.connectedServiceFailures?.length
        ? { "puffle.executor.connected_service_failures": run.connectedServiceFailures.length } : {})
    });
  } catch {
    // A trace attribute never decides the operation's result.
  }
}

/** One consistent outcome for a read batch on its tool span. */
export function recordExecutorBatchOutcome(outcomes: readonly { connection: string; ok: boolean; actionFailure?: { dependencyFailureCode?: string } }[]): void {
  const failed = outcomes.filter(outcome => !outcome.ok);
  const unique = (values: (string | undefined)[]) => [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))].sort();
  try {
    trace.getActiveSpan()?.setAttributes({
      "puffle.executor.status": failed.length === 0 ? "completed" : failed.length === outcomes.length ? "failed" : "partial",
      "puffle.executor.operations": outcomes.length,
      "puffle.executor.failed_operations": failed.length,
      "puffle.executor.integrations": unique(outcomes.map(outcome => outcome.connection.split(".")[0])),
      ...(failed.length === 0 ? {} : { "puffle.executor.failure_codes": unique(failed.map(outcome => outcome.actionFailure?.dependencyFailureCode)) })
    });
  } catch {
    // A trace attribute never decides the batch's result.
  }
}
