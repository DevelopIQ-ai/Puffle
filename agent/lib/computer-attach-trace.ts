import { SpanStatusCode, trace } from "@opentelemetry/api";

/**
 * Timing for every step between a tool asking for the session computer and the
 * computer answering. Each step is a child span of the active Eve tool span,
 * named `ai.puffle.computer.<step>` so PostHog shows it inside the turn's
 * trace, and a JSON line on stdout so the Vercel runtime log has it too.
 */
export interface ComputerStepScope {
  readonly orgId: string;
  readonly sessionId?: string;
}

export class ComputerStepTimeoutError extends Error {
  constructor(readonly step: string, readonly timeoutMs: number) {
    super(`computer ${step} did not finish within ${String(Math.round(timeoutMs / 1_000))}s`);
    this.name = "ComputerStepTimeoutError";
  }
}

/** A step is only worth its own span once it is slower than a fast database call. */
export const COMPUTER_STEP_LOG_THRESHOLD_MS = 1_000;

/** Control-plane and database lookups that should answer in well under a second. */
export const COMPUTER_LOOKUP_TIMEOUT_MS = 30_000;

const tracer = () => trace.getTracer("puffle.computer");

function withTimeout<T>(step: string, timeoutMs: number, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ComputerStepTimeoutError(step, timeoutMs)), timeoutMs);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); }
    );
  });
}

export interface ComputerStepRecord {
  readonly event: "computer_step";
  readonly step: string;
  readonly orgId: string;
  readonly sessionId?: string;
  readonly latencyMs: number;
  readonly outcome: "ok" | "absent" | "failed" | "timeout";
  readonly error?: string;
}

export function computerStepRecord(
  step: string,
  scope: ComputerStepScope,
  latencyMs: number,
  error: unknown,
  absent = false
): ComputerStepRecord {
  const outcome = error === undefined ? "ok" : absent ? "absent" : error instanceof ComputerStepTimeoutError ? "timeout" : "failed";
  return {
    event: "computer_step",
    step,
    orgId: scope.orgId,
    ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
    latencyMs,
    outcome,
    ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) })
  };
}

/**
 * Runs one attach step inside a span, records how long it took, and, when
 * `timeoutMs` is given, fails the step instead of letting the chat wait on a
 * lookup that never answers. The underlying call is not cancelled; the caller's
 * own cleanup runs as for any other failure.
 */
export async function traceComputerStep<T>(
  step: string,
  scope: ComputerStepScope,
  work: () => Promise<T>,
  timeoutMs?: number,
  /** A failure the caller expects and handles, such as no computer yet on first use. */
  expectedMiss?: (error: unknown) => boolean
): Promise<T> {
  return tracer().startActiveSpan(`ai.puffle.computer.${step}`, async (span) => {
    span.setAttribute("puffle.computer.step", step);
    span.setAttribute("ai.settings.context.puffle.organization", scope.orgId);
    if (scope.sessionId !== undefined) span.setAttribute("ai.settings.context.puffle.session", scope.sessionId);
    const startedAt = Date.now();
    let failure: unknown;
    let absent = false;
    try {
      const pending = work();
      return timeoutMs === undefined ? await pending : await withTimeout(step, timeoutMs, pending);
    } catch (error) {
      failure = error;
      absent = !(error instanceof ComputerStepTimeoutError) && expectedMiss?.(error) === true;
      if (absent) span.setAttribute("puffle.computer.outcome", "absent");
      else span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      const latencyMs = Date.now() - startedAt;
      span.setAttribute("puffle.computer.step_ms", latencyMs);
      span.end();
      if ((failure !== undefined && !absent) || latencyMs >= COMPUTER_STEP_LOG_THRESHOLD_MS) {
        console.info(JSON.stringify(computerStepRecord(step, scope, latencyMs, failure, absent)));
      }
    }
  });
}
