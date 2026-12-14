import { incidentRoute } from "./incident-routes.ts";
import { HOSTED_CONSOLE_ORIGIN } from "./edition-console-origin.ts";
import { CONSOLE_INCIDENT_CAUSES, FAILURE_DETAILS, INCIDENT_CAUSES, INCIDENT_OPERATIONS, TRANSIENT_INCIDENT_CAUSES, TRANSIENT_NOTICE_THRESHOLD, canonicalFailureCode, consoleExceptionCause, consoleIncidentCauseCode, failureCode, incidentCauseCode, incidentErrorDetail, incidentErrorMessage, markIncidentCauseReported, type ConsoleIncidentCauseCode, type FailureCode, type IncidentCauseCode, type IncidentErrorDetail } from "./incident-classification.ts";
import { errorAlertEnvironment, errorAlertWebhook } from "./error-alert-routing.ts";
import { createHash, randomUUID } from "node:crypto";
import { trace } from "@opentelemetry/api";
import { postHogEventSink, type PostHogEventSink } from "./posthog-events.ts";
import type { TelemetryIdentity } from "./posthog-telemetry-identity.ts";
import { admitProductionIncident, type IncidentAdmission } from "./production-incident-receipts.ts";
import { automationErrorCode } from "./automation-error-code.ts";
import { postHogProjectUrl as configuredPostHogProjectUrl } from "./posthog-telemetry-config.ts";

export { incidentErrorDetail, type IncidentErrorDetail } from "./incident-classification.ts";

export type IncidentKind = "turn_failed" | "session_failed" | "reply_error" | "reply_cannot" | "console_request_failed" | "automation_failed" | "browser_crashed" | "platform_failed" | "runtime_request_failed";
export interface AutomationIncidentDiagnostics {
  automationId: string;
  runId: string;
  errorCode?: string | null;
  triggerType?: string | null;
  triggerSource?: string | null;
  triggerEvent?: string | null;
  destinationType?: string | null;
  deliveryId?: string | null;
  deliveryErrorCode?: string | null;
  durationMs?: number | null;
  /** Why the automation stopped triggering, when this failure stopped it. */
  pauseReason?: "needs_owner" | "consecutive_failures" | null;
  consecutiveFailures?: number | null;
}
export type ComputerFallbackProvider = "vercel_sandbox";
export type ComputerFallbackReason = "identity_unresolved" | "owner_unverified" | "recovered_identity_mismatch"
  | "recovered_owner_unverified" | "organization_not_admitted" | "billing_not_admitted" | "provider_rejected" | "provider_unavailable";
export type ComputerFallbackScopeSource = "live" | "recovered" | "fallback" | "conflict";
export interface ComputerFallbackDiagnostics {
  provider: ComputerFallbackProvider;
  reason: ComputerFallbackReason;
  scopeSource: ComputerFallbackScopeSource;
}
export interface ProductionIncident {
  kind: IncidentKind;
  occurrenceId: string;
  orgId: string;
  /** Verified caller or durable run owner. Required for Slack independently of analytics identity. */
  ownerUserId?: string;
  /** Static, application-owned operation name. */
  operation?: string;
  failureCode: FailureCode;
  sessionId?: string;
  turnId?: string;
  traceId?: string;
  /** null records that the originating request had no active runtime trace. */
  runtimeTraceId?: string | null;
  runtimeSpanId?: string | null;
  requestId?: string;
  /** The platform's own request id (x-vercel-id); correlates drained log lines. */
  platformRequestId?: string;
  /**
   * Stable key for notice suppression, in place of the default fingerprint.
   * Expected stream recycles use a session key instead of grouping all streams.
   */
  noticeKey?: string;
  /**
   * Record the incident on the receipt and in PostHog but never dispatch a
   * Slack notice at any count. Expected-recycle suppression: a stream Vercel
   * cuts at its execution limit is not an incident, while a dead session is
   * still covered by turn-failure alerts.
   */
  suppressNotice?: boolean;
  route?: string;
  httpStatus?: number;
  job?: string;
  cause?: IncidentCauseCode | ConsoleIncidentCauseCode;
  /** Classified detail of the underlying error; never raw request or user input. */
  error?: IncidentErrorDetail;
  occurredAt?: Date;
  automation?: AutomationIncidentDiagnostics;
  computerFallback?: ComputerFallbackDiagnostics;
}

const id = (value: string | undefined): string | undefined =>
  value && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value) ? value : undefined;
/** Runtime placeholders and automation/service principals are not a verified person. */
export function incidentUserId(value: string | undefined): string | undefined {
  const principal = id(value);
  const bare = principal?.replace(/^clerk:/u, "").toLowerCase();
  return principal && bare && !["unknown", "unavailable", "unattributed", "system", "service", "local"].includes(bare)
    && !bare.startsWith("automation:") ? principal : undefined;
}
export const incidentSessionId = (value: string | undefined): string | undefined =>
  value && /^[\x21-\x7e]{1,200}$/.test(value) ? value : undefined;
const hash = (parts: readonly string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const VERCEL_DIAGNOSTICS_URL = "https://vercel.com/puffle/puffle-app/logs";
const milliseconds = (value: number | null | undefined): number | undefined =>
  value !== undefined && value !== null && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
const wholeCount = (value: number | null | undefined): number | undefined =>
  value !== undefined && value !== null && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const readableDuration = (value: number): string => value < 1_000 ? `${value} ms`
  : value < 60_000 ? `${(value / 1_000).toFixed(1)} s`
    : `${Math.floor(value / 60_000)}m ${Math.round((value % 60_000) / 1_000)}s`;
const AUTOMATION_PAUSE_REASONS: Record<"needs_owner" | "consecutive_failures", string> = {
  needs_owner: "the failure needs its owner to clear it, so it will not trigger again",
  consecutive_failures: "it failed on every recent occurrence, so it will not trigger again"
};
const COMPUTER_FALLBACK_REASONS: Record<ComputerFallbackReason, string> = {
  identity_unresolved: "No verified persistent computer identity was available.",
  owner_unverified: "The persistent computer owner could not be verified.",
  recovered_identity_mismatch: "Recovered computer identity did not match its durable owner.",
  recovered_owner_unverified: "Recovered computer ownership could not be verified.",
  organization_not_admitted: "The organization is not admitted to persistent computers.",
  billing_not_admitted: "Persistent computer billing admission is not active.",
  provider_rejected: "Daytona rejected the persistent computer request.",
  provider_unavailable: "Daytona could not provide the persistent computer."
};

function noticeValue(value: string | undefined, fallback: string): string {
  const normalized = value?.trim().replace(/[\r\n]+/g, " ");
  return normalized && normalized.length <= 256 ? normalized : fallback;
}

function slackText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

interface IncidentAttribution {
  originatingUser: string;
  userEmail: string;
  userId: string;
  organizationName: string;
  organizationId: string;
}

/** A verified identity may attribute an internal incident notice, never raw request input. */
function incidentAttribution(input: ProductionIncident, identity: TelemetryIdentity | undefined): IncidentAttribution {
  identity = matchingIncidentIdentity(input, identity);
  if (identity?.organization === input.orgId) {
    const originatingUser = identity.actorType === "human" || identity.actorType === "channel_user"
      ? noticeValue(identity.actorName, identity.userId)
      : identity.actorType;
    return {
      originatingUser,
      userEmail: noticeValue(identity.actorEmail, "unavailable"),
      userId: noticeValue(identity.userId, id(input.ownerUserId) ?? "unavailable"),
      organizationName: noticeValue(identity.organizationName, input.orgId),
      organizationId: input.orgId
    };
  }
  if (input.orgId && (input.kind === "runtime_request_failed" || id(input.ownerUserId))) return {
    originatingUser: id(input.ownerUserId) ?? "unavailable", userEmail: "unavailable", userId: id(input.ownerUserId) ?? "unavailable",
    organizationName: input.orgId, organizationId: input.orgId
  };
  const fallback = input.job === undefined ? "unavailable" : "system";
  return {
    originatingUser: fallback,
    userEmail: fallback,
    userId: fallback,
    organizationName: input.orgId || fallback,
    organizationId: input.orgId || fallback
  };
}

/** Optional display attributes must belong to the same verified person as the incident. */
function matchingIncidentIdentity(input: ProductionIncident, identity: TelemetryIdentity | undefined): TelemetryIdentity | undefined {
  if (identity?.organization !== input.orgId) return undefined;
  const owner = incidentUserId(input.ownerUserId);
  const person = incidentUserId(identity.userId);
  if (!person || (owner && owner.replace(/^clerk:/u, "") !== person.replace(/^clerk:/u, ""))) return undefined;
  return identity;
}

export function productionIncidentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return errorAlertEnvironment(env) === "production";
}

export function incidentWebhook(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return productionIncidentsEnabled(env) ? errorAlertWebhook(env) : undefined;
}

/** Error prose is deliberately excluded. The trace holds existing, independently sanitized diagnostics. */
export function incidentProperties(
  input: ProductionIncident,
  env: NodeJS.ProcessEnv = process.env,
  identity?: TelemetryIdentity
): Record<string, string | number | boolean> {
  const traceId = input.traceId;
  const runtimeTraceId = input.runtimeTraceId === undefined
    ? trace.getActiveSpan()?.spanContext().traceId : input.runtimeTraceId;
  const runtimeSpanId = input.runtimeSpanId === undefined ? trace.getActiveSpan()?.spanContext().spanId : input.runtimeSpanId;
  const automation = input.automation;
  const automationDurationMs = milliseconds(automation?.durationMs);
  const automationId = id(automation?.automationId);
  const automationRunId = id(automation?.runId);
  const automationDeliveryId = id(automation?.deliveryId ?? undefined);
  const normalizedAutomationErrorCode = automation?.errorCode === undefined || automation.errorCode === null
    ? undefined : automationErrorCode(automation.errorCode);
  const automationTriggerType = id(automation?.triggerType ?? undefined);
  const automationTriggerSource = id(automation?.triggerSource ?? undefined);
  const automationTriggerEvent = id(automation?.triggerEvent ?? undefined);
  const automationDestinationType = id(automation?.destinationType ?? undefined);
  const automationPauseReason = automation?.pauseReason ?? undefined;
  const automationConsecutiveFailures = wholeCount(automation?.consecutiveFailures);
  const computerFallback = input.computerFallback;
  const errorDetail = input.error;
  const errorMessage = incidentErrorMessage(errorDetail?.message);
  const attribution = incidentAttribution(input, identity);
  return {
    kind: input.kind,
    failure_code: canonicalFailureCode(failureCode(input.failureCode)),
    operation: incidentOperation(input),
    severity: FAILURE_DETAILS[failureCode(input.failureCode)].severity,
    puffle_organization_id: input.orgId,
    originating_user: attribution.originatingUser,
    originating_user_email: attribution.userEmail,
    originating_user_id: attribution.userId,
    originating_organization_name: attribution.organizationName,
    environment: errorAlertEnvironment(env),
    release: id(env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA) ?? "unknown",
    ...(id(env.VERCEL_DEPLOYMENT_ID) ? { deployment_id: id(env.VERCEL_DEPLOYMENT_ID)! } : {}),
    ...(incidentSessionId(input.sessionId) ? { chat_id: input.sessionId!, $ai_session_id: input.sessionId! } : {}),
    ...(id(input.turnId) ? { turn_id: input.turnId! } : {}),
    ...(traceId && /^[0-9a-f]{32}$/i.test(traceId) ? { trace_id: traceId, $ai_trace_id: traceId } : {}),
    ...(runtimeTraceId && /^[0-9a-f]{32}$/i.test(runtimeTraceId) && !/^0+$/.test(runtimeTraceId)
      ? { runtime_trace_id: runtimeTraceId.toLowerCase() } : {}),
    ...(runtimeSpanId && /^[0-9a-f]{16}$/i.test(runtimeSpanId) && !/^0+$/.test(runtimeSpanId) ? { runtime_span_id: runtimeSpanId.toLowerCase() } : {}),
    ...(id(input.requestId) ? { request_id: input.requestId! } : {}),
    ...(id(input.platformRequestId) ? { platform_request_id: input.platformRequestId! } : {}),
    ...(input.route ? { route: incidentRoute(input.route) } : {}),
    ...(Number.isInteger(input.httpStatus) && input.httpStatus! >= 500 && input.httpStatus! <= 599
      ? { http_status: input.httpStatus! } : {}),
    ...(id(input.job) ? { job: input.job! } : {}),
    ...(input.occurredAt && !Number.isNaN(input.occurredAt.getTime()) ? { occurred_at: input.occurredAt.toISOString() } : {}),
    ...(automationId ? { automation_id: automationId } : {}),
    ...(automationRunId ? { automation_run_id: automationRunId } : {}),
    ...(normalizedAutomationErrorCode ? { automation_error_code: normalizedAutomationErrorCode } : {}),
    ...(automationTriggerType ? { automation_trigger_type: automationTriggerType } : {}),
    ...(automationTriggerSource ? { automation_trigger_source: automationTriggerSource } : {}),
    ...(automationTriggerEvent ? { automation_trigger_event: automationTriggerEvent } : {}),
    ...(automationDestinationType ? { automation_destination_type: automationDestinationType } : {}),
    ...(automationDeliveryId ? { automation_delivery_id: automationDeliveryId } : {}),
    ...(automation?.deliveryErrorCode ? { automation_delivery_error_code: automationErrorCode(automation.deliveryErrorCode) } : {}),
    ...(automationDurationMs === undefined ? {} : { automation_duration_ms: automationDurationMs }),
    ...(automationPauseReason === undefined ? {} : { automation_pause_reason: automationPauseReason }),
    ...(automationConsecutiveFailures === undefined ? {} : { automation_consecutive_failures: automationConsecutiveFailures }),
    ...(computerFallback === undefined ? {} : {
      computer_fallback_provider: computerFallback.provider,
      computer_fallback_reason: computerFallback.reason,
      computer_fallback_scope_source: computerFallback.scopeSource
    }),
    ...(errorDetail === undefined ? {} : {
      ...(id(errorDetail.name) ? { error_name: id(errorDetail.name)! } : {}),
      ...(id(errorDetail.code) ? { error_code: id(errorDetail.code)! } : {}),
      ...(id(errorDetail.phase) ? { error_phase: id(errorDetail.phase)! } : {}),
      ...(errorMessage === undefined ? {} : { error_message: errorMessage })
    }),
    $process_person_profile: false
  };
}

export function incidentOperation(input: ProductionIncident): string {
  if (input.route) return incidentRoute(input.route);
  if (input.operation && (INCIDENT_OPERATIONS as readonly string[]).includes(input.operation)) return input.operation;
  return input.kind === "automation_failed" ? "automation.run" : input.kind === "browser_crashed"
    ? "console.chat.render" : input.kind === "platform_failed" ? "platform.runtime" : input.kind === "session_failed" ? "agent.session" : "agent.turn";
}

function incidentArea(operation: string): string {
  if (operation.startsWith("/.well-known/workflow/")) return "Workflow runtime";
  if (operation.startsWith("automation.")) return "Agents";
  if (operation === "agent.turn" || operation === "agent.session") return "Agent conversations";
  if (operation.startsWith("console.") || operation.startsWith("/api/")) return "Console";
  if (operation === "platform.runtime") return "Platform runtime";
  return "Connected service";
}

export function postHogDiagnosticsUrl(input: { projectUrl?: string; traceId?: string; sessionId?: string; timestamp?: string }): { url: string; label: string } | undefined {
  if (!input.projectUrl) return undefined;
  const timestamp = input.timestamp && !Number.isNaN(new Date(input.timestamp).getTime())
    ? `?timestamp=${encodeURIComponent(new Date(input.timestamp).toISOString())}` : "";
  if (input.traceId && /^[0-9a-f]{32}$/iu.test(input.traceId)) {
    return { url: `${input.projectUrl}/ai-observability/traces/${encodeURIComponent(input.traceId)}${timestamp}`, label: "Open exact PostHog trace" };
  }
  const sessionId = incidentSessionId(input.sessionId);
  return sessionId
    ? { url: `${input.projectUrl}/ai-observability/sessions/${encodeURIComponent(sessionId)}${timestamp}`, label: "Open exact PostHog session" }
    : undefined;
}

export function incidentSlackText(input: { environment: string; operation: string; code: FailureCode; kind?: IncidentKind;
  admission: IncidentAdmission; puffleUrl?: string; vercelUrl?: string; cause?: IncidentCauseCode | ConsoleIncidentCauseCode;
  error?: IncidentErrorDetail; httpStatus?: number; requestId?: string;
  traceId?: string; sessionId?: string; turnId?: string; occurredAt?: string; diagnosticsAt?: string; postHogProjectUrl?: string;
  automationUrl?: string; automation?: Partial<AutomationIncidentDiagnostics>;
  computerFallback?: ComputerFallbackDiagnostics; attribution?: IncidentAttribution }): string {
  const details = FAILURE_DETAILS[input.code];
  const counts = input.admission;
  const consoleFailure = input.operation.startsWith("/api/") && input.code === "http_5xx";
  const cause = consoleIncidentCauseCode(input.cause) ?? incidentCauseCode(input.cause);
  const causeText = cause === undefined ? undefined : cause in CONSOLE_INCIDENT_CAUSES
    ? CONSOLE_INCIDENT_CAUSES[cause as ConsoleIncidentCauseCode] : INCIDENT_CAUSES[cause as IncidentCauseCode];
  const errorDetail = input.error === undefined ? undefined : [
    id(input.error.name),
    id(input.error.code),
    id(input.error.phase) ? `in ${id(input.error.phase)}` : undefined,
    input.error.message === undefined ? undefined : incidentErrorMessage(input.error.message)
  ].filter((part): part is string => part !== undefined).join(": ");
  const postHog = postHogDiagnosticsUrl({
    projectUrl: input.postHogProjectUrl,
    traceId: input.traceId,
    sessionId: input.sessionId,
    timestamp: input.diagnosticsAt ?? input.occurredAt ?? counts.windowEnd
  });
  const automation = input.automation;
  const automationId = id(automation?.automationId);
  const runId = id(automation?.runId);
  const deliveryId = id(automation?.deliveryId ?? undefined);
  const automationFailureCode = automation?.errorCode === undefined || automation.errorCode === null
    ? undefined : automationErrorCode(automation.errorCode);
  const triggerType = id(automation?.triggerType ?? undefined);
  const triggerSource = id(automation?.triggerSource ?? undefined);
  const triggerEvent = id(automation?.triggerEvent ?? undefined);
  const triggerDetail = [triggerSource === triggerType ? undefined : triggerSource, triggerEvent]
    .filter((value): value is string => value !== undefined).join(".");
  const trigger = triggerType ? `${triggerType}${triggerDetail ? ` (${triggerDetail})` : ""}` : triggerDetail;
  const destinationType = id(automation?.destinationType ?? undefined);
  const durationMs = milliseconds(automation?.durationMs);
  const pauseReason = automation?.pauseReason ?? undefined;
  const consecutiveFailures = wholeCount(automation?.consecutiveFailures);
  const attribution = input.attribution ?? {
    originatingUser: "unavailable",
    userEmail: "unavailable",
    userId: "unavailable",
    organizationName: "unavailable",
    organizationId: "unavailable"
  };
  return [
    `Puffle ${input.environment}: ${details.severity} (${counts.notice})`,
    `Area: ${incidentArea(input.operation)}`,
    ...(consoleFailure ? [
      `Request: ${input.operation}`,
      `Result: ${input.httpStatus !== undefined ? `HTTP ${input.httpStatus}`
        : input.kind === "console_request_failed" ? "The handler threw before returning a response" : "Server error; HTTP status unavailable"}.`,
      ...(causeText ? [`Cause: ${causeText}`] : []),
      ...(errorDetail ? [`Detail: ${slackText(errorDetail)}`] : []),
      ...(id(input.requestId) ? [`Incident ID: ${input.requestId}`] : [])
    ] : [
      `Operation: ${input.operation}`,
      `What: ${details.impact}`,
      `Observed: ${details.reason}`,
      `Category: ${input.code}`,
      ...(causeText ? [`Cause: ${causeText}`] : []),
      ...(errorDetail ? [`Detail: ${slackText(errorDetail)}`] : []),
      ...(id(input.requestId) ? [`Request ID: ${input.requestId}`] : [])
    ]),
    ...(input.computerFallback === undefined ? [] : [
      `Computer fallback: ${input.computerFallback.provider === "vercel_sandbox" ? "Vercel Sandbox" : input.computerFallback.provider}`,
      `Daytona admission: ${COMPUTER_FALLBACK_REASONS[input.computerFallback.reason]} (scope source: ${input.computerFallback.scopeSource})`
    ]),
    ...(input.kind === "platform_failed" ? [
      "Scope: Puffle platform infrastructure",
      "Attribution: No verified customer account was found. User impact is not yet established.",
      ...(id(input.requestId) ? [`Request ID: ${input.requestId}`] : [])
    ] : [
      `${input.kind === "runtime_request_failed" ? "Account owner" : "Originating user"}: ${slackText(attribution.originatingUser)}`,
      `${input.kind === "runtime_request_failed" ? "Owner email" : "User email"}: ${slackText(attribution.userEmail)}`,
      `${input.kind === "runtime_request_failed" ? "Owner ID" : "User ID"}: ${slackText(attribution.userId)}`,
      `Organization: ${slackText(attribution.organizationName)} (${slackText(attribution.organizationId)})`
    ]),
    ...(automationId && runId ? [`Agent: ${input.automationUrl ? `<${input.automationUrl}|Open agent> · ` : ""}run \`${runId}\``] : []),
    ...(automationFailureCode ? [`Failure code: \`${automationFailureCode}\``] : []),
    ...(trigger ? [`Trigger: ${trigger}`] : []),
    ...(destinationType ? [`Delivery: ${destinationType}`] : []),
    ...(deliveryId ? [`Delivery ID: ${deliveryId}`] : []),
    ...(automation?.deliveryErrorCode ? [`Delivery error: ${automationErrorCode(automation.deliveryErrorCode)}`] : []),
    ...(id(input.turnId) ? [`Turn ID: ${input.turnId}`] : []),
    ...(input.occurredAt ? [`Occurred at: ${input.occurredAt} (UTC)`] : []),
    ...(durationMs === undefined ? [] : [`Run time: ${readableDuration(durationMs)}`]),
    ...(pauseReason === undefined ? [] : [`Agent paused: ${AUTOMATION_PAUSE_REASONS[pauseReason]}${consecutiveFailures === undefined ? "" : ` (${consecutiveFailures} consecutive failures)`}`]),
    `Affected workspaces: ${counts.affectedWorkspaces ?? "unknown"}${counts.affectedWorkspaces === 0 ? " known; platform scope is unknown" : ""}`,
    `Occurrences: ${counts.occurrences}`,
    `Window: ${counts.windowStart ?? "unknown"} to ${counts.windowEnd ?? "unknown"} (UTC)`,
    `Puffle: <${input.puffleUrl ?? incidentOrigin()}|Open Puffle diagnostics>`,
    `Vercel: <${input.vercelUrl ?? VERCEL_DIAGNOSTICS_URL}|Open Vercel diagnostics>`,
    ...(postHog ? [`PostHog: <${postHog.url}|${postHog.label}>`] : [])
  ].join("\n");
}

export function incidentAutomationUrl(automationId: string, configuredOrigin?: string): string {
  return `${incidentOrigin(configuredOrigin)}/agents/${encodeURIComponent(automationId)}`;
}

export function incidentChatUrl(sessionId: string, configuredOrigin?: string): string {
  return `${incidentOrigin(configuredOrigin)}/chats/${encodeURIComponent(sessionId)}`;
}

function incidentOrigin(configuredOrigin?: string): string {
  let origin = HOSTED_CONSOLE_ORIGIN ?? "http://localhost:2000";
  try {
    const url = new URL(configuredOrigin ?? origin);
    if (!url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) origin = url.origin;
  } catch { /* Invalid diagnostics configuration must not expose its raw value. */ }
  return origin;
}

export interface IncidentDependencies {
  admit?: typeof admitProductionIncident;
  sink?: PostHogEventSink;
  fetch?: typeof globalThis.fetch;
  env?: NodeJS.ProcessEnv;
}

/** Bound lifecycle-retained background work when a dependency stops responding. */
async function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export async function captureIncidentEvent(sink: PostHogEventSink | undefined,
  input: Parameters<PostHogEventSink["capture"]>[0]): Promise<void> {
  if (sink === undefined) return;
  // Incidents are rare and high value: send immediately rather than trusting a
  // batched flush to finish inside the function's remaining lifetime.
  if (sink.captureImmediate !== undefined) {
    await bounded(sink.captureImmediate(input), 5_000);
  } else {
    sink.capture(input);
    await bounded(sink.flush(), 5_000);
  }
}

async function recordIncidentNotificationFailure(sink: PostHogEventSink | undefined, orgId: string, occurrenceId: string, fingerprint: string): Promise<void> {
  try {
    await captureIncidentEvent(sink, { distinctId: `org:${orgId}:production-incidents`, event: "production_incident_notification_failed",
      properties: { incident_id: occurrenceId, fingerprint, $process_person_profile: false }, disableGeoip: true });
  } catch { /* Sink failures never become incidents themselves. */ }
}

/** Metadata projection is independent of Slack. Receipt failure fails closed for notifications. */
export async function reportErrorIncident(
  input: ProductionIncident,
  identity?: TelemetryIdentity,
  dependencies: IncidentDependencies = {}
): Promise<boolean> {
  const env = dependencies.env ?? process.env;
  if (input.kind !== "platform_failed" && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.orgId)) return false;
  if (input.kind === "platform_failed" && input.orgId !== "") return false;
  if (identity && identity.organization !== input.orgId) return false;
  if (input.kind === "console_request_failed" && input.failureCode === "http_5xx" && input.httpStatus === 503
    && input.route === "/api/chats/[sessionId]/messages/repair" && input.cause === "history_repair_unavailable"
    && input.error?.code === "repair_cooling_down") return true;
  identity = matchingIncidentIdentity(input, identity);
  const attribution = incidentAttribution(input, identity);
  const properties = incidentProperties(input, env, identity);
  // Snapshot before any await so caller mutation cannot alter the outgoing notice.
  const orgId = input.orgId;
  const sessionId = incidentSessionId(input.sessionId);
  const project = identity?.project;
  const replaySessionId = incidentSessionId(identity?.replaySessionId);
  const code = canonicalFailureCode(failureCode(input.failureCode));
  const cause = consoleIncidentCauseCode(input.cause) ?? incidentCauseCode(input.cause);
  const details = FAILURE_DETAILS[code];
  const operation = incidentOperation(input);
  // The same HTTP failure observed by the app and Vercel shares a receipt.
  // Only an exact runtime trace + span + static route + code match correlates reports.
  const runtimeTrace = properties.runtime_trace_id;
  const runtimeSpan = properties.runtime_span_id;
  const occurrenceId = code === "http_5xx" && typeof runtimeTrace === "string" && typeof runtimeSpan === "string"
    ? hash(["http", runtimeTrace, runtimeSpan, operation, code])
    : hash([orgId, input.kind, input.occurrenceId]);
  const fingerprint = input.noticeKey !== undefined && /^[\x21-\x7e]{1,300}$/.test(input.noticeKey)
    ? hash(["notice-key", input.noticeKey])
    : hash([operation, code, cause ?? "", String(properties.automation_error_code ?? ""), String(properties.automation_destination_type ?? ""),
      String(properties.computer_fallback_provider ?? ""), String(properties.computer_fallback_reason ?? ""), String(properties.computer_fallback_scope_source ?? ""),
      String(properties.error_code ?? "")]);
  // Transient causes earn a first notice only once the problem repeats inside
  // the receipt window; single blips stay recorded but silent.
  const noticeAfterOccurrences = code === "workflow_memory_recovered" ? 3
    : cause !== undefined && TRANSIENT_INCIDENT_CAUSES.has(cause) ? TRANSIENT_NOTICE_THRESHOLD : undefined;
  const webhook = errorAlertWebhook(env);
  const environment = errorAlertEnvironment(env);
  const awaitingAccount = orgId.length === 0;
  const userId = incidentUserId(input.ownerUserId) ?? (identity?.actorType === "human" || identity?.actorType === "channel_user" ? incidentUserId(identity.userId) : undefined);
  const awaitingUser = userId === undefined;
  let admission: IncidentAdmission | undefined;
  try {
    // Do not race a transaction against an uncancellable timer: a late commit
    // would suppress every retry without ever dispatching the admitted alert.
    // Database connection, statement and lock timeouts own admission failures.
    if (!awaitingAccount && !awaitingUser) admission = await (dependencies.admit ?? admitProductionIncident)(orgId, occurrenceId, fingerprint,
      webhook !== undefined && input.suppressNotice !== true,
      { environment, failureCode: code, operation, severity: details.severity,
        ...(noticeAfterOccurrences === undefined ? {} : { noticeAfterOccurrences }) });
  } catch {
    // No recursive log or unreceipted Slack fallback when the database is unavailable.
  }
  const sink = dependencies.sink ?? ((input.kind === "runtime_request_failed" || input.ownerUserId !== undefined) && identity === undefined
    ? undefined : postHogEventSink(project));
  try {
    await captureIncidentEvent(sink, {
      distinctId: `org:${orgId}:production-incidents`,
      event: "production_incident",
      properties: {
        ...properties, $insert_id: occurrenceId, fingerprint,
        notification: awaitingAccount ? "awaiting_account" : awaitingUser ? "awaiting_user" : admission?.notice ?? "receipt_unavailable",
        ...(replaySessionId ? { $session_id: replaySessionId } : {}),
        ...(admission ? { occurrences: admission.occurrences, since_last_notice: admission.sinceLastNotice } : {})
      },
      groups: { organization: orgId },
      disableGeoip: true,
      uuid: occurrenceId,
      ...(typeof properties.occurred_at === "string" ? { timestamp: new Date(properties.occurred_at) } : {})
    });
  } catch {
    // An analytics outage must not suppress an independently admitted alert.
  }
  if (awaitingAccount || awaitingUser) return false;
  if (!admission || input.suppressNotice === true || details.severity === "quality" || (admission.notice !== "first" && admission.notice !== "summary")) return admission !== undefined;
  if (!webhook) return admission !== undefined;
  const text = incidentSlackText({ environment, operation, code, admission, kind: input.kind,
    cause, error: input.error,
    httpStatus: typeof properties.http_status === "number" ? properties.http_status : undefined,
    requestId: typeof properties.request_id === "string" ? properties.request_id : undefined,
    attribution,
    puffleUrl: sessionId ? incidentChatUrl(sessionId, env.PUFFLE_PUBLIC_URL) : incidentOrigin(),
    vercelUrl: `${VERCEL_DIAGNOSTICS_URL}?search=${encodeURIComponent(typeof properties.request_id === "string"
      ? `requestId:${properties.request_id}` : typeof runtimeTrace === "string" ? runtimeTrace : String(properties.automation_run_id ?? occurrenceId))}`,
    traceId: typeof properties.trace_id === "string" ? properties.trace_id : undefined,
    sessionId,
    turnId: id(input.turnId),
    occurredAt: typeof properties.occurred_at === "string" ? properties.occurred_at : admission.windowEnd,
    diagnosticsAt: typeof properties.occurred_at === "string" && typeof properties.automation_duration_ms === "number"
      ? new Date(new Date(properties.occurred_at).getTime() - properties.automation_duration_ms).toISOString()
      : typeof properties.occurred_at === "string" ? properties.occurred_at : admission.windowEnd,
    postHogProjectUrl: (input.kind === "runtime_request_failed" || input.ownerUserId !== undefined) && project === undefined
      ? undefined : configuredPostHogProjectUrl(project ?? "customer", env),
    automationUrl: typeof properties.automation_id === "string" ? incidentAutomationUrl(properties.automation_id, env.PUFFLE_PUBLIC_URL) : undefined,
    automation: typeof properties.automation_id === "string" && typeof properties.automation_run_id === "string" ? {
      automationId: properties.automation_id,
      runId: properties.automation_run_id,
      errorCode: typeof properties.automation_error_code === "string" ? properties.automation_error_code : undefined,
      triggerType: typeof properties.automation_trigger_type === "string" ? properties.automation_trigger_type : undefined,
      triggerSource: typeof properties.automation_trigger_source === "string" ? properties.automation_trigger_source : undefined,
      triggerEvent: typeof properties.automation_trigger_event === "string" ? properties.automation_trigger_event : undefined,
      destinationType: typeof properties.automation_destination_type === "string" ? properties.automation_destination_type : undefined,
      deliveryId: typeof properties.automation_delivery_id === "string" ? properties.automation_delivery_id : undefined,
      deliveryErrorCode: typeof properties.automation_delivery_error_code === "string" ? properties.automation_delivery_error_code : undefined,
      durationMs: typeof properties.automation_duration_ms === "number" ? properties.automation_duration_ms : undefined
    } : undefined,
    computerFallback: input.computerFallback });
  try {
    const response = await (dependencies.fetch ?? globalThis.fetch)(webhook, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, unfurl_links: false, unfurl_media: false }), signal: AbortSignal.timeout(3_000)
    });
    if (response.ok) return true;
  } catch {
    // The pre-dispatch receipt fences ambiguous deliveries across retries and restarts.
  }
  await recordIncidentNotificationFailure(sink, orgId, occurrenceId, fingerprint);
  return true;
}

/** Server request capture remains production-only. */
export async function reportProductionIncident(input: ProductionIncident, identity?: TelemetryIdentity,
  dependencies: IncidentDependencies = {}): Promise<void> {
  if (!productionIncidentsEnabled(dependencies.env ?? process.env)) return;
  await reportErrorIncident(input, identity, dependencies);
}

async function consoleResponseCause(response: Response, route: string): Promise<ConsoleIncidentCauseCode | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 500);
  try {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    while (bytes <= 2_048) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2_048) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
    const record = body as Record<string, unknown>;
    const failure = record.failure;
    const code = consoleIncidentCauseCode(typeof failure === "object" && failure !== null
      ? (failure as Record<string, unknown>).code : record.error);
    if (code === "tenant_provisioning_failed") return code;
    if ((code === "history_repair_unavailable" || code === "history_repair_failed")
      && route.startsWith("/api/chats/[sessionId]/messages")) return code;
    if (code === "image_storage_unavailable" && route === "/api/chats/attachments") return code;
    if (code === "drive_storage" && route.startsWith("/api/drives/")) return code;
    if ((code === "executor_unavailable" || code === "temporarily_unavailable") && route === "/api/connections") return code;
    if (code === "slack_oauth_not_configured" && route === "/api/slack/install") return code;
    if ((code === "feedback_unavailable" || code === "feedback_undelivered") && route === "/api/feedback") return code;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
  return undefined;
}

/** Observe failures using a host-owned lifecycle, never an unmanaged promise. */
export async function observeProductionRequest(
  orgId: string,
  work: () => Promise<Response>,
  identify: () => Promise<TelemetryIdentity | undefined>,
  context: {
    route: string;
    admit?: typeof admitProductionIncident;
    sessionId?: () => string | undefined;
    /** The already verified console caller, retained if profile lookup fails. */
    ownerUserId?: string;
    /** The platform's request id (x-vercel-id), so the drained copy of this request can be skipped. */
    platformRequestId?: () => string | undefined;
    /** Classified error detail the route recorded before returning its failure. */
    errorDetail?: () => IncidentErrorDetail | undefined;
    defer: (work: () => Promise<void>) => void;
  },
  report = reportProductionIncident
): Promise<Response> {
  if (!productionIncidentsEnabled()) return work();
  const requestId = randomUUID();
  const { route, admit, defer } = context;
  function failed(failureCode: "http_5xx" | "unhandled_exception", httpStatus?: number, cause?: unknown, response?: Response) {
    try {
      // Snapshot while the request span is still available. Do not infer a
      // native AI trace or read a different ambient span in the after callback.
      const sessionId = incidentSessionId(context.sessionId?.());
      const error = failureCode === "unhandled_exception" ? incidentErrorDetail(cause) : context.errorDetail?.();
      // The request-level onRequestError hook sees the rethrown error too; the
      // mark tells it this failure already has an attributed incident.
      if (cause instanceof Error) markIncidentCauseReported(cause);
      const platformRequestId = id(context.platformRequestId?.());
      const incident: ProductionIncident = {
        kind: "console_request_failed", orgId, occurrenceId: requestId,
        ...(id(context.ownerUserId) ? { ownerUserId: context.ownerUserId } : {}),
        requestId, route, failureCode, httpStatus, cause: consoleExceptionCause(cause),
        ...(sessionId ? { sessionId } : {}),
        ...(platformRequestId === undefined ? {} : { platformRequestId }),
        ...(error === undefined ? {} : { error }),
        runtimeTraceId: trace.getActiveSpan()?.spanContext().traceId ?? null,
        runtimeSpanId: trace.getActiveSpan()?.spanContext().spanId ?? null
      };
      let diagnosticResponse: Response | undefined;
      if (response?.headers.get("content-type")?.startsWith("application/json")) {
        try { diagnosticResponse = response.clone(); } catch { diagnosticResponse = undefined; }
      }
      defer(async () => {
        try {
          if (diagnosticResponse) incident.cause = await consoleResponseCause(diagnosticResponse, String(incidentRoute(route)));
          const safe = incidentProperties(incident);
          // The drain claims this platform request id so the drained copy of
          // the same failure does not post a second alert.
          console.info(`production incident request_id=${requestId}${platformRequestId === undefined ? "" : ` vercel_request_id=${platformRequestId}`} failure_code=${failureCode} route=${safe.route ?? "unknown"} http_status=${safe.http_status ?? "unknown"} cause=${incident.cause ?? "unclassified"}`);
          let identity: TelemetryIdentity | undefined;
          try { identity = await bounded(identify(), 1_000); }
          catch { /* Missing analytics identity must not suppress scoped receipts. */ }
          await bounded(report(incident, identity, { admit }), 8_000);
        } catch { /* Background failure must not become another incident. */ }
      });
    } catch { /* A lifecycle registration failure cannot replace the response. */ }
  }
  let response: Response;
  try { response = await work(); }
  catch (cause) { failed("unhandled_exception", undefined, cause); throw cause; }
  if (response.status >= 500) failed("http_5xx", response.status, undefined, response);
  return response;
}
