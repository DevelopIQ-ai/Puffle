import * as memory from "@puffle/memory";
import { browserLoginOwnerMatches } from "./browser-login-owner.ts";
import { directAutomationComputerSessionId } from "./sandbox-scope.ts";

export class AutomationBrowserViewerUnavailable extends Error {
  /** Which check refused the viewer. The person sees one sentence; diagnostics keep this. */
  readonly code: string;
  constructor(reason = "unavailable") {
    super("This agent's browser is unavailable.");
    this.code = reason;
  }
}

type ViewerRunRow = { run_id: string; enabled: boolean | null; owner_principal_id: string | null; owner_clerk_organization_id: string | null };

/** Resolve the run behind the owner's conversation for both the screen and
 * its tab filter. Ordinary runs are watched without provisioning a browser;
 * recovery retains its separate account verification and startup authority. */
export async function resolveAutomationBrowserViewer(input: {
  orgId: string; sessionId: string; userId: string; clerkOrgId: string;
}) {
  const principalId = `clerk:${input.userId}`;
  async function load() {
    if (!browserLoginOwnerMatches(await memory.sessionOwnerIdentity(input.sessionId), { orgId: input.orgId, principalId })) {
      throw new AutomationBrowserViewerUnavailable("chat_owner_mismatch");
    }
    let rows = await memory.query<ViewerRunRow>(
    `SELECT r.run_id,d.enabled,d.owner_principal_id,d.owner_clerk_organization_id FROM automation_definition_runs r
      LEFT JOIN automation_definitions d ON d.org_id=r.org_id AND d.agent_id=r.agent_id
      WHERE r.org_id=$1 AND r.session_id=$2 AND r.status IN ('queued','running') ORDER BY r.created_at DESC LIMIT 2`,
    [input.orgId, input.sessionId]);
    const settled = rows.length === 0;
    if (rows.length === 0) {
      // Keep the last task's screen after completion. A later browser tool
      // call in the person's conversation restores that chat's own screen.
      rows = await memory.query<ViewerRunRow>(
        `SELECT r.run_id,d.enabled,d.owner_principal_id,d.owner_clerk_organization_id FROM automation_definition_runs r
          LEFT JOIN automation_definitions d ON d.org_id=r.org_id AND d.agent_id=r.agent_id
          WHERE r.org_id=$1 AND r.session_id=$2 AND r.status IN ('completed','failed')
            AND NOT EXISTS (SELECT 1 FROM browser_operations b
              WHERE b.org_id=r.org_id AND b.session_id=r.session_id AND b.created_at>r.created_at)
          ORDER BY r.created_at DESC,r.run_id DESC LIMIT 1`, [input.orgId, input.sessionId]);
    }
    if (rows.length === 0) return null;
    if (rows.length !== 1) throw new AutomationBrowserViewerUnavailable("multiple_active_runs");
    const run = await memory.getAutomationDefinitionRun(input.orgId, rows[0]!.run_id);
    if (!run || run.orgId !== input.orgId || run.sessionId !== input.sessionId) throw new AutomationBrowserViewerUnavailable("run_missing");
    if (settled && run.occurrence.source === "browser-recovery") return null;
    const definition = rows[0]!;
    if (definition.enabled !== true || definition.owner_principal_id?.replace(/^clerk:/u, "") !== input.userId
      || definition.owner_clerk_organization_id !== input.clerkOrgId) throw new AutomationBrowserViewerUnavailable("definition_owner_mismatch");
    if (run.definition.owner.principalId.replace(/^clerk:/u, "") !== input.userId
      || run.definition.owner.clerkOrganizationId !== input.clerkOrgId) throw new AutomationBrowserViewerUnavailable("run_owner_mismatch");
    if (run.occurrence.source !== "browser-recovery") {
      if (run.status === "queued") throw new AutomationBrowserViewerUnavailable("run_not_started");
      return { kind: "run" as const, run };
    }
    if (run.occurrence.event !== "verify") throw new AutomationBrowserViewerUnavailable("recovery_payload_invalid");
    const questionWait = run.inputWait?.kind === "question" && run.inputWait.expiresAt !== null
      && run.inputWait.expiresAt > new Date() ? run.accessWaitExecutionId ?? null : null;
    const payload = run.occurrence.payload as { failedRunId?: string; sourceSessionId?: string; accountBinding?: string };
    if (run.status !== "running" || !run.leaseToken
      || run.definition.owner.principalId.replace(/^clerk:/u, "") !== input.userId
      || run.definition.owner.clerkOrganizationId !== input.clerkOrgId
      || !payload.failedRunId || !payload.sourceSessionId || !/^[a-f0-9]{64}$/u.test(payload.accountBinding ?? "")) {
      throw new AutomationBrowserViewerUnavailable(run.status !== "running" ? "recovery_run_not_running" : !run.leaseToken ? "recovery_run_unleased"
        : "recovery_payload_invalid");
    }
    const failed = await memory.getAutomationDefinitionRun(input.orgId, payload.failedRunId);
    if (!failed || failed.orgId !== input.orgId || failed.automationId !== run.automationId || failed.status !== "failed"
      || failed.definition.owner.principalId.replace(/^clerk:/u, "") !== input.userId
      || failed.definition.owner.clerkOrganizationId !== input.clerkOrgId) {
      throw new AutomationBrowserViewerUnavailable("failed_run_mismatch");
    }
    const source = await memory.browserLoginSession(input.orgId, payload.sourceSessionId, principalId);
    let binding: string | null = null;
    if (source?.challenge) {
      try {
        const { browserTaskAccountBinding } = await import("./browser-saved-logins.ts");
        binding = browserTaskAccountBinding(source.challenge);
      } catch { /* An unreadable source never grants viewer authority. */ }
    }
    if (binding !== payload.accountBinding) throw new AutomationBrowserViewerUnavailable("account_binding_changed");
    if (![failed.sessionId, directAutomationComputerSessionId(input.orgId, failed.runId)].includes(payload.sourceSessionId)) {
      // Recovery may bind the owner's newly verified chat instead of the lost
      // original browser. Retain that exact binding and recheck it on every load.
      const sourceOwner = await memory.sessionOwnerIdentity(payload.sourceSessionId);
      if (!browserLoginOwnerMatches(sourceOwner, { orgId: input.orgId, principalId })
        || source?.phase !== "ready" || !source.resumeRevision || source.cancellationPending) throw new AutomationBrowserViewerUnavailable(
        source?.phase !== "ready" ? "source_sign_in_not_ready" : "source_owner_mismatch");
    }
    return { kind: "recovery" as const, run, questionWait, sourceSessionId: payload.sourceSessionId, accountBinding: payload.accountBinding! };
  }
  const admitted = await load();
  if (!admitted) return null;

  if (admitted.kind === "run") {
    const initialRun = admitted.run;
    const scope = { orgId: input.orgId, sessionId: directAutomationComputerSessionId(input.orgId, initialRun.runId), principalId };
    async function recheck() {
      const { authorizeAutomationMemberOrganization } = await import("./automation-run-auth.ts");
      await authorizeAutomationMemberOrganization(input.orgId, { clerkUserId: input.userId, clerkOrganizationId: input.clerkOrgId });
      const current = await load();
      const owner = await memory.sessionOwnerIdentity(scope.sessionId);
      if (current?.kind !== "run" || current.run.runId !== initialRun.runId
        || current.run.automationId !== initialRun.automationId) {
        throw new AutomationBrowserViewerUnavailable("run_changed");
      }
      if (owner === null && current.run.status === "running") throw new AutomationBrowserViewerUnavailable("run_browser_starting");
      if (owner?.tenantId !== input.orgId || owner.principalId !== `automation:${initialRun.automationId}`) {
        throw new AutomationBrowserViewerUnavailable("run_owner_mismatch");
      }
    }
    await recheck();
    return { kind: "run" as const, scope, recheck };
  }
  const { run: initialRun, questionWait, sourceSessionId, accountBinding } = admitted;
  const { automationDefinitionPrincipal } = await import("../automations/session.ts");
  const { authorizeAutomationOwner } = await import("./automation-run-auth.ts");
  const principal = automationDefinitionPrincipal(initialRun);
  const scope = { orgId: input.orgId, sessionId: directAutomationComputerSessionId(input.orgId, initialRun.runId),
    principalId, automationPrincipal: principal };
  async function recheck() {
    await authorizeAutomationOwner(input.orgId, principal);
    const current = await load();
    const owner = await memory.sessionOwnerIdentity(scope.sessionId);
    if (current?.kind !== "recovery" || current.run.runId !== initialRun.runId || current.run.leaseToken !== initialRun.leaseToken
      || current.run.resultRepairAttempts !== initialRun.resultRepairAttempts
      || current.sourceSessionId !== sourceSessionId || current.accountBinding !== accountBinding
      || current.questionWait !== questionWait
      || owner?.tenantId !== input.orgId || owner.principalId !== principal.principalId) {
      throw new AutomationBrowserViewerUnavailable(!current ? "recovery_ended" : "recovery_changed");
    }
  }
  await recheck();
  return { kind: "recovery" as const, scope, recheck, sourceSessionId, accountBinding };
}
