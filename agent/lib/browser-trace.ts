import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { trace as otel } from "@opentelemetry/api";
import { redactPrompt } from "./posthog-prompt-redaction.ts";
import { errorAlertEnvironment } from "./error-alert-routing.ts";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";
import type { PostHogEventSink } from "./posthog-events.ts";

/**
 * One correlated record of everything the runtime does for a browser: each
 * tool call, its preparation, the provider requests, the relay, the Harness
 * runs and their cleanup. Library code reaches the active trace through
 * AsyncLocalStorage, so no signature has to carry it.
 *
 * PostHog receives three events that share `browser_trace_id`, `chat_id` and,
 * for a tool call, `browser_call_id` (the Eve tool call id):
 *
 * - `browser_call`: one per tool call, with the returned code and the step
 *   that failed or ran last.
 * - `browser_step`: one per timed operation, with its parent, duration,
 *   outcome and the error that ended it.
 * - `browser_event`: an instant fact, such as a relay closing and why.
 *
 * Field values are numbers, booleans or short strings. Strings pass the
 * credential redactor, and URLs are reduced to their origin, or dropped
 * entirely for the browser provider, whose URLs are bearer credentials.
 * Nothing here ever reaches the model, and emission never blocks or fails the
 * operation it describes.
 */
export interface BrowserTraceScope {
  readonly orgId: string;
  readonly sessionId?: string;
  /** The verified principal that owns the browser, never a model argument. Used only to route the events. */
  readonly memberId?: string;
}

export type BrowserTraceValue = string | number | boolean | null | undefined;
export type BrowserTraceFields = Readonly<Record<string, BrowserTraceValue>>;

export interface BrowserTraceRoot {
  readonly scope: BrowserTraceScope;
  /** Where the work started, such as `tool`, `viewer.open` or `sweep.idle_stop`. */
  readonly source: string;
  readonly callId?: string;
  readonly turnId?: string;
  readonly fields?: BrowserTraceFields;
}

interface TraceState {
  readonly traceId: string;
  readonly source: string;
  readonly scope: BrowserTraceScope;
  readonly callId?: string;
  readonly turnId?: string;
  readonly aiTraceId?: string;
  readonly sink: PostHogEventSink | undefined;
  readonly startedAt: number;
  seq: number;
  steps: number;
  errors: number;
  lastStep?: string;
  failedStep?: string;
  failure?: Record<string, string>;
  /* Removes values the runtime holds for this chat, such as saved passwords
     and private inputs, from every text field before it is cut to length. */
  scrub?: (text: string) => string;
}

interface TraceContext {
  readonly state: TraceState;
  readonly parentStepId: string | null;
  readonly path: string;
}

const storage = new AsyncLocalStorage<TraceContext>();
const ORG = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ID = /^[A-Za-z0-9_.:@-]{1,256}$/u;
const KEY = /^[a-z][a-z0-9_]{0,47}$/u;
const NAME = /^[a-z][a-z0-9_.-]{0,79}$/u;
const TEXT_LIMIT = 500;
const STACK_LIMIT = 1_500;
const PROVIDER_HOST = /(?:^|\.)browser-use\.com$/iu;
const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s"'<>`]+/giu;

const UNTRACED_REPEAT_MS = 60_000;
const untracedRecent = new Map<string, number>();

let sinkOverride: ((scope: BrowserTraceScope) => PostHogEventSink | undefined) | undefined;
/** Test seam: tests share a module cache, so a module mock cannot swap the sink. */
export function setBrowserTraceSinkForTests(factory: typeof sinkOverride): void {
  sinkOverride = factory;
  untracedRecent.clear();
}

function sinkFor(scope: BrowserTraceScope): PostHogEventSink | undefined {
  try {
    return sinkOverride === undefined
      ? diagnosticPostHogEventSink({ orgId: scope.orgId, memberId: scope.memberId, sessionId: scope.sessionId ?? null })
      : sinkOverride(scope);
  } catch { return undefined; }
}

function urlOrigin(raw: string): string {
  try {
    const url = new URL(raw);
    return PROVIDER_HOST.test(url.hostname) ? "[provider-url]" : `${url.protocol}//${url.host}`;
  } catch { return "[url]"; }
}

/** Bounded, redacted text with every URL reduced to its origin. */
export function browserTraceText(value: string, limit = TEXT_LIMIT): string {
  const scrub = storage.getStore()?.state.scrub;
  if (scrub !== undefined) {
    // A value cut in half by the length limit can no longer be matched, so the chat's values go first.
    try { value = scrub(value); } catch { return "[unscrubbed]"; }
  }
  // Known credential shapes are removed; ids such as chat and tool call ids are kept.
  const text = redactPrompt(value.replace(URL_PATTERN, urlOrigin))?.text ?? "";
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function sanitizedFields(fields: BrowserTraceFields | undefined): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  if (fields === undefined) return result;
  for (const [key, value] of Object.entries(fields)) {
    if (!KEY.test(key) || value === undefined || value === null) continue;
    if (typeof value === "boolean") result[key] = value;
    else if (typeof value === "number") { if (Number.isFinite(value)) result[key] = Math.round(value * 1_000) / 1_000; }
    else if (typeof value === "string") result[key] = browserTraceText(value);
  }
  return result;
}

/** The error's class, code, message, first stack frames and one level of cause. */
export function browserTraceError(cause: unknown, prefix = "error"): Record<string, string> {
  if (!(cause instanceof Error)) {
    return cause === undefined ? {} : { [`${prefix}_name`]: typeof cause, [`${prefix}_message`]: browserTraceText(String(cause)) };
  }
  const result: Record<string, string> = { [`${prefix}_name`]: browserTraceText(cause.name || "Error", 80) };
  const code = (cause as Error & { code?: unknown }).code;
  if (typeof code === "string" && /^[A-Za-z0-9_.:-]{1,64}$/u.test(code)) result[`${prefix}_code`] = code;
  else if (typeof code === "number" && Number.isFinite(code)) result[`${prefix}_code`] = String(code);
  if (cause.message) result[`${prefix}_message`] = browserTraceText(cause.message);
  if (prefix === "error" && typeof cause.stack === "string") {
    const frames = cause.stack.split("\n").slice(1, 7).map(line => line.trim()).join("\n");
    if (frames) result.error_stack = browserTraceText(frames, STACK_LIMIT);
  }
  if (prefix === "error" && cause.cause !== undefined) Object.assign(result, browserTraceError(cause.cause, "error_cause"));
  return result;
}

function release(env: NodeJS.ProcessEnv): string {
  const value = env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
  return /^[A-Za-z0-9_.:-]{1,160}$/u.test(value) ? value : "unknown";
}

function emit(state: TraceState, event: "browser_call" | "browser_step" | "browser_event", properties: Record<string, unknown>): void {
  const { scope } = state;
  if (!ORG.test(scope.orgId)) return;
  const sessionId = scope.sessionId !== undefined && ID.test(scope.sessionId) ? scope.sessionId : undefined;
  const payload = {
    puffle_organization_id: scope.orgId,
    environment: errorAlertEnvironment(process.env),
    release: release(process.env),
    browser_trace_id: state.traceId,
    browser_source: state.source,
    ...(sessionId === undefined ? {} : { chat_id: sessionId, $ai_session_id: sessionId }),
    ...(state.callId === undefined ? {} : { browser_call_id: state.callId }),
    ...(state.turnId === undefined ? {} : { turn_id: state.turnId }),
    ...(state.aiTraceId === undefined ? {} : { ai_trace_id: state.aiTraceId }),
    ...properties,
    $process_person_profile: false
  };
  if (state.sink === undefined) {
    // Without PostHog (local development, self-hosting) the runtime log is the record.
    try { console.info(JSON.stringify({ event, ...payload })); } catch { /* Diagnostics never fail the work. */ }
    return;
  }
  try {
    state.sink.capture({
      distinctId: `org:${scope.orgId}:browser`,
      event,
      properties: payload,
      groups: { organization: scope.orgId },
      disableGeoip: true
    });
  } catch { /* Diagnostics never fail the work. */ }
}

function activeAiTraceId(): string | undefined {
  try {
    const id = otel.getActiveSpan()?.spanContext().traceId;
    return id !== undefined && /^[0-9a-f]{32}$/u.test(id) && !/^0+$/u.test(id) ? id : undefined;
  } catch { return undefined; }
}

function newState(root: BrowserTraceRoot): TraceState {
  const callId = root.callId !== undefined && ID.test(root.callId) ? root.callId : undefined;
  const turnId = root.turnId !== undefined && ID.test(root.turnId) ? root.turnId : undefined;
  const aiTraceId = activeAiTraceId();
  return {
    traceId: randomUUID(),
    source: NAME.test(root.source) ? root.source : "unknown",
    scope: root.scope,
    ...(callId === undefined ? {} : { callId }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(aiTraceId === undefined ? {} : { aiTraceId }),
    sink: sinkFor(root.scope),
    startedAt: performance.now(),
    seq: 0,
    steps: 0,
    errors: 0
  };
}

/** The trace id of the active browser work, for responses and client events to carry. */
export function browserTraceId(): string | undefined {
  return storage.getStore()?.state.traceId;
}

/**
 * Captures the current trace for callbacks that fire later from sockets or
 * timers, which do not reliably keep the async context they were created in.
 */
export function browserTraceSnapshot(): <R>(work: () => R) => R {
  const context = storage.getStore();
  return work => context === undefined ? work() : storage.run(context, work);
}

/** True inside any browser trace. */
export function browserTraceActive(): boolean {
  return storage.getStore() !== undefined;
}

/**
 * Starts a new trace whose root is itself a step named after the source. Use it
 * at an entry point that is not inside a tool call, such as a console route or
 * a sweep. Inside an active trace it is an ordinary child step instead, so the
 * same library entry point can be called from either place.
 */
export function withBrowserTrace<T>(root: BrowserTraceRoot, work: () => Promise<T>): Promise<T> {
  if (storage.getStore() !== undefined) return browserStep(root.source, work, root.fields);
  if (!ORG.test(root.scope.orgId)) return work();
  const state = newState(root);
  return storage.run({ state, parentStepId: null, path: "" }, () => browserStep(state.source, work, root.fields));
}

export interface BrowserCallSummary {
  /** The code the tool returned, such as `success` or `browser_busy`. */
  readonly code?: string;
  readonly ok?: boolean;
  readonly fields?: BrowserTraceFields;
}

/**
 * Wraps one browser tool call. Its summary is read from the returned value
 * because most failures are returned as a code rather than thrown.
 */
export async function withBrowserToolCall<T>(
  root: BrowserTraceRoot,
  work: () => Promise<T>,
  summarize: (result: T) => BrowserCallSummary
): Promise<T> {
  if (!ORG.test(root.scope.orgId)) return work();
  const state = newState({ ...root, source: root.source || "tool" });
  const context: TraceContext = { state, parentStepId: null, path: "" };
  return storage.run(context, async () => {
    let summary: BrowserCallSummary = {};
    let thrown: unknown;
    let threw = false;
    try {
      const result = await work();
      try { summary = summarize(result); } catch { summary = {}; }
      return result;
    } catch (cause) {
      threw = true;
      thrown = cause;
      throw cause;
    } finally {
      const code = threw ? "thrown" : summary.code;
      emit(state, "browser_call", {
        ...sanitizedFields(root.fields),
        ...sanitizedFields(summary.fields),
        ...(code !== undefined && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? { code } : {}),
        ok: !threw && summary.ok === true,
        duration_ms: Math.round(performance.now() - state.startedAt),
        step_count: state.steps,
        error_step_count: state.errors,
        ...(state.lastStep === undefined ? {} : { last_step: state.lastStep }),
        // A failure the call recovered from is not why the call ended.
        ...(state.failedStep === undefined ? {}
          : !threw && summary.ok === true ? { recovered_failure_step: state.failedStep }
            : { failed_step: state.failedStep }),
        ...(threw ? browserTraceError(thrown) : summary.ok === true ? {} : state.failure ?? {})
      });
    }
  });
}

/**
 * Times one operation as a child of the current step. Outside a trace it only
 * runs the work. A throw records the error and is rethrown unchanged.
 * `fields` may be a function so values learned during the work, such as a
 * provider status, are read after it settles.
 */
export async function browserStep<T>(
  name: string,
  work: () => Promise<T>,
  fields?: BrowserTraceFields | ((result: T | undefined) => BrowserTraceFields | undefined)
): Promise<T> {
  const context = storage.getStore();
  if (context === undefined || !NAME.test(name)) return work();
  const { state } = context;
  const stepId = randomUUID();
  const path = context.path ? `${context.path}/${name}` : name;
  const seq = ++state.seq;
  state.steps += 1;
  state.lastStep = path;
  const started = performance.now();
  let result: T | undefined;
  let failure: unknown;
  let failed = false;
  try {
    result = await storage.run({ state, parentStepId: stepId, path }, work);
    return result;
  } catch (cause) {
    failed = true;
    failure = cause;
    throw cause;
  } finally {
    let extra: BrowserTraceFields | undefined;
    try { extra = typeof fields === "function" ? fields(result) : fields; } catch { extra = undefined; }
    const error = failed ? browserTraceError(failure) : {};
    if (failed) {
      state.errors += 1;
      // The innermost failing step names the cause; outer steps that only rethrow keep it.
      if (state.failedStep === undefined || !state.failedStep.startsWith(`${path}/`)) {
        state.failedStep = path;
        state.failure = error;
      }
    }
    emit(state, "browser_step", {
      step: name,
      step_path: path,
      browser_step_id: stepId,
      ...(context.parentStepId === null ? {} : { browser_parent_step_id: context.parentStepId }),
      seq,
      outcome: failed ? "error" : "ok",
      start_offset_ms: Math.round(started - state.startedAt),
      duration_ms: Math.round(performance.now() - started),
      ...sanitizedFields(extra),
      ...error
    });
  }
}

/** Records an instant fact under the current step, such as a relay closing. */
export function browserEvent(name: string, fields?: BrowserTraceFields, scope?: BrowserTraceScope): void {
  if (!NAME.test(name)) return;
  const context = storage.getStore();
  if (context === undefined) {
    // An event outside any trace still has a home when its organization is known.
    if (scope === undefined || !ORG.test(scope.orgId)) return;
    const properties = { name, ...sanitizedFields(fields) };
    // Polled paths repeat the same failure; one copy a minute per chat is enough.
    const key = JSON.stringify([scope.orgId, scope.sessionId ?? "", properties]);
    const now = Date.now();
    if ((untracedRecent.get(key) ?? 0) > now) return;
    if (untracedRecent.size >= 1_024) untracedRecent.delete(untracedRecent.keys().next().value!);
    untracedRecent.set(key, now + UNTRACED_REPEAT_MS);
    emit(newState({ scope, source: name }), "browser_event", properties);
    return;
  }
  const { state } = context;
  emit(state, "browser_event", {
    name,
    seq: ++state.seq,
    ...(context.parentStepId === null ? {} : { browser_parent_step_id: context.parentStepId }),
    ...(context.path ? { step_path: context.path } : {}),
    start_offset_ms: Math.round(performance.now() - state.startedAt),
    ...sanitizedFields(fields)
  });
}

/**
 * A catch handler for best-effort work: it records the error that would
 * otherwise vanish, then answers the fallback the caller already used.
 */
export function browserSwallowed<T>(operation: string, fallback: T, scope?: BrowserTraceScope): (cause: unknown) => T {
  return cause => {
    try {
      const error = browserTraceError(cause);
      delete error.error_stack;
      browserEvent("swallowed_error", { operation, ...error }, scope);
    } catch { /* Diagnostics never fail the work. */ }
    return fallback;
  };
}

/** Routes by member only when the key is a verified Clerk principal; other keys route by chat owner. */
export function browserMemberRoute(memberKey: string | null | undefined): { memberId?: string } {
  return typeof memberKey === "string" && /^clerk:[A-Za-z0-9_-]{1,200}$/u.test(memberKey) ? { memberId: memberKey } : {};
}

/**
 * Marks a failure that was returned as a code rather than thrown. `step` names
 * the step under the current one where it happened; without it, the current
 * step is marked. A returned failure is the call's final answer, so it replaces
 * any earlier failure the call recovered from.
 */
export function markBrowserFailure(code: string, step?: string): void {
  const context = storage.getStore();
  if (context === undefined) return;
  const path = step === undefined ? context.path : context.path ? `${context.path}/${step}` : step;
  if (!path) return;
  context.state.failedStep = path;
  context.state.failure = { error_code: code };
}

/**
 * Adds the chat's own private values to the trace's scrubber. Call it as soon as
 * they are known; events written before then could not contain them.
 */
export function scrubBrowserTrace(scrub: (text: string) => string): void {
  const state = storage.getStore()?.state;
  if (state === undefined) return;
  const previous = state.scrub;
  state.scrub = previous === undefined ? scrub : text => scrub(previous(text));
}

/** A scrubber for literal values, such as what a person typed into one request. */
export function literalScrubber(values: readonly string[]): (text: string) => string {
  const kept = [...new Set(values.filter(value => value.length >= 3))].sort((a, b) => b.length - a.length);
  return text => kept.reduce((result, value) => result.split(value).join("[private]"), text);
}
