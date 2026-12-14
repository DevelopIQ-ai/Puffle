import { consoleReplay } from "./session-replay";

/**
 * Diagnostics for the private website sign-in card. Every property is a number,
 * a boolean or a short enum from the lists below. A value outside its list is
 * dropped, so no email, password, code, website, token or page text can leave.
 */
export type BrowserLoginCardEvent =
  | "state_changed" | "stuck_waiting" | "poll_failed" | "poll_slow" | "submit_result" | "action_clicked" | "error_shown";

const NUMBER_LIMITS = {
  duration_ms: 3_600_000, status: 599, consecutive_failures: 10_000, polls: 100_000, failures: 100_000,
  waiting_ms: 86_400_000, revision: 1_000_000_000, since_mount_ms: 86_400_000, slowest_ms: 3_600_000
} as const;
const BOOLEANS = ["invalid", "editing", "pending", "error_visible", "tab_visible", "continuation_waiting", "website_known"] as const;
const ENUMS = {
  call: ["computer", "check", "prepare", "logins", "submit", "start", "cancel", "retry_save"],
  phase: ["available", "private", "verifying", "checking", "ready", "not_saved", "cancelled", "account_required", "none"],
  form_step: ["email", "email_password", "password", "code", "fields", "browser", "waiting", "none"],
  action: ["open_browser", "cancel", "try_again", "retry_save", "restart", "dismiss"],
  outcome: ["ok", "failed"],
  error_name: ["Error", "TypeError", "AbortError", "ApiError", "SecurityError"],
  message_key: [
    "check_failed", "submit_failed", "submit_changed", "submit_stale", "submit_busy", "submit_slow", "submit_conflict",
    "submit_not_clicked", "submit_not_enabled", "access_failed", "removal_pending", "cancel_failed", "resume_unknown", "lock_failed",
    "dispatch_failed", "retry_save_failed", "restart_failed", "signed_out", "access_denied", "poll_failed", "other"
  ]
} as const;
/** A server failure code is a fixed snake_case token. */
const CODE = /^[a-z][a-z0-9_]{0,31}$/u;

export type BrowserLoginCardProperties = Partial<
  { [K in keyof typeof NUMBER_LIMITS]: number }
  & { [K in typeof BOOLEANS[number]]: boolean }
  & { [K in keyof typeof ENUMS]: typeof ENUMS[K][number] }
  & { failure_code: string }
> & { sessionId?: string };

export function sanitizeBrowserLoginCard(input: BrowserLoginCardProperties): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const record = input as Record<string, unknown>;
  for (const [key, limit] of Object.entries(NUMBER_LIMITS)) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= limit) out[key] = Math.round(value);
  }
  for (const key of BOOLEANS) if (typeof record[key] === "boolean") out[key] = record[key] as boolean;
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const value = record[key];
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) out[key] = value;
  }
  if (typeof record.failure_code === "string" && CODE.test(record.failure_code)) out.failure_code = record.failure_code;
  if (typeof record.sessionId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(record.sessionId)) out.chat_session_id = record.sessionId;
  return out;
}

export function reportBrowserLoginCard(kind: BrowserLoginCardEvent, properties: BrowserLoginCardProperties): void {
  try {
    consoleReplay.captureBrowserLogin({ kind, ...sanitizeBrowserLoginCard({
      ...properties,
      tab_visible: typeof document === "undefined" ? undefined : document.visibilityState === "visible"
    }) });
  } catch { /* Diagnostics must never break sign-in. */ }
}

/** The fixed code the server attached to a failed private sign-in request. */
export function browserLoginFailureCode(cause: unknown): string | undefined {
  const details = (cause as { details?: { code?: unknown } } | null)?.details;
  return typeof details?.code === "string" && CODE.test(details.code) ? details.code : undefined;
}

/** Only an explicit server refusal before credential entry preserves the fields. */
export function browserLoginSubmissionNotStarted(cause: unknown): boolean {
  return (cause as { details?: { credentialSubmissionNotStarted?: unknown } } | null)?.details?.credentialSubmissionNotStarted === true;
}

export function browserLoginHttpStatus(cause: unknown): number | undefined {
  const status = (cause as { status?: unknown } | null)?.status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

export function browserLoginErrorName(cause: unknown): typeof ENUMS.error_name[number] {
  const name = cause instanceof Error ? cause.name : "Error";
  return (ENUMS.error_name as readonly string[]).includes(name) ? name as typeof ENUMS.error_name[number] : "Error";
}

type MessageKey = typeof ENUMS.message_key[number];
const GENERIC_SUBMIT_FAILURE = "Could not confirm that sign-in step. Puffle will check the website before you try again.";
/** Failure codes a person can act on, each with its own message. Unknown codes keep the generic text. */
const SUBMIT_FAILURES: readonly { codes: readonly string[]; message: string; key: MessageKey }[] = [
  { codes: ["website_changed", "browser_changed", "open_page_first", "browser_open_failed", "browser_unavailable", "form_unavailable", "form_changed"],
    message: "The sign-in page in the browser changed or closed. Open the browser, check the page, then try again.", key: "submit_changed" },
  { codes: ["card_expired", "card_changed", "state_changed", "request_fenced", "generation_fenced", "sign_in_stopped", "submission_stopped"],
    message: "This sign-in step is out of date. Puffle refreshed it. Try again.", key: "submit_stale" },
  { codes: ["operation_running", "submission_in_progress"],
    message: "Another sign-in step is still running. Wait a moment, then try again.", key: "submit_busy" },
  { codes: ["lock_timeout", "statement_timeout", "db_conflict", "db_error", "timeout", "admission_failed"],
    message: "Puffle was busy and could not finish that step. Try again in a moment.", key: "submit_slow" },
  { codes: ["account_conflict"],
    message: "A different account is already saved for this website. Remove it under saved website access first.", key: "submit_conflict" },
  { codes: ["button_not_enabled"],
    message: "The website did not enable its button, so Puffle sent nothing. Try again, or finish this step in the browser.", key: "submit_not_enabled" },
  { codes: ["submission_not_confirmed"],
    message: "Puffle could not press the website's button. Finish this step in the browser.", key: "submit_not_clicked" }
];

export function browserLoginSubmitFailure(code: string | undefined): { message: string; key: MessageKey } {
  const match = code === undefined ? undefined : SUBMIT_FAILURES.find(failure => failure.codes.includes(code));
  return match === undefined ? { message: GENERIC_SUBMIT_FAILURE, key: "submit_failed" } : { message: match.message, key: match.key };
}

const ERROR_KEYS: readonly (readonly [string, MessageKey])[] = [
  ["Could not check website sign-in", "check_failed"],
  [GENERIC_SUBMIT_FAILURE, "submit_failed"],
  ["Could not check saved website access", "access_failed"],
  ["Website access removal is pending", "removal_pending"],
  ["Sign-in could not finish", "cancel_failed"],
  ["Signed in. The chat may already have resumed", "resume_unknown"],
  ["Signed in. Could not coordinate", "lock_failed"],
  ["Signed in. Could not send", "dispatch_failed"],
  ["Check the signed-in browser", "retry_save_failed"],
  ["Sign-in could not start again", "restart_failed"],
  ["Puffle is still stopping the task", "restart_failed"],
  ["Sign in to Puffle to continue", "signed_out"],
  ["You don't have access to this browser", "access_denied"],
  ["Open Browser to finish signing in", "poll_failed"],
  ["Open the website in Browser to continue", "poll_failed"],
  ...SUBMIT_FAILURES.map(failure => [failure.message, failure.key] as const)
];
/** The shown error text maps to a fixed key, so the text itself is never sent. */
export function browserLoginErrorKey(message: string): MessageKey {
  return ERROR_KEYS.find(([text]) => message.startsWith(text))?.[1] ?? "other";
}
