import { getAutomationDefinitionRun, query, type AutomationDefinitionRun } from "@puffle/memory";
import { isDeepStrictEqual } from "node:util";
import { executorRunScope } from "./executor-runs.ts";
import { automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { automationEmailRecipientMatches } from "./automation-run-guard.ts";
import { withOrgScope, type OrgScopedContext } from "./org.ts";
import type { InvocationReference } from "./executor-invocation.ts";

/** New identities come from a runtime-owned report-only continuation.
 * Older parked approvals retain only their exact saved operation. */
export function bindAutomationReportOperation(run: Pick<AutomationDefinitionRun, "runId" | "resultRepairState" | "resultRepairReason">
  & { definition: Pick<AutomationDefinitionRun["definition"], "destinations"> }, input: InvocationReference, write = true, legacyApproved = false): InvocationReference {
  const state = run.resultRepairState as { reportSend?: {
    destinationId: string; connection: string; tool: string; target: string; subject: string; report: string; reportDeliveryKey: string; arguments: Record<string, unknown>;
  } } | null;
  const send = state?.reportSend;
  if (!write) return input;
  if (!send || send.reportDeliveryKey !== `automation-definition:${run.runId}:${send.destinationId}`) {
    if (legacyApproved) return input;
    if (input.reportDeliveryKey) throw new Error("A report identity requires the runtime's report-send continuation. Nothing was sent.");
    return input;
  }
  const key = `automation-definition:${run.runId}:${send.destinationId}`;
  const destination = run.definition.destinations.find(item => item.destinationId === send.destinationId && item.type === "email");
  const config = destination?.config as { target?: unknown; connection?: unknown } | undefined;
  if (input.connection !== send.connection || input.tool !== send.tool || config?.target !== send.target
    || typeof config.connection === "string" && config.connection !== send.connection
    || input.reportDeliveryKey !== undefined && input.reportDeliveryKey !== key
    || !automationEmailRecipientMatches(input.arguments, send.target)) {
    throw new Error("This continuation can only send its saved report to its configured email destination. Nothing was sent.");
  }
  if (!send.arguments || typeof send.arguments !== "object" || Array.isArray(send.arguments)) {
    throw new Error("This report's saved sender arguments are unavailable. Nothing was sent.");
  }
  const arguments_ = structuredClone(send.arguments);
  const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
  const nested = object(arguments_.input);
  let bodies = 0;
  for (const place of [arguments_, nested, object(nested?.body)]) {
    if (!place) continue;
    for (const field of ["to", "recipient", "recipients", "recipient_email", "to_email", "email", "email_address"]) {
      if (place[field] !== undefined) place[field] = Array.isArray(place[field]) ? [send.target] : send.target;
    }
    for (const field of ["cc", "bcc", "cc_emails", "bcc_emails"]) {
      if (place[field] !== undefined) delete place[field];
    }
    for (const field of ["subject", "title"]) if (typeof place[field] === "string") place[field] = send.subject;
    for (const field of ["body", "text", "content", "message", "message_text", "html", "body_text", "body_html"]) {
      if (typeof place[field] !== "string") continue;
      const html = field === "html" || field === "body_html";
      place[field] = html ? `<pre>${send.report.replace(/[&<>]/gu, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!)}</pre>` : send.report;
      bodies += 1;
    }
    if (typeof place.is_html === "boolean") place.is_html = false;
  }
  if (bodies === 0) throw new Error("The report sender has no supported body field. Nothing was sent.");
  return { ...input, reportDeliveryKey: key, arguments: arguments_ };
}

/** Upgrade compatibility is limited to a saved operation. Only its original call can replay a completed result. */
export async function legacyAutomationReportOperation(run: Pick<AutomationDefinitionRun, "orgId" | "runId" | "automationId" | "sessionId" | "resultRepairState">
  & { definition: Pick<AutomationDefinitionRun["definition"], "destinations"> },
  input: InvocationReference, write = true, outerCallId?: string): Promise<boolean> {
  if (!write || !input.reportDeliveryKey || (run.resultRepairState as { reportSend?: unknown } | null)?.reportSend) return false;
  const destination = run.definition.destinations.find(item => item.type === "email" && input.reportDeliveryKey === `automation-definition:${run.runId}:${item.destinationId}`);
  const config = destination?.config as { target?: unknown; connection?: unknown } | undefined;
  if (!config || typeof config.target !== "string" || typeof config.connection === "string" && config.connection !== input.connection
    || !automationEmailRecipientMatches(input.arguments, config.target)) return false;
  const rows = await query<{ fixed_operation: InvocationReference & { identity?: unknown } }>(
    `SELECT fixed_operation FROM executor_runs WHERE org_id=$1 AND owner_key=$2 AND source_session_id=$3
      AND fixed_operation->>'reportDeliveryKey'=$4 AND approval_cancelled_at IS NULL
      AND (state IN ('awaiting_approval','in_flight') OR (state='completed' AND regexp_replace(run_key, ':[^:]*$', '')=$8))
      AND approval_principal->>'principalType'='service' AND approval_principal->>'principalId'=$5
      AND approval_principal->'attributes'->>'runId'=$6
      AND approval_principal->'attributes'->>'automationId'=$7`,
    [run.orgId, executorRunScope({ orgId: run.orgId, principalType: "service", principalId: `automation:${run.automationId}` }).ownerKey,
      run.sessionId, input.reportDeliveryKey, `automation:${run.automationId}`, run.runId, run.automationId, outerCallId ?? null]);
  return rows.some(({ fixed_operation: fixed }) => isDeepStrictEqual(input, { connection: fixed.connection, tool: fixed.tool,
    arguments: fixed.arguments, reportDeliveryKey: fixed.reportDeliveryKey }));
}

export async function runtimeAutomationReportOperation(ctx: OrgScopedContext, input: InvocationReference, outerCallId?: string): Promise<InvocationReference> {
  const principal = ctx.session.auth.current;
  if (!isAutomationPrincipal(principal)) return input;
  return withOrgScope(ctx, async caller => {
    const run = await getAutomationDefinitionRun(caller.orgId, String(principal!.attributes!.runId));
    const send = (run?.resultRepairState as { reportSend?: { connection: string; tool: string } } | null)?.reportSend;
    if (!send && !input.reportDeliveryKey) return input;
    if (!run?.leaseToken || run.status !== "running" || run.automationId !== principal!.attributes!.automationId
      || run.sessionId !== ctx.session.id || automationLeaseProof(run.leaseToken) !== principal!.attributes!.automationLeaseProof) {
      throw new Error("The report send no longer owns its run. Nothing was sent.");
    }
    // Only the pinned sender is transformed here. Other writes are rejected by
    // the final effect-aware boundary; reads remain available for recovery.
    if (send && (send.connection !== input.connection || send.tool !== input.tool)) return input;
    return bindAutomationReportOperation(run, input, true, await legacyAutomationReportOperation(run, input, true, outerCallId));
  });
}
