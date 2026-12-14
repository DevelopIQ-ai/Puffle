import { createHash } from "node:crypto";
import { errorAlertEnvironment } from "./error-alert-routing.ts";
import { type PostHogEventSink } from "./posthog-events.ts";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";
import type { AutomationDefinitionRun } from "@puffle/memory";
import { automationErrorCode } from "./automation-error-code.ts";

export type AutomationTelemetryEvent =
  | "automation_definition_changed"
  | "automation_trigger_evaluated"
  | "automation_run_started"
  | "automation_run_finished"
  | "automation_delivery_finished"
  | "automation_delivery_retry_scheduled"
  | "automation_recovered";

export interface AutomationTelemetryInput {
  event: AutomationTelemetryEvent;
  orgId: string;
  memberId?: string;
  automationId?: string;
  runId?: string;
  sessionId?: string | null;
  deliveryId?: string;
  action?: "created" | "updated" | "deleted";
  enabled?: boolean;
  outcome?: "accepted" | "duplicate" | "capacity" | "ineligible" | "skipped" | "frozen" | "filtered" | "stale";
  status?: "completed" | "failed" | "delivered" | "retrying";
  triggerType?: string;
  triggerVersion?: number;
  triggerSource?: string;
  triggerEvent?: string;
  destinationType?: string;
  destinationVersion?: number;
  destinationCount?: number;
  errorCode?: string | null;
  durationMs?: number;
  queueMs?: number;
  triggerLagMs?: number;
  recoveryScope?: "run" | "delivery";
  recoveredCount?: number;
  occurredAt?: Date;
}

type AutomationRunTelemetry = Pick<AutomationDefinitionRun,
  "orgId" | "automationId" | "runId" | "sessionId" | "status" | "errorCode" | "createdAt" | "startedAt" | "finishedAt" | "definition" | "occurrence" | "deliveries">;

const safe = (value: string | null | undefined, limit = 256): string | undefined =>
  value && value.length <= limit && /^[A-Za-z0-9_.:@-]+$/u.test(value) ? value : undefined;
const count = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const duration = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
const insertId = (input: AutomationTelemetryInput): string | undefined => {
  if (input.event === "automation_run_started" && input.runId) return `automation-run-started:${input.orgId}:${input.runId}`;
  if (input.event === "automation_run_finished" && input.runId) return `automation-run-finished:${input.orgId}:${input.runId}`;
  if (input.event === "automation_trigger_evaluated" && input.runId) return `automation-trigger-accepted:${input.orgId}:${input.runId}`;
  if (input.event === "automation_delivery_finished" && input.deliveryId) {
    return `automation-delivery-${input.status}:${input.orgId}:${input.deliveryId}`;
  }
  return undefined;
};

export function captureAutomationTelemetry(
  input: AutomationTelemetryInput,
  sink: PostHogEventSink | undefined = diagnosticPostHogEventSink(input),
  env: NodeJS.ProcessEnv = process.env
): void {
  if (sink === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(input.orgId)) return;
  const automationId = safe(input.automationId);
  const runId = safe(input.runId);
  const sessionId = safe(input.sessionId);
  const deliveryId = safe(input.deliveryId);
  const eventInsertId = insertId(input);
  const action = safe(input.action);
  const outcome = safe(input.outcome);
  const status = safe(input.status);
  const triggerType = safe(input.triggerType);
  const triggerVersion = count(input.triggerVersion);
  const triggerSource = safe(input.triggerSource);
  const triggerEvent = safe(input.triggerEvent);
  const destinationType = safe(input.destinationType);
  const destinationVersion = count(input.destinationVersion);
  const destinationCount = count(input.destinationCount);
  const errorCode = input.errorCode === undefined || input.errorCode === null ? undefined : automationErrorCode(input.errorCode);
  const durationMs = duration(input.durationMs);
  const queueMs = duration(input.queueMs);
  const triggerLagMs = duration(input.triggerLagMs);
  const recoveryScope = safe(input.recoveryScope);
  const recoveredCount = count(input.recoveredCount);
  try {
    sink.capture({
      distinctId: `org:${input.orgId}:automations`,
      event: input.event,
      properties: {
        puffle_organization_id: input.orgId,
        environment: errorAlertEnvironment(env),
        release: safe(env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA, 160) ?? "unknown",
        ...(automationId ? { automation_id: automationId } : {}),
        ...(runId ? { automation_run_id: runId } : {}),
        ...(sessionId ? { chat_id: sessionId, $ai_session_id: sessionId } : {}),
        ...(deliveryId ? { automation_delivery_id: deliveryId } : {}),
        ...(action ? { action } : {}),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(outcome ? { outcome } : {}),
        ...(status ? { status } : {}),
        ...(triggerType ? { automation_trigger_type: triggerType } : {}),
        ...(triggerVersion === undefined ? {} : { automation_trigger_version: triggerVersion }),
        ...(triggerSource ? { automation_trigger_source: triggerSource } : {}),
        ...(triggerEvent ? { automation_trigger_event: triggerEvent } : {}),
        ...(destinationType ? { automation_destination_type: destinationType } : {}),
        ...(destinationVersion === undefined ? {} : { automation_destination_version: destinationVersion }),
        ...(destinationCount === undefined ? {} : { automation_destination_count: destinationCount }),
        ...(errorCode ? { automation_error_code: errorCode } : {}),
        ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
        ...(queueMs === undefined ? {} : { queue_ms: queueMs }),
        ...(triggerLagMs === undefined ? {} : { trigger_lag_ms: triggerLagMs }),
        ...(recoveryScope ? { recovery_scope: recoveryScope } : {}),
        ...(recoveredCount === undefined ? {} : { recovered_count: recoveredCount }),
        ...(eventInsertId ? { $insert_id: createHash("sha256").update(eventInsertId).digest("hex") } : {}),
        $process_person_profile: false
      },
      groups: { organization: input.orgId },
      disableGeoip: true,
      ...(input.occurredAt && !Number.isNaN(input.occurredAt.getTime()) ? { timestamp: input.occurredAt } : {})
    });
  } catch { return; }
}

export function automationRunStartedTelemetry(run: Pick<AutomationRunTelemetry,
  "orgId" | "automationId" | "runId" | "createdAt" | "definition" | "occurrence">, sessionId: string, now = new Date()): AutomationTelemetryInput {
  const createdAt = run.createdAt instanceof Date ? run.createdAt : now;
  const trigger = run.definition?.trigger;
  const occurrence = run.occurrence;
  return {
    event: "automation_run_started",
    orgId: run.orgId,
    ...(run.definition?.owner?.principalId ? { memberId: run.definition.owner.principalId } : {}),
    automationId: run.automationId,
    runId: run.runId,
    sessionId,
    triggerType: trigger?.type,
    triggerVersion: trigger?.version,
    triggerSource: occurrence?.source,
    triggerEvent: occurrence?.event,
    queueMs: Math.max(0, now.getTime() - createdAt.getTime()),
    occurredAt: now
  };
}

export function automationRunFinishedTelemetry(run: AutomationRunTelemetry): AutomationTelemetryInput | undefined {
  if ((run.status !== "completed" && run.status !== "failed") || run.finishedAt === null) return undefined;
  if (run.deliveries?.some(delivery => delivery.status === "pending" || delivery.status === "claimed")) return undefined;
  const finishedAt = run.finishedAt instanceof Date ? run.finishedAt : new Date();
  const startedAt = run.startedAt instanceof Date ? run.startedAt : run.createdAt instanceof Date ? run.createdAt : finishedAt;
  const trigger = run.definition?.trigger;
  const occurrence = run.occurrence;
  return {
    event: "automation_run_finished",
    orgId: run.orgId,
    ...(run.definition?.owner?.principalId ? { memberId: run.definition.owner.principalId } : {}),
    automationId: run.automationId,
    runId: run.runId,
    sessionId: run.sessionId,
    status: run.status,
    triggerType: trigger?.type,
    triggerVersion: trigger?.version,
    triggerSource: occurrence?.source,
    triggerEvent: occurrence?.event,
    errorCode: run.errorCode,
    durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    occurredAt: finishedAt
  };
}
