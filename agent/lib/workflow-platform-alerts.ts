import { createHash } from "node:crypto";
import { acknowledgeWorkflowRequestOutcome, deferWorkflowRequestOutcome, listPendingWorkflowRequestOutcomes, type WorkflowRequestObservation, type WorkflowRequestTask, type WorkflowRequestFailureCode } from "@puffle/memory";
import { completedWorkflowTask } from "./workflow-task-outcome.ts";
import { workflowRequestAttribution } from "./workflow-request-attribution.ts";
import { errorAlertEnvironment, errorAlertWebhook } from "./error-alert-routing.ts";
import { reportErrorIncident, incidentUserId, type AutomationIncidentDiagnostics, type IncidentDependencies } from "./production-incident.ts";
import { incidentAccount } from "./incident-account.ts";
import { incidentRoute } from "./incident-routes.ts";

interface PlatformLog {
  readonly properties: Record<string, string | number | boolean>;
  readonly timestamp: Date;
  readonly workflowTask?: WorkflowRequestTask;
  readonly sessionScope?: { orgId: string; sessionId: string };
  readonly sessionScopeConflict?: boolean;
}

/** One deterministic classification for immediate and delayed copies of a platform failure. */
export function runtimeFailureCode(properties: PlatformLog["properties"]): WorkflowRequestFailureCode {
  const message = String(properties.message ?? "");
  return message.includes("quota_exhausted") ? "quota_exhausted"
    : message.includes("instance was killed because it ran out of available memory") ? "runtime_oom"
      : message.includes("Vercel Runtime Timeout Error") ? "runtime_timeout"
        : String(properties.level).toLowerCase() === "fatal" ? "runtime_fatal" : "http_5xx";
}

/** A function-limit stream recycle is expected; other stream failures remain errors. */
export function timedOutStreamSession(properties: PlatformLog["properties"]): string | undefined {
  return runtimeFailureCode(properties) === "runtime_timeout" && typeof properties.path === "string"
    ? /^\/eve\/v1\/session\/([^/]+)\/stream$/u.exec(properties.path)?.[1] : undefined;
}

export function runtimeRequestOccurrenceId(deploymentId: string, requestId: string, code: string): string {
  const separator = requestId.lastIndexOf("::");
  return createHash("sha256").update(JSON.stringify([deploymentId, separator < 0 ? requestId : requestId.slice(separator + 2), code])).digest("hex");
}

/** Persist only static request metadata and account lookup hints, never log content. */
export function runtimeRequestObservation(log: PlatformLog, failed: boolean): WorkflowRequestObservation | undefined {
  if (failed && timedOutStreamSession(log.properties) !== undefined) return undefined;
  const workflow = workflowRequestObservation(log, failed);
  const p = log.properties;
  if (p.environment !== "production" || typeof p.request_id !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/u.test(p.request_id)
    || typeof p.deployment_id !== "string" || !/^dpl_[a-zA-Z0-9]{1,100}$/u.test(p.deployment_id)
    || (!workflow && !failed && !log.sessionScope && !log.sessionScopeConflict && !log.workflowTask)) return undefined;
  const separator = p.request_id.lastIndexOf("::");
  const requestId = separator < 0 ? p.request_id : p.request_id.slice(separator + 2);
  const route = incidentRoute(typeof p.path === "string" ? p.path : undefined);
  const failureCode = runtimeFailureCode(p);
  return {
    ...(workflow ?? { requestKey: createHash("sha256").update(JSON.stringify([p.deployment_id, requestId, route])).digest("hex"),
      requestId, deploymentId: p.deployment_id, route,
      ...(failed ? { failureCode, failedAt: log.timestamp } : {}), ...(log.workflowTask ? { task: log.workflowTask } : {}) }),
    ...(log.sessionScope ? { accountScope: log.sessionScope } : {}),
    ...(log.sessionScopeConflict ? { accountConflict: true } : {}),
    ...(failed ? { requestDiagnostics: {
      ...(typeof p.status_code === "number" && p.status_code >= 500 && p.status_code <= 599 ? { httpStatus: p.status_code } : {}),
      ...(typeof p.runtime_trace_id === "string" && /^[a-f0-9]{32}$/u.test(p.runtime_trace_id) ? { runtimeTraceId: p.runtime_trace_id } : {}),
      ...(typeof p.runtime_span_id === "string" && /^[a-f0-9]{16}$/u.test(p.runtime_span_id) ? { runtimeSpanId: p.runtime_span_id } : {})
    } } : {})
  };
}

/** Correlate only the exact signed request, deployment and workflow endpoint. */
export function workflowRequestObservation(log: PlatformLog, failed: boolean): WorkflowRequestObservation | undefined {
  const p = log.properties;
  if (p.environment !== "production"
    || (p.path !== "/.well-known/workflow/v1/flow" && p.path !== "/.well-known/workflow/v1/step")
    || typeof p.request_id !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/u.test(p.request_id)
    || typeof p.deployment_id !== "string" || !/^dpl_[a-zA-Z0-9]{1,100}$/u.test(p.deployment_id)) return undefined;
  // An ordinary log line with statusCode=200 is not proof that a retry finished.
  // Only the signed proxy response status supplies request recovery evidence.
  const recovered = typeof p.proxy_status_code === "number" && p.proxy_status_code >= 200 && p.proxy_status_code < 300;
  if (!failed && !recovered && !log.workflowTask) return undefined;
  const separator = p.request_id.lastIndexOf("::");
  const normalizedRequestId = separator < 0 ? p.request_id : p.request_id.slice(separator + 2);
  if (!normalizedRequestId) return undefined;
  const message = String(p.message ?? "");
  // Exhausted platform quota affects admission, not a retriable queue attempt.
  if (failed && message.includes("quota_exhausted")) return undefined;
  const failureCode = runtimeFailureCode(p);
  return {
    requestKey: createHash("sha256").update(JSON.stringify([p.deployment_id, normalizedRequestId, p.path])).digest("hex"),
    requestId: normalizedRequestId, deploymentId: p.deployment_id, route: p.path,
    ...(failed ? { failureCode, failedAt: log.timestamp } : {}),
    ...(recovered ? { recoveredAt: log.timestamp } : {}),
    ...(log.workflowTask ? { task: log.workflowTask } : {})
  };
}

/** Final task/delivery failures have their own reporters; HTTP 200 never clears those. */
export async function sendPendingWorkflowRequestAlerts(dependencies: IncidentDependencies & {
  list?: typeof listPendingWorkflowRequestOutcomes;
  acknowledge?: typeof acknowledgeWorkflowRequestOutcome;
  report?: typeof reportErrorIncident;
  completedTask?: typeof completedWorkflowTask;
  attribution?: typeof workflowRequestAttribution;
  account?: typeof incidentAccount;
  defer?: typeof deferWorkflowRequestOutcome;
} = {}): Promise<void> {
  const env = dependencies.env ?? process.env;
  if (!errorAlertWebhook(env)) return;
  const environment = errorAlertEnvironment(env);
  const rows = await (dependencies.list ?? listPendingWorkflowRequestOutcomes)(environment);
  for (const row of rows) {
    const conflict = row.taskConflict === true || (!row.task && row.accountConflict === true);
    let attribution: (Awaited<ReturnType<typeof incidentAccount>> & { automation?: AutomationIncidentDiagnostics }) | undefined;
    if (!conflict) {
      try {
        attribution = row.task ? await (dependencies.attribution ?? workflowRequestAttribution)(row, env)
          : row.accountScope ? await (dependencies.account ?? incidentAccount)(row.accountScope.sessionId, row.accountScope.orgId, env) : undefined;
      } catch { /* Keep the pending error until ownership can be verified. */ }
    }
    if (!attribution || !incidentUserId(attribution.ownerUserId)) {
      await (dependencies.defer ?? deferWorkflowRequestOutcome)(environment, row.requestKey, row.lastFailureAt);
      continue;
    }
    const workflow = row.route.startsWith("/.well-known/workflow/") && row.failureCode !== "quota_exhausted";
    let taskCompleted = false;
    if (row.task && !conflict) {
      try { taskCompleted = await (dependencies.completedTask ?? completedWorkflowTask)(row.task); }
      catch { /* Missing ownership, result or receipt proof must leave the alert enabled. */ }
    }
    const taskTimeout = taskCompleted && row.failureCode === "runtime_timeout";
    const recovered = !conflict && (!row.task || taskCompleted)
      && row.recoveredAt !== undefined && row.recoveredAt >= row.lastFailureAt;
    const recorded = await (dependencies.report ?? reportErrorIncident)({
      kind: "runtime_request_failed", orgId: attribution.orgId,
      sessionId: attribution.sessionId, automation: attribution.automation, ownerUserId: attribution.ownerUserId,
      operation: "platform.runtime", route: row.route,
      occurrenceId: workflow ? `${row.requestKey}:${taskTimeout ? "task-completed" : recovered ? "recovered" : "unconfirmed"}:${attribution.sessionId}`
        : runtimeRequestOccurrenceId(row.deploymentId, row.requestId, row.failureCode),
      failureCode: !workflow ? row.failureCode : taskTimeout ? "workflow_task_completed" : recovered ? row.failureCode === "runtime_oom" ? "workflow_memory_recovered" : "workflow_request_recovered"
        : "workflow_recovery_unconfirmed",
      suppressNotice: workflow && (taskTimeout || recovered && row.failureCode !== "runtime_oom"),
      ...row.requestDiagnostics,
      requestId: row.requestId, occurredAt: row.failedAt,
      error: { code: row.failureCode }
    }, attribution.identity, dependencies);
    if (recorded) await (dependencies.acknowledge ?? acknowledgeWorkflowRequestOutcome)(environment, row.requestKey, row.lastFailureAt, row);
  }
}
