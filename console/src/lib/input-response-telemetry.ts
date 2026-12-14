import { chatTraceId } from "../../../agent/lib/chat-trace-contract";
import { ApiError } from "./console-api";
import { consoleReplay } from "./session-replay";

export type InputResponsePath = "agent_run_handoff" | "eve_response";
export type InputResponseStep = InputResponsePath | "stream_confirmation" | "replay_reconciliation";

export function reportInputResponseFailure(cause: unknown, input: {
  readonly sessionId?: string;
  readonly requestCount: number;
  readonly path: InputResponsePath;
  readonly step: InputResponseStep;
  readonly delivery: "rejected" | "unconfirmed";
  readonly startedAt: number;
}): void {
  try {
    const error = cause instanceof Error ? cause : undefined;
    const candidate = error as (Error & { status?: unknown; statusCode?: unknown }) | undefined;
    const status = typeof candidate?.status === "number" ? candidate.status
      : typeof candidate?.statusCode === "number" ? candidate.statusCode
      : Number(error?.message.match(/\b(?:http|status)\s*(\d{3})\b/i)?.[1]);
    const httpStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
    const errorName = cause instanceof ApiError ? "ApiError"
      : ["Error", "TypeError", "AbortError", "TimeoutError", "SessionExpiredError", "SessionTokenLookupError"].includes(error?.name ?? "")
        ? error!.name : "unknown";
    const reason = httpStatus !== undefined ? "http" : errorName === "AbortError" ? "aborted"
      : errorName === "TimeoutError" ? "timeout" : errorName === "TypeError" ? "type_error" : "unavailable";
    // Exception prose and stacks can contain answers or response bodies.
    consoleReplay.captureException(new Error(`input_response_failed:${reason}`), {
      surface: "question_answer",
      delivery_path: input.path,
      step: input.step,
      delivery_state: input.delivery,
      chat_id: chatTraceId(input.sessionId) ? input.sessionId : undefined,
      request_count: input.requestCount,
      reason,
      error_name: errorName,
      http_status: httpStatus,
      elapsed_ms: Math.max(0, Math.round(performance.now() - input.startedAt)),
      page_visibility: typeof document === "undefined" ? "unknown" : document.visibilityState
    });
  } catch { /* Diagnostics must not change answer delivery or recovery. */ }
}
