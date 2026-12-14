import { redactSensitiveText } from "@puffle/memory";

/** Operator classifications are application-owned and never inferred from model prose. */
export const FAILURE_DETAILS = {
  claude_tool_rejected: { reason: "Claude ended its inference step with an unresolved native tool rejection before Puffle execution.", impact: "A tool request was rejected before execution, even though the reply may have completed.", severity: "error" },
  model_call_failed: { reason: "The inference call returned an error and the turn failed.", impact: "The agent turn did not complete.", severity: "error" },
  model_unavailable: { reason: "The model service could not complete inference.", impact: "Agent work could not finish.", severity: "critical" },
  turn_failed: { reason: "The agent turn ended in a terminal failure.", impact: "The requested task did not finish.", severity: "error" },
  session_failed: { reason: "The agent session ended in a terminal failure.", impact: "The session cannot continue its work.", severity: "error" },
  service_unavailable: { reason: "A connected service was unavailable.", impact: "An external service operation did not complete.", severity: "error" },
  operation_timeout: { reason: "The requested operation timed out without completing.", impact: "The requested task did not finish.", severity: "error" },
  tool_failed: { reason: "A tool failure remained unresolved at the end of the task.", impact: "The requested operation did not complete.", severity: "error" },
  connection_auth_failed: { reason: "Authentication to an existing service connection failed.", impact: "Work using that connection could not complete.", severity: "error" },
  reply_error: { reason: "The final reply reports an unresolved failure.", impact: "The requested task was not completed successfully.", severity: "error" },
  missing_connection: { reason: "A required service connection is missing.", impact: "The task needs a service connection.", severity: "quality" },
  capability_limit: { reason: "The requested capability is unavailable.", impact: "The task needs an unsupported capability or permission.", severity: "quality" },
  reply_cannot: { reason: "The final reply reports a limitation that needs review.", impact: "The requested task could not be performed.", severity: "quality" },
  http_5xx: { reason: "The server could not complete an API request.", impact: "A console operation failed.", severity: "error" },
  unhandled_exception: { reason: "The server could not complete an API request.", impact: "A console operation failed.", severity: "error" },
  runtime_timeout: { reason: "The hosting platform terminated a timed-out request.", impact: "An operation exceeded its execution limit.", severity: "critical" },
  quota_exhausted: { reason: "The hosting platform reported an exhausted quota.", impact: "Requests may be blocked until capacity is restored.", severity: "critical" },
  runtime_fatal: { reason: "The hosting platform reported a fatal runtime failure.", impact: "A runtime stopped unexpectedly.", severity: "critical" },
  runtime_oom: { reason: "The hosting platform killed a function at its memory limit.", impact: "A runtime stopped unexpectedly.", severity: "critical" },
  workflow_memory_recovered: { reason: "Workflow requests repeatedly recovered after reaching the memory limit.", impact: "Requests recovered, but recurring memory pressure needs review. Task outcomes are reported separately.", severity: "warning" },
  workflow_request_recovered: { reason: "The workflow request returned a successful proxy response after a runtime failure.", impact: "The request recovered. Task outcomes are reported separately.", severity: "warning" },
  workflow_task_completed: { reason: "The correlated agent task completed and its required deliveries have durable receipts.", impact: "A workflow request timed out, but the verified task and delivery completed.", severity: "warning" },
  workflow_recovery_unconfirmed: { reason: "No successful response was confirmed for this workflow request within five minutes of its last failure.", impact: "Workflow request recovery is unconfirmed. The task outcome is unknown.", severity: "error" },
  daytona_fallback: { reason: "Daytona could not admit a persistent computer, so Puffle used Vercel Sandbox.", impact: "Work continued in a temporary sandbox that may incur Vercel Sandbox charges.", severity: "error" },
  automation_failed: { reason: "An agent reached a failed terminal state.", impact: "An agent did not complete its configured action or delivery.", severity: "error" },
  automation_dispatch_failed: { reason: "The agent dispatcher could not process scheduled work.", impact: "Scheduled work may be delayed or missed.", severity: "error" },
  browser_render_failed: { reason: "The browser error boundary caught a rendering exception.", impact: "A signed-in user could not use the chat view without reloading.", severity: "error" }
} as const;
export type FailureCode = keyof typeof FAILURE_DETAILS;

/** Operator-facing causes are fixed application text, never model-written prose. */
export const INCIDENT_CAUSES = {
  database_connection_pool_closed: "The database connection pool closed abruptly."
} as const;
export type IncidentCauseCode = keyof typeof INCIDENT_CAUSES;
export function incidentCauseCode(value: unknown): IncidentCauseCode | undefined {
  return typeof value === "string" && Object.hasOwn(INCIDENT_CAUSES, value) ? value as IncidentCauseCode : undefined;
}

export const CONSOLE_INCIDENT_CAUSES = {
  control_plane_initialization_timeout: "control-plane initialization timed out",
  database_table_missing: "A required database table is missing.",
  database_column_missing: "A required database column is missing.",
  database_connections_exhausted: "The database connection limit was reached.",
  service_connection_refused: "A required service refused the connection.",
  service_connection_timed_out: "A required service connection timed out.",
  service_connection_reset: "A required service connection was reset.",
  service_name_resolution_failed: "A required service hostname could not be resolved.",
  tenant_provisioning_failed: "The workspace database could not be provisioned.",
  history_repair_unavailable: "The chat history repair service is unavailable.",
  history_repair_failed: "The chat history repair did not complete.",
  image_storage_unavailable: "Chat image storage is unavailable.",
  drive_storage: "Drive file storage is unavailable.",
  slack_oauth_not_configured: "Slack sign-in is not configured on the server.",
  executor_unavailable: "The workspace connection service is unavailable.",
  temporarily_unavailable: "The connection service could not be reached.",
  feedback_unavailable: "The feedback destination is unavailable.",
  feedback_undelivered: "The feedback destination did not accept the message."
} as const;
export type ConsoleIncidentCauseCode = keyof typeof CONSOLE_INCIDENT_CAUSES;
export function consoleIncidentCauseCode(value: unknown): ConsoleIncidentCauseCode | undefined {
  return typeof value === "string" && Object.hasOwn(CONSOLE_INCIDENT_CAUSES, value) ? value as ConsoleIncidentCauseCode : undefined;
}

/**
 * Connectivity and availability causes that usually clear on their own. One
 * occurrence stays on the receipt as evidence but is not worth a page; the
 * incident notifies only after the same problem repeats inside the receipt
 * window.
 */
export const TRANSIENT_INCIDENT_CAUSES: ReadonlySet<string> = new Set<ConsoleIncidentCauseCode>([
  "temporarily_unavailable",
  "service_connection_refused",
  "service_connection_timed_out",
  "service_connection_reset",
  "service_name_resolution_failed",
  "history_repair_unavailable",
  "image_storage_unavailable",
  "drive_storage",
  "executor_unavailable",
  "feedback_unavailable"
]);
export const TRANSIENT_NOTICE_THRESHOLD = 3;

export function consoleExceptionCause(cause: unknown): ConsoleIncidentCauseCode | undefined {
  if (!(cause instanceof Error)) return undefined;
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (typeof current === "object" && current !== null && !seen.has(current) && seen.size < 5) {
    seen.add(current);
    if (current instanceof Error && current.message === "control-plane initialization timed out") return "control_plane_initialization_timeout";
    const error = current as { code?: unknown; cause?: unknown };
    if (error.code === "42P01") return "database_table_missing";
    if (error.code === "42703") return "database_column_missing";
    if (error.code === "53300") return "database_connections_exhausted";
    if (error.code === "ECONNREFUSED") return "service_connection_refused";
    if (error.code === "ETIMEDOUT") return "service_connection_timed_out";
    if (error.code === "ECONNRESET") return "service_connection_reset";
    if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") return "service_name_resolution_failed";
    current = error.cause;
  }
  return undefined;
}

export type IncidentSeverity = "critical" | "error" | "warning" | "quality";
export function failureCode(value: unknown, fallback: FailureCode = "turn_failed"): FailureCode {
  return typeof value === "string" && Object.hasOwn(FAILURE_DETAILS, value) ? value as FailureCode : fallback;
}
export function canonicalFailureCode(value: FailureCode): FailureCode {
  return value === "unhandled_exception" ? "http_5xx" : value;
}

export const INCIDENT_OPERATIONS = ["agent.turn", "agent.session", "automation.run", "automation.dispatch", "console.chat.render", "platform.runtime", "service.connection", "service.action", "browser.action", "computer.action", "memory.operation"] as const;
export type IncidentOperation = typeof INCIDENT_OPERATIONS[number];

export interface IncidentErrorDetail {
  /** Exception class name, e.g. TranscriptBackfillSourceError. */
  name?: string;
  /** Application or library error code, e.g. source_incomplete or a postgres code. */
  code?: string;
  /** The stage of the operation that died, when the failing code reports one. */
  phase?: string;
  /** First line of the error message; emails, tokens and UUIDs are removed. */
  message?: string;
}

const INCIDENT_MESSAGE_MAX = 200;

/** First line only, with emails, JWTs, UUIDs and long key-shaped strings removed. */
export function incidentErrorMessage(value: string | undefined): string | undefined {
  const line = value === undefined ? undefined : redactSensitiveText(value.split("\n", 1)[0]!, true)
    .replace(/[^\s]+@[^\s]+/g, "[email]")
    .replace(/[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+/g, "[jwt]")
    .replace(/\b[A-Za-z0-9_=-]{32,}\b/g, "[token]")
    .trim();
  return line !== undefined && line.length > 0 && line.length <= INCIDENT_MESSAGE_MAX ? line : undefined;
}

const reportedCauses = new WeakSet<Error>();
/** Tags an error the incident pipeline already reported so the request-level hook does not repeat it. */
export function markIncidentCauseReported(cause: Error): void {
  reportedCauses.add(cause);
}
export function wasIncidentCauseReported(cause: unknown): boolean {
  return cause instanceof Error && reportedCauses.has(cause);
}

/** Extracts classified detail from a thrown error; safe for incident properties. */
export function incidentErrorDetail(cause: unknown): IncidentErrorDetail | undefined {
  if (!(cause instanceof Error)) return undefined;
  const coded = cause as Error & { code?: unknown; transcriptCode?: unknown; transcriptPhase?: unknown };
  const code = typeof coded.transcriptCode === "string" ? coded.transcriptCode
    : typeof coded.code === "string" ? coded.code : undefined;
  const phase = typeof coded.transcriptPhase === "string" ? coded.transcriptPhase : undefined;
  return { name: cause.name || "Error", code, phase, message: incidentErrorMessage(cause.message) };
}
