import { claimOperatorIncident, findTenant, type OperatorIncidentAdmission } from "@puffle/memory";
import type { IncidentSeverity } from "./incident-classification.ts";

export type IncidentAdmission = Pick<OperatorIncidentAdmission, "notice" | "occurrences" | "sinceLastNotice"> &
  Partial<Pick<OperatorIncidentAdmission, "affectedWorkspaces" | "windowStart" | "windowEnd">>;
export interface IncidentAdmissionContext {
  environment: string;
  failureCode: string;
  operation: string;
  severity: IncidentSeverity;
  /** First notice only once this many occurrences share the fingerprint. */
  noticeAfterOccurrences?: number;
}

/** Runtime hooks resolve the verified workspace before recording operator metadata. */
export async function admitScopedProductionIncident(
  orgId: string, occurrenceId: string, fingerprint: string, notificationsEnabled: boolean,
  context?: IncidentAdmissionContext
): Promise<IncidentAdmission> {
  const tenant = await findTenant(orgId);
  if (tenant === null || tenant.status !== "active") throw new Error("incident tenant unavailable");
  return admitProductionIncident(orgId, occurrenceId, fingerprint, notificationsEnabled, context);
}

/** Only verified runtime/console callers and the authenticated platform drain call this. */
export async function admitProductionIncident(
  orgId: string, occurrenceId: string, fingerprint: string, notificationsEnabled: boolean,
  context: IncidentAdmissionContext = { environment: "production", failureCode: "turn_failed", operation: "agent.turn", severity: "error" }
): Promise<IncidentAdmission> {
  return claimOperatorIncident({ ...context, orgId: orgId || undefined, occurrenceId, fingerprint, notificationsEnabled });
}
