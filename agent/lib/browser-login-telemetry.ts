import { AsyncLocalStorage } from "node:async_hooks";
import { errorAlertEnvironment } from "./error-alert-routing.ts";
import { type PostHogEventSink } from "./posthog-events.ts";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";

/**
 * Metadata about private website sign-in requests. No email, password, code,
 * token, page text, cookie or exception prose is ever accepted: every field is
 * an enum, a boolean, a bounded count or a sanitized host or path.
 */
export type BrowserLoginAction = "prepare" | "submit" | "check" | "start" | "done" | "cancel" | "restart";

export const BROWSER_LOGIN_STAGES = [
  "request", "owner", "token", "state", "browser", "start_login", "open_target", "claim_lease",
  "cdp_form_read", "cdp_submit", "confirm", "cdp_check", "complete", "lease", "work"
] as const;
export type BrowserLoginStage = typeof BROWSER_LOGIN_STAGES[number];

export const BROWSER_LOGIN_FAILURE_CODES = [
  "read_only", "ownership_unverified", "access_withdrawn", "unavailable", "admission_failed", "invalid_request",
  "open_page_first", "form_unavailable", "card_expired", "card_changed", "browser_changed", "website_changed",
  "account_changed", "account_conflict", "fields_changed", "email_invalid", "password_missing", "code_missing",
  "sign_in_stopped", "state_changed", "request_fenced", "operation_running", "submission_in_progress",
  "submission_stopped", "submission_not_confirmed", "browser_open_failed", "browser_unavailable", "no_sign_in",
  "owner_required", "generation_fenced", "lock_timeout", "statement_timeout", "db_conflict", "db_error", "timeout",
  "button_not_enabled", "form_changed", "unknown"
] as const;
export type BrowserLoginFailureCode = typeof BROWSER_LOGIN_FAILURE_CODES[number];

const MESSAGE_CODES: readonly (readonly [RegExp, BrowserLoginFailureCode])[] = [
  [/^Private browser ownership could not be verified\.$/u, "ownership_unverified"],
  [/^Private browser access was withdrawn/u, "access_withdrawn"],
  [/^Open the website sign-in page first\.$/u, "open_page_first"],
  [/^Website form unavailable\.$/u, "form_unavailable"],
  [/^Invalid (?:private )?sign-in request\.$/u, "invalid_request"],
  [/^Sign-in card expired\.$/u, "card_expired"],
  [/^Sign-in card changed\.$/u, "card_changed"],
  [/^Sign-in browser changed\.$/u, "browser_changed"],
  [/^Sign-in website changed\.$/u, "website_changed"],
  [/^Sign-in account changed\.$/u, "account_changed"],
  [/^A different account is already confirmed/u, "account_conflict"],
  [/^Sign-in fields changed\.$/u, "fields_changed"],
  [/^Enter your email(?: or username)?\.$/u, "email_invalid"],
  [/^Enter your password\.$/u, "password_missing"],
  [/^Enter the verification code\.$/u, "code_missing"],
  [/^Private sign-in was stopped\.$/u, "sign_in_stopped"],
  [/^Sign-in state changed\.$/u, "state_changed"],
  [/^Sign-in request was fenced\.$/u, "request_fenced"],
  [/^A browser operation is still running/u, "operation_running"],
  [/^The browser is paused or another operation is running\.$/u, "operation_running"],
  [/^Sign-in submission is already in progress\.$/u, "submission_in_progress"],
  [/^Sign-in submission was stopped\.$/u, "submission_stopped"],
  [/^Website sign-in was not confirmed\.$/u, "submission_not_confirmed"],
  [/^The private sign-in browser could not be opened\.$/u, "browser_open_failed"],
  [/^The private browser is unavailable\.$/u, "browser_unavailable"],
  [/^There is no private sign-in to complete\.$/u, "no_sign_in"],
  [/^Private sign-in needs its human owner\.$/u, "owner_required"]
];

/** Maps a thrown error to a fixed code. The error text is matched, never exported. */
export function classifyBrowserLoginFailure(cause: unknown): BrowserLoginFailureCode {
  if (!(cause instanceof Error)) return "unknown";
  const code = (cause as Error & { code?: unknown }).code;
  if (typeof code === "string") {
    // A code the application set itself on an error it threw.
    if ((BROWSER_LOGIN_FAILURE_CODES as readonly string[]).includes(code)) return code as BrowserLoginFailureCode;
    if (code === "browser_profile_busy") return "browser_unavailable";
    if (code === "55P03") return "lock_timeout";
    if (code === "57014") return "statement_timeout";
    if (code === "40001" || code === "40P01") return "db_conflict";
    if (/^[0-9A-Z]{5}$/u.test(code)) return "db_error";
  }
  if (cause.name === "BrowserGenerationFenced") return "generation_fenced";
  if (cause.name === "AbortError" || cause.name === "TimeoutError") return "timeout";
  for (const [pattern, mapped] of MESSAGE_CODES) if (pattern.test(cause.message)) return mapped;
  return "unknown";
}

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;
/** Hostname only. A malformed value is dropped rather than repaired. */
export function safeHost(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const host = new URL(value.includes("://") ? value : `https://${value}`).hostname.toLowerCase();
    return HOST.test(host) ? host : undefined;
  } catch { return undefined; }
}

/**
 * Path without query or fragment. Only lowercase words such as `login` or
 * `sign-in` pass through. Anything with a digit, capital or symbol may be a
 * token or an identifier and becomes a placeholder.
 */
export function safePagePath(pathname: string | null | undefined): string | undefined {
  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.length > 2_048) return undefined;
  const segments = pathname.split("/").slice(1, 9).map(segment => {
    if (segment === ":id" || segment === ":x" || segment === ":long") return segment;
    if ((segment === "" || /^[a-z]+(?:[-_][a-z]+)*$/u.test(segment)) && segment.length <= 30) return segment;
    if (/^[0-9a-f-]{12,}$/iu.test(segment) || /\d{4,}/u.test(segment)) return ":id";
    return segment.length > 30 ? ":long" : ":x";
  });
  return `/${segments.join("/")}`.slice(0, 120);
}

type Scalar = string | number | boolean;
const bounded = (value: unknown, maximum: number): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : undefined;

const PHASES = new Set(["available", "private", "verifying", "checking", "ready", "not_saved", "cancelled", "account_required"]);
const FORM_STEPS = new Set(["email", "email_password", "password", "code", "fields", "browser", "waiting"]);
const WAITING_REASONS = new Set([
  "checking", "operation_pending", "startup_token", "cancellation_pending", "stopping", "submitted_form_unchanged"
]);
const CDP_ERRORS = new Set(["timeout", "other"]);
const SUBMIT_RESULTS = new Set(["clicked", "page_changed", "fields_missing", "not_enabled", "unknown"]);

/** Facts a library function may attach to the current request's trace. */
export interface BrowserLoginTraceFields {
  readonly phaseBefore?: string;
  readonly phaseAfter?: string;
  readonly revisionBefore?: number;
  readonly revisionAfter?: number;
  readonly browserGeneration?: number;
  readonly browserActive?: boolean;
  readonly formStep?: string;
  readonly formInvalid?: boolean;
  readonly waitingReason?: string;
  readonly initial?: boolean;
  readonly website?: string;
  readonly pageHost?: string;
  readonly pagePath?: string;
  readonly candidateCount?: number;
  readonly submitDisabled?: boolean;
  readonly inputFilled?: boolean;
  readonly inputFocused?: boolean;
  readonly alertVisible?: boolean;
  readonly targetFound?: boolean;
  readonly originMatches?: boolean;
  readonly submitClicked?: boolean;
  readonly submitResult?: string;
  readonly accountMatch?: boolean;
  readonly cdpError?: string;
  readonly browserReused?: boolean;
}

export interface BrowserLoginTraceScope {
  readonly orgId: string;
  readonly sessionId: string;
  readonly memberId?: string;
}

let sinkOverride: ((scope: BrowserLoginTraceScope) => PostHogEventSink | undefined) | undefined;
/** Test seam: route tests share a module cache, so a module mock cannot swap the sink. */
export function setBrowserLoginSinkForTests(factory: typeof sinkOverride): void {
  sinkOverride = factory;
}

const inflight = new Map<string, number>();
let inflightTotal = 0;
const lastSignature = new Map<string, { signature: string; quiet: number }>();
const QUIET_POLLS = 8;

/**
 * One trace per login request. Library code reaches it through
 * `browserLoginTrace()`, so no function signature has to carry it.
 */
export class BrowserLoginTrace {
  private readonly startedAt = performance.now();
  private readonly marks = new Map<BrowserLoginStage, number>();
  private readonly timings = new Map<BrowserLoginStage, number>();
  private readonly fields: Record<string, Scalar> = {};
  private current: BrowserLoginStage = "request";
  private finished = false;
  private readonly inflightSession: number;
  private readonly inflightProcess: number;

  constructor(
    readonly scope: BrowserLoginTraceScope,
    readonly action: BrowserLoginAction,
    private readonly sink: PostHogEventSink | undefined = sinkOverride === undefined ? diagnosticPostHogEventSink(scope) : sinkOverride(scope),
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    inflight.set(scope.sessionId, (inflight.get(scope.sessionId) ?? 0) + 1);
    inflightTotal += 1;
    this.inflightSession = inflight.get(scope.sessionId)!;
    this.inflightProcess = inflightTotal;
  }

  /** The last stage entered is the stage that failed when the request throws. */
  stage(name: BrowserLoginStage): void {
    if (!BROWSER_LOGIN_STAGES.includes(name)) return;
    this.current = name;
    this.marks.set(name, performance.now() - this.startedAt);
  }

  /** Times one stage. A throw still records its duration. */
  async time<T>(name: BrowserLoginStage, work: () => PromiseLike<T>): Promise<T> {
    this.stage(name);
    const started = performance.now();
    try { return await work(); }
    finally { this.timings.set(name, Math.round(performance.now() - started)); }
  }

  note(values: BrowserLoginTraceFields): void {
    const set = (key: string, value: Scalar | undefined) => { if (value !== undefined) this.fields[key] = value; };
    const phase = (value: string | undefined) => value !== undefined && PHASES.has(value) ? value : undefined;
    set("phase_before", phase(values.phaseBefore));
    set("phase_after", phase(values.phaseAfter));
    set("revision_before", bounded(values.revisionBefore, 1e9));
    set("revision_after", bounded(values.revisionAfter, 1e9));
    set("browser_generation", bounded(values.browserGeneration, 1e9));
    set("browser_active", values.browserActive);
    set("form_step", values.formStep !== undefined && FORM_STEPS.has(values.formStep) ? values.formStep : undefined);
    set("form_invalid", values.formInvalid);
    set("waiting_reason", values.waitingReason !== undefined && WAITING_REASONS.has(values.waitingReason) ? values.waitingReason : undefined);
    set("initial_submit", values.initial);
    set("website_host", safeHost(values.website));
    set("page_host", safeHost(values.pageHost));
    set("page_path", values.pagePath === undefined ? undefined : safePagePath(values.pagePath));
    set("candidate_count", bounded(values.candidateCount, 64));
    set("submit_disabled", values.submitDisabled);
    set("input_filled", values.inputFilled);
    set("input_focused", values.inputFocused);
    set("alert_visible", values.alertVisible);
    set("target_found", values.targetFound);
    set("origin_matches", values.originMatches);
    set("submit_clicked", values.submitClicked);
    set("submit_result", values.submitResult !== undefined && SUBMIT_RESULTS.has(values.submitResult) ? values.submitResult : undefined);
    set("account_match", values.accountMatch);
    set("cdp_error", values.cdpError !== undefined && CDP_ERRORS.has(values.cdpError) ? values.cdpError : undefined);
    set("browser_reused", values.browserReused);
  }

  /** Request-level stage boundaries, kept apart from library stage timings. */
  mark(name: "lease" | "work"): void {
    this.marks.set(name, performance.now() - this.startedAt);
  }

  finish(httpStatus = 200): void {
    this.emit("ok", undefined, httpStatus);
  }

  /** Records a classified failure and returns its code. */
  fail(cause: unknown, httpStatus = 409, override?: BrowserLoginFailureCode): BrowserLoginFailureCode {
    const code = override ?? classifyBrowserLoginFailure(cause);
    this.emit("failed", code, httpStatus);
    return code;
  }

  /** Releases the in-flight count when a request ends without an outcome to report. */
  abandon(): void {
    if (this.finished) return;
    this.finished = true;
    const remaining = (inflight.get(this.scope.sessionId) ?? 1) - 1;
    if (remaining <= 0) inflight.delete(this.scope.sessionId); else inflight.set(this.scope.sessionId, remaining);
    inflightTotal = Math.max(0, inflightTotal - 1);
  }

  /** A failure the route decided itself, before any library code ran. */
  reject(code: BrowserLoginFailureCode, httpStatus: number): void {
    this.emit("failed", code, httpStatus);
  }

  private emit(outcome: "ok" | "failed", failureCode: BrowserLoginFailureCode | undefined, httpStatus: number): void {
    if (this.finished) return;
    this.finished = true;
    const remaining = (inflight.get(this.scope.sessionId) ?? 1) - 1;
    if (remaining <= 0) inflight.delete(this.scope.sessionId); else inflight.set(this.scope.sessionId, remaining);
    inflightTotal = Math.max(0, inflightTotal - 1);
    if (this.sink === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(this.scope.orgId)) return;
    const durationMs = Math.round(performance.now() - this.startedAt);
    const leaseMs = this.marks.get("lease") !== undefined && this.marks.get("work") !== undefined ? Math.round(this.marks.get("work")! - this.marks.get("lease")!) : undefined;
    const workMs = this.marks.get("work") !== undefined ? Math.round(performance.now() - this.startedAt - this.marks.get("work")!) : undefined;
    if (outcome === "ok" && !this.worthEmitting()) return;
    const sessionId = /^[A-Za-z0-9_.:@-]{1,256}$/u.test(this.scope.sessionId) ? this.scope.sessionId : undefined;
    const release = this.env.PUFFLE_RELEASE_SHA ?? this.env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
    const stageMs: Record<string, number> = {};
    for (const [name, ms] of this.timings) stageMs[`stage_ms_${name}`] = ms;
    try {
      this.sink.capture({
        distinctId: `org:${this.scope.orgId}:browser_login`,
        event: "browser_login_action",
        properties: {
          puffle_organization_id: this.scope.orgId,
          environment: errorAlertEnvironment(this.env),
          release: /^[A-Za-z0-9_.:-]{1,160}$/u.test(release) ? release : "unknown",
          ...(sessionId === undefined ? {} : { chat_id: sessionId, $ai_session_id: sessionId }),
          action: this.action,
          outcome,
          http_status: httpStatus,
          stage: this.current,
          ...(failureCode === undefined ? {} : { failure_code: failureCode }),
          duration_ms: durationMs,
          ...(leaseMs === undefined ? {} : { lease_ms: leaseMs }),
          ...(workMs === undefined ? {} : { work_ms: workMs }),
          inflight_session: this.inflightSession,
          inflight_process: this.inflightProcess,
          ...stageMs,
          ...this.fields,
          $process_person_profile: false
        },
        groups: { organization: this.scope.orgId },
        disableGeoip: true
      });
    } catch { return; }
  }

  /**
   * A poll that finds the same state as the last one carries no news. Emit it
   * only when the state changes, and once every few quiet polls so a long wait
   * still shows up with its duration.
   */
  private worthEmitting(): boolean {
    if (this.action !== "prepare" && this.action !== "check") return true;
    const signature = [this.action, ...["phase_after", "form_step", "waiting_reason", "account_match", "form_invalid",
      "input_filled", "submit_disabled", "alert_visible", "page_path", "cdp_error"].map(key => String(this.fields[key] ?? ""))].join("|");
    const previous = lastSignature.get(this.scope.sessionId);
    if (previous !== undefined && previous.signature === signature && previous.quiet < QUIET_POLLS) {
      previous.quiet += 1;
      return false;
    }
    if (lastSignature.size >= 512 && !lastSignature.has(this.scope.sessionId)) lastSignature.delete(lastSignature.keys().next().value!);
    lastSignature.set(this.scope.sessionId, { signature, quiet: 0 });
    return true;
  }
}

const storage = new AsyncLocalStorage<BrowserLoginTrace>();

export function withBrowserLoginTrace<T>(trace: BrowserLoginTrace, work: () => Promise<T>): Promise<T> {
  return storage.run(trace, work);
}

/** The trace of the request currently being served, if any. */
export function browserLoginTrace(): BrowserLoginTrace | undefined {
  return storage.getStore();
}

/** Test seam for the quiet-poll state. */
export function resetBrowserLoginTelemetryForTests(): void {
  inflight.clear();
  inflightTotal = 0;
  lastSignature.clear();
}
