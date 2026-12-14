import type { FailureCode } from "./incident-classification.ts";
import { AUTOMATION_EXPECTED_FAILURE_CODES, query } from "@puffle/memory";
import { errorAlertEnvironment, errorAlertWebhook } from "./error-alert-routing.ts";
import { reportErrorIncident } from "./production-incident.ts";
import { automationErrorCode, automationErrorPhase } from "./automation-error-code.ts";
import { consoleEventIdentity } from "./posthog-events.ts";
import { postHogTelemetryConfig } from "./posthog-telemetry-config.ts";
import type { TelemetryIdentity } from "./posthog-telemetry-identity.ts";
import { memberId } from "./org.ts";

interface AutomationFailureOwner {
  orgId: string;
  principalId: string;
  clerkOrganizationId: string;
  sessionId: string;
}

export async function automationFailureOwnerIdentity(
  owner: AutomationFailureOwner,
  env: NodeJS.ProcessEnv = process.env
): Promise<TelemetryIdentity | undefined> {
  return consoleEventIdentity({
    orgId: owner.orgId,
    userId: memberId({ principalId: owner.principalId }),
    clerkOrgId: owner.clerkOrganizationId,
    sessionId: owner.sessionId
  }, postHogTelemetryConfig(env));
}

/** Read only settled failures, in an already verified tenant database scope. */
export async function reportAutomationFailures(orgId: string, dependencies: {
  env?: NodeJS.ProcessEnv; report?: typeof reportErrorIncident;
  identity?: typeof automationFailureOwnerIdentity;
} = {}): Promise<void> {
  const env = dependencies.env ?? process.env;
  if (!errorAlertWebhook(env)) return;
  const prefix = `automation-report:${errorAlertEnvironment(env)}:`;
  const rows = await query<{
    run_id: string; agent_id: string; session_id: string | null; error_code: string | null;
    created_at: Date; started_at: Date | null; finished_at: Date;
    delivery_id: string | null; delivery_error_code: string | null;
    trigger_type: string | null; trigger_source: string | null; trigger_event: string | null; destination_type: string | null;
    owner_principal_id: string | null; owner_clerk_organization_id: string | null;
    pause_reason: string | null; consecutive_failures: number | null;
  }>(
    `SELECT r.run_id,r.agent_id,r.session_id,r.error_code,r.created_at,r.started_at,r.finished_at,
       r.definition_snapshot->'trigger'->>'type' AS trigger_type,
       r.occurrence->>'source' AS trigger_source,r.occurrence->>'event' AS trigger_event,
       r.definition_snapshot->>'owner_principal_id' AS owner_principal_id,
       r.definition_snapshot->>'owner_clerk_organization_id' AS owner_clerk_organization_id,
       failed_delivery.destination_type,failed_delivery.delivery_id,failed_delivery.error_code AS delivery_error_code,
       r.pause_reason,r.pause_consecutive_failures AS consecutive_failures
     FROM automation_definition_runs r
     LEFT JOIN LATERAL (
       SELECT d.destination_snapshot->>'type' AS destination_type,d.delivery_id,d.error_code
       FROM automation_definition_deliveries d
       WHERE d.org_id=r.org_id AND d.run_id=r.run_id AND d.status='failed'
       ORDER BY COALESCE(d.error_code = ANY($3::text[]),false),d.settled_at DESC NULLS LAST,d.delivery_id LIMIT 1
     ) failed_delivery ON true
     WHERE r.org_id=$1 AND r.status='failed' AND r.finished_at >= now()-interval '24 hours'
       AND (r.error_code IS NULL OR r.error_code <> ALL($3::text[])
         OR failed_delivery.delivery_id IS NOT NULL
           AND (failed_delivery.error_code IS NULL OR failed_delivery.error_code <> ALL($3::text[])))
       AND NOT EXISTS (SELECT 1 FROM production_incident_occurrences o
         WHERE o.org_id=r.org_id AND o.occurrence_id=$2 || r.run_id::text)
     ORDER BY r.finished_at,r.run_id LIMIT 20`, [orgId,prefix,AUTOMATION_EXPECTED_FAILURE_CODES]);
  for (const row of rows) {
    const code: FailureCode = row.error_code === "model_unavailable" ? "model_unavailable"
      : row.error_code === "operation_timeout" ? "operation_timeout"
        : row.error_code === "service_unavailable" ? "service_unavailable"
          : row.error_code === "connection_auth_failed" ? "connection_auth_failed"
            : row.error_code === "tool_failed" ? "tool_failed" : "automation_failed";
    let identity: TelemetryIdentity | undefined;
    if (row.owner_principal_id && row.owner_clerk_organization_id) {
      try {
        identity = await (dependencies.identity ?? automationFailureOwnerIdentity)({
          orgId,
          principalId: row.owner_principal_id,
          clerkOrganizationId: row.owner_clerk_organization_id,
          sessionId: row.session_id ?? `automation:${row.agent_id}`
        }, env);
      } catch {}
    }
    const recorded = await (dependencies.report ?? reportErrorIncident)({
      kind: "automation_failed", orgId, occurrenceId: row.run_id,
      ownerUserId: row.owner_principal_id ?? undefined,
      sessionId: row.session_id ?? undefined, operation: "automation.run", failureCode: code,
      error: { code: automationErrorCode(row.error_code), phase: automationErrorPhase(row.error_code) },
      occurredAt: row.finished_at,
      automation: {
        automationId: row.agent_id,
        runId: row.run_id,
        errorCode: automationErrorCode(row.error_code),
        triggerType: row.trigger_type,
        triggerSource: row.trigger_source,
        triggerEvent: row.trigger_event,
        destinationType: row.destination_type,
        ...(row.delivery_id ? { deliveryId: row.delivery_id, deliveryErrorCode: automationErrorCode(row.delivery_error_code) } : {}),
        durationMs: Math.max(0, row.finished_at.getTime() - (row.started_at ?? row.created_at).getTime()),
        // The breaker stopping this automation is the part of the failure the
        // owner has to act on, so the notice carries it rather than only the run.
        ...(row.pause_reason === "needs_owner" || row.pause_reason === "consecutive_failures"
          ? { pauseReason: row.pause_reason, consecutiveFailures: row.consecutive_failures }
          : {})
      }
    }, identity, { env });
    if (recorded) await query(
      `INSERT INTO production_incident_occurrences (org_id,occurrence_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [orgId,prefix+row.run_id]);
  }
}
