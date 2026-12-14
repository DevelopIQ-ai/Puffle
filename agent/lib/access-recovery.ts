import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ensureDeploymentSecrets, executorV2CredentialKey, getTenant, getAutomationDefinitionRun, resumeAutomationDefinitionAccessWait, settleAutomationDefinitionOperation, listExpiredAutomationInputWaitTurns, markAutomationInputWaitAccepted, query, readAutomationInputWaitDispatch, selfhostInstanceOrganization, selfhostMember, withTenantDatabase } from "@puffle/memory";
import type { ToolCallContext } from "@puffle/executor";
import { SessionNotActiveError } from "eve/client";
import type { RouteHandlerArgs } from "eve/channels";
import type { Session } from "eve/sessions";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";
import { accountDirectoryConfigured, accountMembershipPage } from "./account-directory.ts";
import { orgIdForClerk } from "./org-id.ts";
import { AutomationOwnerAuthorizationError, authorizeAutomationMemberOrganization, authorizeAutomationOwner, automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { automationOperationFingerprint } from "./automation-run-guard.ts";
import { canManageWorkspaceConfig, memberId, requireOrgCaller, verifiedAutomationMember, withOrgScope, assertPreviewTenant, type OrgScopedContext } from "./org.ts";
import { embeddedRuleDecision, heldEmbeddedContext } from "./executor-v2-approvals.ts";
import { executorAccessCaller } from "./executor-access.ts";
import { v2FixedOperationPreflight } from "./executor-v2-connections.ts";
import { executorRunKey, executorRunScope, codeFingerprint } from "./executor-runs.ts";
import { eveInternalConnection, eveInternalHost } from "./eve-internal-connection.ts";
import { memberAuthAttributes, resolveCurrentChannelMember } from "./channel-member.ts";
import { automationDefinitionPrincipal } from "../automations/session.ts";
import { readWebhookBody } from "./webhook-body.ts";
import { authProvider, selfhostClerkPermissions, selfhostClerkRole } from "./auth-provider.ts";
import { gatewayAuthEnabled } from "./gateway-auth.ts";
import { parseNativeInputWaitAnswers } from "./input-wait-answers.ts";

const principalSchema = z.object({
  authenticator: z.string().min(1), principalId: z.string().min(1), principalType: z.enum(["user", "service"]),
  attributes: z.record(z.string(), z.union([z.string(), z.array(z.string())]))
});
export const fixedAccessOperationSchema = z.object({
  connection: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()), identity: z.string().nullable(),
  reportDeliveryKey: z.string().min(1).max(512).optional()
});
const principalAttributes = ["orgId", "clerkUserId", "clerkOrganizationId", "clerkOrganizationRole", "clerkOrganizationPermissions", "selfhostSessionId",
  "automationId", "runId", "automationRevisionId", "automationLeaseProof", "automationInferencePrincipalId",
  "automationInferenceClerkOrganizationId", "automationDefinitionModel", "automationRuntimeDeliveryMode", "automationApprovalSends", "automationHasEarlierFinishedRun",
  "automationBrowserAuthorized", "automationAllWritesBlocked", "automationBlockedOperationFingerprints", "automationBrowserRecoverySourceSession", "automationBrowserRecoveryAccountBinding"];

export const ACCESS_RENEWAL_CLOSURE_REPLY = "Continuing your task.";
export const ACCESS_RENEWAL_CLOSURE_NOTICE = "The old access card expired and the user requested a new one. Cancelling the expired request only closes it; the user did not decline the action. This turn only closes the old access card. A separate recovery continuation handles rechecking the exact unfinished action and requesting its fresh card. End this turn without calling connected services, running code, changing settings, reconnecting, or repeating work. If a structured result is required, use only eve__reply to return that result. If you reply, say only: Continuing your task.";

export interface AccessApprovalRow {
  run_key: string;
  owner_key: string;
  state: string;
  execution_id: string | null;
  paused_call: string | null;
  paused_account_label: string | null;
  paused_preview?: unknown;
  setup_service: string | null;
  source_session_id: string | null;
  approval_call_id: string | null;
  approval_turn_id: string | null;
  approval_request_id: string | null;
  approval_expires_at: Date;
  approval_principal: unknown;
  approval_tool_context: unknown;
  fixed_operation: unknown;
  renewal_call_id: string | null;
  renewal_execution_call_id: string | null;
  renewal_approved_by?: unknown;
  approval_decision: "approve" | "decline" | null;
  approval_decided_by: unknown;
  approval_cancelled_at: Date | null;
  approval_resume_settled_at?: Date | null;
  approval_cleanup_at?: Date | null;
}

function storedPrincipal(value: unknown): SessionAuthContext | null {
  const parsed = principalSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function persistedPrincipal(ctx: OrgScopedContext): SessionAuthContext | null {
  const principal = ctx.session.auth.current;
  if (!principal) return null;
  return storedPrincipal({ ...principal, authenticator: principal.authenticator ?? "access-decision",
    attributes: Object.fromEntries(principalAttributes.flatMap(key => principal.attributes?.[key] === undefined
      || key === "automationHasEarlierFinishedRun" && !["true", "false"].includes(String(principal.attributes[key]))
      ? [] : [[key, principal.attributes[key]]])) });
}

export function accessApprovalContext(row: AccessApprovalRow): OrgScopedContext | null {
  const principal = storedPrincipal(row.approval_principal);
  return principal === null || !row.source_session_id ? null : {
    session: { id: row.source_session_id, auth: { current: principal },
      ...(row.approval_turn_id ? { turn: { id: row.approval_turn_id } } : {}) }
  };
}

export async function saveAccessOperation(ctx: OrgScopedContext, input: z.infer<typeof fixedAccessOperationSchema> | null, callId: string, program: string): Promise<void> {
  const caller = requireOrgCaller(ctx);
  const principal = persistedPrincipal(ctx);
  if (!principal) return;
  const scope = executorRunScope(caller);
  const key = executorRunKey(callId, codeFingerprint(program));
  const rows = await query<{ execution_id: string | null }>(
    `UPDATE executor_runs SET fixed_operation=$4, approval_principal=$5
      WHERE org_id=$1 AND owner_key=$2 AND run_key=$3 AND state='awaiting_approval'
        AND (fixed_operation IS NULL OR (fixed_operation=$4::jsonb AND approval_principal=$5::jsonb))
      RETURNING execution_id`,
    [caller.orgId, scope.ownerKey, key, input === null ? null : JSON.stringify(input), JSON.stringify(principal)]
  );
  const context = rows[0]?.execution_id ? heldEmbeddedContext(rows[0].execution_id, scope.ownerKey) : null;
  if (context) await query(`UPDATE executor_runs SET approval_tool_context=$4
    WHERE org_id=$1 AND owner_key=$2 AND run_key=$3 AND state='awaiting_approval'`,
  [caller.orgId, scope.ownerKey, key, JSON.stringify({ connector: context.connector, tool: context.tool, scope: context.scope,
    accountLabel: context.accountLabel, profileId: context.profileId, profileName: context.profileName,
    profileRevision: context.profileRevision, deployment: context.deployment, readOnly: context.readOnly,
    readOnlyVerified: context.readOnlyVerified, readOnlyReviewed: context.readOnlyReviewed, destructive: context.destructive })]);
}

export async function readAccessRenewalOperation(ctx: OrgScopedContext, input: { connection: string; tool: string; arguments: Record<string, unknown> }, callId?: string): Promise<
  { status: "not_renewal" } | { status: "refused" } | { status: "ready"; operation: z.infer<typeof fixedAccessOperationSchema>; executionId: string | null; runKey: string; approval?: { call: string; identity: string; context: unknown } }
> {
  const principal = ctx.session.auth.current;
  const runKey = principal?.attributes?.accessRecoveryRunKey;
  const generation = principal?.attributes?.accessRecoveryRenewalCallId;
  if (runKey === undefined && generation === undefined) return { status: "not_renewal" };
  if (typeof runKey !== "string" || typeof generation !== "string") return { status: "refused" };
  return withOrgScope(ctx, async caller => {
    const rows = await query<AccessApprovalRow>(`SELECT * FROM executor_runs WHERE org_id=$1 AND run_key=$2
      AND source_session_id=$3 AND renewal_call_id=$4 AND approval_cancelled_at IS NULL AND state='declined'`,
    [caller.orgId, runKey, ctx.session.id, generation]);
    const row = rows[0];
    const original = row ? accessApprovalContext(row) : null;
    const operation = fixedAccessOperationSchema.safeParse(row?.fixed_operation);
    if (!row || !original || !operation.success || operation.data.identity === null
      || !isDeepStrictEqual(persistedPrincipal(ctx), storedPrincipal(row.approval_principal))
      || row.owner_key !== executorRunScope(caller).ownerKey
      || operation.data.connection !== input.connection || operation.data.tool !== input.tool
      || !isDeepStrictEqual(operation.data.arguments, input.arguments)) return { status: "refused" };
    if (isAutomationPrincipal(principal)) await authorizeAutomationOwner(caller.orgId, principal);
    else {
      const member = await verifiedAutomationMember(caller, principal);
      if (!member) return { status: "refused" };
      await authorizeAutomationMemberOrganization(caller.orgId, member);
    }
    const approvedBy = storedPrincipal(row.renewal_approved_by);
    const approval = approvedBy && row.paused_call && row.approval_tool_context != null
      && await accessDecisionAllowed({ ...row, approval_decision: "approve", approval_decided_by: approvedBy })
      ? { call: row.paused_call, identity: operation.data.identity, context: row.approval_tool_context } : undefined;
    if (callId === undefined) return { status: "ready", operation: operation.data, executionId: row.execution_id, runKey: row.run_key, ...(approval ? { approval } : {}) };
    const claimed = await query(`UPDATE executor_runs SET renewal_execution_call_id=$5
      WHERE org_id=$1 AND run_key=$2 AND source_session_id=$3 AND renewal_call_id=$4
        AND approval_cancelled_at IS NULL AND (renewal_execution_call_id IS NULL OR renewal_execution_call_id=$5) RETURNING run_key`,
    [caller.orgId, runKey, ctx.session.id, generation, callId]);
    if (claimed.length > 0 && isAutomationPrincipal(principal) && row.execution_id && row.approval_call_id) {
      const runId = principal?.attributes?.runId;
      const active = typeof runId === "string" ? await getAutomationDefinitionRun(caller.orgId, runId) : null;
      if (!active?.leaseToken || active.status !== "running" || active.sessionId !== ctx.session.id
        || automationLeaseProof(active.leaseToken) !== principal?.attributes?.automationLeaseProof) return { status: "refused" };
      if (active.accessWaitExecutionId === row.execution_id) {
        const { connection, tool, arguments: args } = operation.data;
        await settleAutomationDefinitionOperation({ orgId: caller.orgId, runId: active.runId, leaseToken: active.leaseToken,
          callId: row.approval_call_id, operationFingerprint: automationOperationFingerprint({ connection, tool, arguments: args }), outcome: "not_started" });
        if (!await resumeAutomationDefinitionAccessWait({ orgId: caller.orgId, runId: active.runId, leaseToken: active.leaseToken,
          sessionId: ctx.session.id!, executionId: row.execution_id })) return { status: "refused" };
      }
    }
    return claimed.length > 0 ? { status: "ready", operation: operation.data, executionId: row.execution_id, runKey: row.run_key, ...(approval ? { approval } : {}) } : { status: "refused" };
  });
}

export async function bindAccessRequest(ctx: OrgScopedContext, request: { requestId: string; action: { callId: string; toolName: string } }): Promise<void> {
  if (request.action.toolName !== "run") return;
  await withOrgScope(ctx, caller => query(`UPDATE executor_runs SET approval_request_id=$5
    WHERE org_id=$1 AND owner_key=$2 AND approval_session_id=$3 AND approval_call_id=$4
      AND state='awaiting_approval' AND (approval_request_id IS NULL OR approval_request_id=$5)`,
  [caller.orgId, executorRunScope(caller).ownerKey, ctx.session.id, request.action.callId, request.requestId]));
}

/**
 * The recovery identity, when this session's own agent settled the request
 * through access recovery. Before eve 0.69 the answer's sender became the
 * turn's caller and carried the request's recovery marker. Now the turn keeps
 * its caller, and the run tool's response policy admits a service responder
 * only with that marker, so a service settlement by the turn's own principal
 * is that recovery: this returns the caller as 0.67 saw it.
 */
function ownRecoveryContext(ctx: OrgScopedContext, requestId: string, responderPrincipalId: string): OrgScopedContext | null {
  const current = ctx.session.auth.current;
  if (current?.principalId !== responderPrincipalId) return null;
  if (current.attributes?.accessRecoveryRequestId !== requestId && !isAutomationPrincipal(current)) return null;
  return { ...ctx, session: { ...ctx.session, auth: { ...ctx.session.auth,
    current: { ...current, attributes: { ...current.attributes, accessRecoveryRequestId: requestId } } } } };
}

export async function recordNativeAccessApproval(ctx: OrgScopedContext, requestId: string, responderPrincipalId: string): Promise<void> {
  await withOrgScope(ctx, async caller => {
    const rows = await query<AccessApprovalRow>(`SELECT * FROM executor_runs WHERE org_id=$1 AND approval_session_id=$2
      AND approval_request_id=$3 AND state='awaiting_approval' AND approval_cancelled_at IS NULL
      AND approval_expires_at>clock_timestamp()`, [caller.orgId, ctx.session.id, requestId]);
    const row = rows.length === 1 ? rows[0] : undefined;
    if (!row) return;
    const candidate = storedPrincipal(row.approval_decided_by);
    if (candidate?.principalType === "user" && candidate.principalId === responderPrincipalId) {
      await query(`UPDATE executor_runs SET approval_decision='approve', approval_resume_settled_at=clock_timestamp()
        WHERE org_id=$1 AND run_key=$2 AND approval_request_id=$3 AND approval_decision IS DISTINCT FROM 'decline'
          AND approval_decided_by=$4::jsonb AND state='awaiting_approval' AND approval_cancelled_at IS NULL
          AND approval_expires_at>clock_timestamp()`, [caller.orgId, row.run_key, requestId, JSON.stringify(candidate)]);
      return;
    }
    const recovery = ownRecoveryContext(ctx, requestId, responderPrincipalId);
    if (!recovery || !await rowAuthorized(recovery, row)) return;
    await query(`UPDATE executor_runs SET approval_resume_settled_at=clock_timestamp()
      WHERE org_id=$1 AND run_key=$2 AND approval_request_id=$3 AND approval_decision IS DISTINCT FROM 'decline'
        AND state='awaiting_approval' AND approval_cancelled_at IS NULL AND approval_expires_at>clock_timestamp()`,
    [caller.orgId, row.run_key, requestId]);
  });
}

export function restoredAccessApprovalPrincipal(ctx: OrgScopedContext, row: AccessApprovalRow): SessionAuthContext | null {
  const original = storedPrincipal(row.approval_principal);
  if (!original) return null;
  const internal = typeof row.approval_request_id === "string"
    && ctx.session.auth.current?.attributes?.accessRecoveryRequestId === row.approval_request_id;
  const native = row.approval_decision === "approve" && ctx.session.auth.current?.principalType === "user"
    && isDeepStrictEqual(persistedPrincipal(ctx), storedPrincipal(row.approval_decided_by));
  return internal || native ? { ...original,
    attributes: { ...original.attributes, accessRecoveryRequestId: row.approval_request_id! } } : original;
}

export async function cancelAccessRequests(ctx: OrgScopedContext, turnId: string): Promise<void> {
  await withOrgScope(ctx, async caller => {
    const rows = await query<AccessApprovalRow>(`UPDATE executor_runs SET approval_cancelled_at=clock_timestamp(),
      approval_resume_settled_at=clock_timestamp()
    WHERE org_id=$1 AND ((approval_session_id=$2 AND approval_turn_id=$3)
        OR (source_session_id=$2 AND source_turn_id=$3))
      AND approval_principal IS NOT NULL AND state IN ('awaiting_approval','declined','abandoned') RETURNING *`,
    [caller.orgId, ctx.session.id, turnId]);
    const { closeExecutorAccessWait } = await import("./executor.ts");
    for (const row of rows) await closeExecutorAccessWait(ctx, row);
  });
}

export async function recordNativeAccessExpiry(ctx: OrgScopedContext, requestId: string): Promise<void> {
  await withOrgScope(ctx, async caller => {
    const rows = await query<AccessApprovalRow>(`UPDATE executor_runs SET state='declined', settled_at=COALESCE(settled_at,clock_timestamp()),
      approval_expires_at=LEAST(approval_expires_at,clock_timestamp()),
      approval_resume_settled_at=COALESCE(approval_resume_settled_at,clock_timestamp())
      WHERE org_id=$1 AND approval_session_id=$2 AND approval_request_id=$3 AND approval_principal IS NOT NULL
        AND state IN ('awaiting_approval','declined') AND approval_decision IS NULL
        AND renewal_call_id IS NULL AND approval_cancelled_at IS NULL RETURNING *`, [caller.orgId, ctx.session.id, requestId]);
    const { closeExecutorAccessWait } = await import("./executor.ts");
    for (const row of rows) {
      if (await closeExecutorAccessWait(ctx, row)) await query(`UPDATE executor_runs SET approval_cleanup_at=clock_timestamp()
        WHERE org_id=$1 AND run_key=$2 AND approval_request_id=$3 AND state='declined' AND renewal_call_id IS NULL`,
      [caller.orgId, row.run_key, requestId]);
    }
  });
}

export async function recordNativeAccessDecline(ctx: OrgScopedContext, requestId: string, responderPrincipalId: string): Promise<void> {
  await withOrgScope(ctx, async caller => {
    const rows = await query<AccessApprovalRow>(`SELECT * FROM executor_runs WHERE org_id=$1 AND approval_session_id=$2
      AND approval_request_id=$3 AND approval_principal IS NOT NULL AND state IN ('awaiting_approval','declined')
      AND renewal_call_id IS NULL AND approval_cancelled_at IS NULL`, [caller.orgId, ctx.session.id, requestId]);
    const row = rows.length === 1 ? rows[0] : undefined;
    if (!row) return;
    let principal: SessionAuthContext | null = null;
    const decidedBy = storedPrincipal(row.approval_decided_by);
    if (decidedBy?.principalType === "user" && decidedBy.principalId === responderPrincipalId) principal = decidedBy;
    else if (row.approval_decision === "decline" && ownRecoveryContext(ctx, requestId, responderPrincipalId)
      && await accessDecisionAllowed(row, "decline")) principal = decidedBy;
    else if (responderPrincipalId.startsWith("clerk:")) {
      principal = await authorizeConnectionResumeMember(caller.orgId, responderPrincipalId.slice("clerk:".length));
    } else if (responderPrincipalId.startsWith("slack:")) {
      const auth = { authenticator: "slack-webhook", principalType: "user", principalId: responderPrincipalId, attributes: { orgId: caller.orgId } };
      const member = await resolveCurrentChannelMember(caller.orgId, auth);
      if (member) principal = { ...auth, attributes: { ...auth.attributes, ...memberAuthAttributes(member) } };
    }
    if (!principal) return;
    const responder: OrgScopedContext = { session: { ...ctx.session, auth: { current: principal } } };
    if (!await rowAuthorized(responder, row, "decline")) return;
    const saved = await query<AccessApprovalRow>(`UPDATE executor_runs SET approval_decision='decline', approval_decided_by=$4,
      approval_resume_settled_at=clock_timestamp() WHERE org_id=$1 AND run_key=$2 AND approval_request_id=$3
        AND state IN ('awaiting_approval','declined') AND approval_decision IS DISTINCT FROM 'approve' AND renewal_call_id IS NULL RETURNING *`,
    [caller.orgId, row.run_key, requestId, JSON.stringify(principal)]);
    if (!saved[0]) return;
    const { closeExecutorAccessWait } = await import("./executor.ts");
    await closeExecutorAccessWait(responder, saved[0]);
  });
}

async function rowAuthorized(ctx: OrgScopedContext, row: AccessApprovalRow, decision?: "decline"): Promise<boolean> {
  const caller = requireOrgCaller(ctx);
  const original = accessApprovalContext(row);
  if (!original) return row.owner_key === executorRunScope(caller).ownerKey;
  const owner = requireOrgCaller(original);
  if (owner.orgId !== caller.orgId || row.owner_key !== executorRunScope(owner).ownerKey) return false;
  if (!decision && isAutomationPrincipal(original.session.auth.current)) {
    try { await authorizeAutomationOwner(caller.orgId, original.session.auth.current); }
    catch (cause) {
      if (cause instanceof AutomationOwnerAuthorizationError) return false;
      throw cause;
    }
  }
  else if (!decision && row.fixed_operation) {
    const member = await verifiedAutomationMember(owner, original.session.auth.current);
    if (!member) return false;
    await authorizeAutomationMemberOrganization(caller.orgId, member);
  }
  if (caller.principalType === "service") {
    return ctx.session.auth.current?.attributes?.accessRecoveryRequestId === row.approval_request_id
      && caller.principalId === owner.principalId
      && (typeof row.renewal_call_id === "string"
        && (ctx.session.auth.current?.attributes?.accessRecoveryRenewalCallId === row.renewal_call_id
          || ctx.session.auth.current?.attributes?.accessRecoveryClosingRenewalCallId === row.renewal_call_id)
        || await accessDecisionAllowed(row, decision) || !decision && await accessRuleAllowed(row));
  }
  if (memberId(caller) === memberId(owner)) return true;
  if (row.paused_call?.split(".")[1] !== "org") return false;
  const member = await verifiedAutomationMember(caller, ctx.session.auth.current);
  if (!member) return false;
  const current = await authorizeConnectionResumeMember(caller.orgId, member.clerkUserId);
  return current !== null && canManageWorkspaceConfig(requireOrgCaller({ session: { auth: { current } } }));
}

async function accessDecisionAllowed(row: AccessApprovalRow, decision?: "decline"): Promise<boolean> {
  const principal = storedPrincipal(row.approval_decided_by);
  if (!row.approval_decision || !principal || principal.principalType !== "user") return false;
  const ctx: OrgScopedContext = { session: { auth: { current: principal } } };
  const caller = requireOrgCaller(ctx);
  if (!caller.clerkUserId || !caller.clerkOrganizationId) return false;
  const current = await authorizeConnectionResumeMember(caller.orgId, caller.clerkUserId);
  return current !== null && await rowAuthorized({ session: { auth: { current } } }, row, decision);
}

export async function readAccessApproval(ctx: OrgScopedContext, asked: { sessionId: string; callId: string }): Promise<AccessApprovalRow | null> {
  return withOrgScope(ctx, async caller => {
    const rows = await query<AccessApprovalRow>(`SELECT * FROM executor_runs
      WHERE org_id=$1 AND approval_session_id=$2 AND approval_call_id=$3
      ORDER BY started_at DESC, run_key DESC LIMIT 2`, [caller.orgId, asked.sessionId, asked.callId]);
    const row = rows.length === 1 ? rows[0] : undefined;
    return row && await rowAuthorized(ctx, row) ? row : null;
  });
}

/**
 * The two ledger reads a fixed operation makes about its own call, from one
 * statement: the unfinished operation this caller owns for the call, and the
 * saved approval for the call, each limited and ordered exactly as the
 * separate reads were (newest first, at most two).
 */
export async function readCallAccessRows(ctx: OrgScopedContext, asked: { sessionId: string; callId: string }): Promise<{
  owned: AccessApprovalRow[];
  authorized: AccessApprovalRow | null;
}> {
  return withOrgScope(ctx, async caller => {
    const ownerKey = executorRunScope(caller).ownerKey;
    const rows = await query<AccessApprovalRow & { approval_session_id: string | null }>(`SELECT * FROM executor_runs
      WHERE org_id=$1 AND approval_call_id=$4
        AND ((owner_key=$2 AND source_session_id=$3 AND fixed_operation IS NOT NULL) OR approval_session_id=$3)
      ORDER BY started_at DESC, run_key DESC`, [caller.orgId, ownerKey, asked.sessionId, asked.callId]);
    const owned = rows.filter(row => row.owner_key === ownerKey && row.source_session_id === asked.sessionId
      && row.fixed_operation !== null).slice(0, 2);
    const approvals = rows.filter(row => row.approval_session_id === asked.sessionId).slice(0, 2);
    const row = approvals.length === 1 ? approvals[0] : undefined;
    return { owned, authorized: row && await rowAuthorized(ctx, row) ? row : null };
  });
}

export async function accessRuleAllowed(row: AccessApprovalRow): Promise<boolean> {
  const ctx = accessApprovalContext(row);
  const parsed = fixedAccessOperationSchema.safeParse(row.fixed_operation);
  const metadata = row.approval_tool_context;
  if (!ctx || !metadata || typeof metadata !== "object") return false;
  const caller = requireOrgCaller(ctx);
  const context = metadata as ToolCallContext & { readOnlyReviewed?: boolean };
  if (typeof context.connector !== "string" || typeof context.tool !== "string" || context.scope !== "org" && context.scope !== "user") return false;
  if (row.fixed_operation === null) {
    if (!isAutomationPrincipal(ctx.session.auth.current) || typeof context.deployment !== "string") return false;
    const owner = await executorAccessCaller(ctx);
    const key = await executorV2CredentialKey(caller.orgId);
    if (key === null) return false;
    const selected = await v2FixedOperationPreflight(owner, key, context.connector, context.scope,
      context.profileName ?? context.accountLabel ?? "account", context.tool);
    if (!selected.invocationEnabled || !selected.tool || selected.deployment !== context.deployment
      || context.profileId !== null && (selected.profileId !== context.profileId || selected.profileRevision !== context.profileRevision)) return false;
    return await embeddedRuleDecision(caller.orgId, context, owner) === "allow";
  }
  if (!parsed.success || parsed.data.identity === null) return false;
  const { executorInventory } = await import("./executor.ts");
  const inventory = await executorInventory(ctx, { includeTools: false });
  if (inventory.status !== "ready") return false;
  const account = inventory.integrations.flatMap(integration => integration.connections.map(connection => ({
    path: `${integration.slug}.${connection.owner}.${connection.name}`, identity: connection.identity, enabled: connection.invocationEnabled
  }))).find(connection => connection.path === parsed.data.connection);
  if (!account || account.enabled === false || account.identity !== parsed.data.identity) return false;
  if (`${context.connector}.` !== parsed.data.connection.slice(0, context.connector.length + 1) || context.tool !== parsed.data.tool) return false;
  return await embeddedRuleDecision(caller.orgId, context, await executorAccessCaller(ctx)) === "allow";
}

export async function authorizeAccessApprovalResponder(ctx: OrgScopedContext, asked: { sessionId: string; callId: string; turnId?: string; requestId?: string }): Promise<boolean> {
  return withOrgScope(ctx, async caller => {
    const row = await readAccessApproval(ctx, asked);
    if (!row || row.approval_cancelled_at || asked.requestId !== undefined && row.approval_request_id !== asked.requestId) return false;
    if (asked.turnId !== undefined ? row.approval_turn_id !== asked.turnId
      : !asked.requestId || !row.approval_turn_id || row.source_session_id !== asked.sessionId) return false;
    if (row.state !== "awaiting_approval" || row.approval_decision === "decline" || row.approval_expires_at.getTime() <= Date.now()) return false;
    const original = accessApprovalContext(row) ?? ctx;
    const metadata = row.approval_tool_context as Parameters<typeof embeddedRuleDecision>[1] | null;
    if (metadata && await embeddedRuleDecision(caller.orgId, metadata, await executorAccessCaller(original)) === "block") return false;
    if (row.approval_principal && caller.principalType === "user"
      && ctx.session.auth.current?.attributes?.accessRecoveryRequestId !== row.approval_request_id) {
      const principal = persistedPrincipal(ctx);
      if (!principal) return false;
      const saved = await query(`UPDATE executor_runs SET approval_decided_by=$4
        WHERE org_id=$1 AND run_key=$2 AND approval_request_id=$3 AND state='awaiting_approval'
          AND approval_decision IS NULL AND approval_cancelled_at IS NULL AND approval_expires_at>clock_timestamp() RETURNING run_key`,
      [caller.orgId, row.run_key, row.approval_request_id, JSON.stringify(principal)]);
      if (saved.length === 0 && (!row.approval_decision || !isDeepStrictEqual(principal, storedPrincipal(row.approval_decided_by)))) return false;
    }
    return true;
  });
}

const requestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("input-expired"), runId: z.string().uuid(), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("input"), token: z.string().min(20).max(200), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.enum(["permission", "decision", "renewal"]), runKey: z.string().min(1).max(512), token: z.string().min(20).max(200), sessionId: z.string().min(1).max(256) }).strict()
]);
const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");

async function automationRecoveryEnabled(orgId: string, principal: SessionAuthContext): Promise<boolean> {
  if (!isAutomationPrincipal(principal)) return true;
  const rows = await query(`SELECT 1 FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 AND enabled=true`,
    [orgId, principal.attributes?.automationId]);
  return rows.length === 1;
}
const refused = (stage: "request_auth_configuration" | "request_auth_method" | "request_auth_header" | "request_auth_bearer" | "request_auth_org" | "request_schema" | "tenant"
  | "input_wait" | "input_response" | "approval_binding" | "approval_principal" | "approval_cancelled"
  | "approval_state" | "approval_decision" | "approval_member" | "renewal" | "automation_paused") => {
  console.info(JSON.stringify({ event: "access_recovery_refused", stage }));
  return Response.json({ ok: false, error: "access_recovery_refused" }, { status: 403 });
};
const INPUT_WAIT_BEARER_PREFIX = "puffle-input-wait:";

export async function authorizeConnectionResumeMember(orgId: string, member: string,
  dependencies = { selfhostInstanceOrganization, selfhostMember }): Promise<SessionAuthContext | null> {
  if (authProvider() === "selfhost") {
    const organization = await dependencies.selfhostInstanceOrganization();
    if (!organization || await orgIdForClerk(organization.id) !== orgId) return null;
    const current = await dependencies.selfhostMember(organization.id, member);
    if (!current || current.organizationId !== organization.id || current.userId !== member) return null;
    return { authenticator: "connection-resume", principalType: "user", principalId: `clerk:${member}`,
      attributes: { orgId, clerkUserId: member, clerkOrganizationId: organization.id,
        clerkOrganizationRole: selfhostClerkRole(current.role), clerkOrganizationPermissions: selfhostClerkPermissions(current.role) } };
  }
  if (!accountDirectoryConfigured()) return null;
  for (let offset = 0; ; offset += 100) {
    const page = await accountMembershipPage(member, offset);
    for (const membership of page.data) {
      if (await orgIdForClerk(membership.organization.id) !== orgId) continue;
      return { authenticator: "connection-resume", principalType: "user", principalId: `clerk:${member}`,
        attributes: { orgId, clerkUserId: member, clerkOrganizationId: membership.organization.id,
          clerkOrganizationRole: membership.role, clerkOrganizationPermissions: membership.permissions } };
    }
    if (page.data.length < 100) return null;
  }
}

/** Older waits have request ids but no turn binding. Read their finite durable
 * prefix and bind only that exact batch, never the session's current turn. */
async function expiredInputTurn(session: Session, requestIds: readonly string[]): Promise<string | null> {
  if (!requestIds.length || !requestIds.every(id => typeof id === "string" && id.length > 0)) throw new Error("Invalid expired input binding.");
  const expected = new Set(requestIds);
  const resolved = new Set<string>();
  let turnId: string | undefined;
  let ended = false;
  for await (const event of session.stream({ startIndex: 0, follow: false, signal: AbortSignal.timeout(8_000) })) {
      const line = event.meta.position.line;
      if (!Number.isSafeInteger(line) || line < 0 || line >= 20_000) throw new Error("Expired input history is outside the read bound.");
      if (event.type === "turn.paused" && [...expected].every(id =>
        event.data.awaiting.some(request => request.interactionId === id))) {
        if (turnId && turnId !== event.data.turnId) throw new Error("Ambiguous expired input binding.");
        turnId = event.data.turnId;
      }
      if (event.type === "interaction.settled" && expected.has(event.data.interactionId)) resolved.add(event.data.interactionId);
      if (turnId && event.type === "turn.settled"
        && event.data.turnId === turnId) ended = true;
  }
  if (!turnId) throw new Error("The expired input batch was not found.");
  return ended || resolved.size === expected.size ? null : turnId;
}

export async function handleAccessRecovery(request: Request, args: Pick<RouteHandlerArgs, "attachSession">,
  dependencies = { getTenant, withTenantDatabase }): Promise<Response> {
  const orgId = request.headers.get("x-puffle-org") ?? "";
  if (request.method !== "POST") return refused("request_auth_method");
  if (!request.headers.has("authorization")) return refused("request_auth_header");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(orgId)) return refused("request_auth_org");
  try {
    const authorization = request.headers.get("authorization");
    const capabilityToken = /^Bearer puffle-input-wait:([A-Za-z0-9_-]{43})$/u.exec(authorization ?? "")?.[1];
    // A cold worker may not have loaded its control-plane bootstrap token yet.
    if (!capabilityToken && !process.env.PUFFLE_GATEWAY_TOKEN?.trim()) await ensureDeploymentSecrets();
    const bearer = process.env.PUFFLE_GATEWAY_TOKEN?.trim();
    const gateway = !!bearer && authorization === `Bearer ${bearer}`;
    if (!capabilityToken && !bearer) return refused("request_auth_configuration");
    if (!gateway && !capabilityToken) return refused("request_auth_bearer");
    let body: unknown;
    if (capabilityToken) {
      const read = await readWebhookBody(request, 2048);
      if (!read.ok) return refused("request_schema");
      try { body = JSON.parse(read.rawBody.toString("utf8")); } catch { return refused("request_schema"); }
    } else body = await request.json().catch(() => null);
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) return refused("request_schema");
    if (authProvider() === "selfhost") {
      if (parsed.data.kind !== "input-expired" || !gateway || !gatewayAuthEnabled()) return refused("request_auth_configuration");
      const organization = await selfhostInstanceOrganization();
      if (!organization || await orgIdForClerk(organization.id) !== orgId) return refused("request_auth_configuration");
    }
    const url = new URL(request.url);
    // The org header only locates the tenant. This server-only capability must
    // resolve the exact saved answer below before any session can be addressed.
    // It authorizes no other recovery kind and supplies no caller-chosen answer.
    const inputCapability = parsed.data.kind === "input" && capabilityToken === parsed.data.token
      && url.pathname === "/eve/v1/access-recovery" && !url.search && !url.hash;
    if (!inputCapability && !gateway) return refused("request_auth_bearer");
    assertPreviewTenant(orgId);
    const tenant = await dependencies.getTenant(orgId);
    if (!tenant || tenant.status !== "active") return refused("tenant");
    return await dependencies.withTenantDatabase(tenant.postgresUrl, async () => {
      const body = parsed.data;
      if (body.kind === "input-expired") {
        const wait = (await listExpiredAutomationInputWaitTurns(orgId, body))[0];
        if (!wait) return refused("input_wait");
        const session = args.attachSession(wait.sessionId);
        const turnId = wait.target.turnId ?? await expiredInputTurn(session, wait.target.requestIds ?? []);
        if (turnId) await session.cancel({ turnId });
        return Response.json({ ok: true }, { status: 202 });
      }
      if (body.kind === "input") {
        // A person's answer to cards the agent's run waits on. Eve takes it as the
        // agent, so the turn it continues belongs to the run and can settle it.
        const dispatch = await readAutomationInputWaitDispatch({ orgId, sessionId: body.sessionId, token: body.token });
        if (!dispatch || dispatch.run.orgId !== orgId || dispatch.run.sessionId !== body.sessionId
          || dispatch.run.accessWaitExecutionId !== dispatch.waitId
          || !dispatch.run.inputWait?.expiresAt || dispatch.run.inputWait.expiresAt <= new Date()) return refused("input_wait");
        const principal = automationDefinitionPrincipal(dispatch.run);
        await authorizeAutomationOwner(orgId, principal);
        // Validate again at the boundary: a stored answer that drifted from Eve's strict
        // response schema is refused instead of sent, and its run ends at the deadline.
        let responses: ReturnType<typeof parseNativeInputWaitAnswers>;
        try { responses = parseNativeInputWaitAnswers(dispatch.responses); }
        catch { console.warn(JSON.stringify({ event: "input_wait_response_invalid" })); return refused("input_response"); }
        let accountTargetId: string | undefined;
        if (dispatch.run.occurrence.source === "browser-recovery") {
          if (!await automationRecoveryEnabled(orgId, principal)) return refused("automation_paused");
          const { prepareAutomationBrowserTask } = await import("./automation-browser-task.ts");
          accountTargetId = await prepareAutomationBrowserTask(dispatch.run);
        }
        if (!await automationRecoveryEnabled(orgId, principal)) return refused("automation_paused");
        await args.attachSession(body.sessionId).respond(responses, {
          auth: { ...principal, attributes: { ...principal.attributes, accessRecoveryInputWait: dispatch.waitId,
            ...(accountTargetId ? { automationBrowserAccountTarget: accountTargetId } : {}) } },
          idempotencyKey: `input:${dispatch.run.runId}:${tokenDigest(dispatch.waitId)}:${dispatch.attempt}`
        });
        await markAutomationInputWaitAccepted({ orgId, runId: dispatch.run.runId, token: body.token });
        return Response.json({ ok: true }, { status: 202 });
      }
      const session = args.attachSession(body.sessionId);
      const rows = await query<AccessApprovalRow>(`SELECT * FROM executor_runs WHERE org_id=$1 AND run_key=$2
        AND source_session_id=$3 AND approval_resume_token_digest=$4`, [orgId, body.runKey, body.sessionId, tokenDigest(body.token)]);
      const row = rows[0];
      const ctx = row ? accessApprovalContext(row) : null;
      if (!row) return refused("approval_binding");
      if (!ctx) return refused("approval_principal");
      if (row.approval_cancelled_at) return refused("approval_cancelled");
      const principal = storedPrincipal(row.approval_principal)!;
      const declining = body.kind === "decision" && row.approval_decision === "decline";
      if (declining) {
        if (!await accessDecisionAllowed(row, "decline")) return refused("approval_decision");
      } else if (isAutomationPrincipal(principal)) await authorizeAutomationOwner(orgId, principal);
      else {
        const caller = requireOrgCaller(ctx);
        const member = await verifiedAutomationMember(caller, principal);
        if (!member) return refused("approval_member");
        await authorizeAutomationMemberOrganization(orgId, member);
      }
      // The sender claims the retry window with its token. Redelivery of that
      // token keeps the same native idempotency keys, including after a crash.
      const attempts = await query<{ approval_resume_attempt: number }>(`SELECT approval_resume_attempt FROM executor_runs
        WHERE org_id=$1 AND run_key=$2 AND approval_resume_token_digest=$3 AND approval_cancelled_at IS NULL
          AND ((state='awaiting_approval' AND approval_resume_settled_at IS NULL
              AND (approval_expires_at>clock_timestamp() OR approval_decision='decline'))
            OR (state='declined' AND approval_decision='decline' AND renewal_call_id IS NULL AND approval_resume_settled_at IS NULL)
            OR (state='declined' AND renewal_call_id IS NOT NULL AND renewal_execution_call_id IS NULL))`,
      [orgId, row.run_key, tokenDigest(body.token)]);
      if (!attempts[0]) return Response.json({ ok: true }, { status: 202 });
      const attempt = attempts[0].approval_resume_attempt;
      if (body.kind === "permission" || body.kind === "decision") {
        if (!(declining ? ["awaiting_approval", "declined"].includes(row.state) && row.renewal_call_id === null : row.state === "awaiting_approval")
          || !row.approval_request_id || !declining && row.approval_expires_at.getTime() <= Date.now()
          || (body.kind === "permission" ? row.approval_decision === "decline" || !await accessRuleAllowed(row) : row.approval_decision === null)) return refused("approval_state");
        if (body.kind === "decision") {
          if (!await accessDecisionAllowed(row, declining ? "decline" : undefined)) return refused("approval_decision");
        }
        const optionId = body.kind === "decision" && row.approval_decision === "decline" ? "deny" : "approve";
        if (!await automationRecoveryEnabled(orgId, principal)) return refused("automation_paused");
        await session.respond([{ optionId, interactionId: row.approval_request_id }], {
          auth: { ...principal, attributes: { ...principal.attributes, accessRecoveryRequestId: row.approval_request_id } },
          idempotencyKey: `approval:${row.approval_request_id}:${attempt}`
        });
      } else {
        const operation = fixedAccessOperationSchema.safeParse(row.fixed_operation);
        if (!operation.success || !row.renewal_call_id || row.state !== "declined") return refused("renewal");
        if (!await automationRecoveryEnabled(orgId, principal)) return refused("automation_paused");
        if (row.approval_request_id) {
          await session.respond([{ optionId: "deny", interactionId: row.approval_request_id }], {
            auth: { ...principal, attributes: { ...principal.attributes,
              accessRecoveryRequestId: row.approval_request_id, accessRecoveryClosingRenewalCallId: row.renewal_call_id } },
            context: [ACCESS_RENEWAL_CLOSURE_NOTICE],
            idempotencyKey: `renewal-close:${row.renewal_call_id}:${attempt}`
          });
        }
        const { identity: _identity, ...input } = operation.data;
        if (!await automationRecoveryEnabled(orgId, principal)) return refused("automation_paused");
        await session.send(`The user requested a new access card for the unfinished operation below. Recheck it and call run with this exact input to present a fresh approval card if access is still missing. Do not repeat completed actions or any uncertain write. The old card remains closed.\n${JSON.stringify(input)}`, {
          auth: { ...principal, attributes: { ...principal.attributes,
            accessRecoveryRunKey: row.run_key, accessRecoveryRenewalCallId: row.renewal_call_id } },
          turnPolicy: "queue", idempotencyKey: `renewal:${row.renewal_call_id}:${attempt}`
        });
      }
      await query(`UPDATE executor_runs SET approval_resume_accepted_at=clock_timestamp()
        WHERE org_id=$1 AND run_key=$2 AND approval_resume_token_digest=$3`, [orgId, body.runKey, tokenDigest(body.token)]);
      return Response.json({ ok: true }, { status: 202 });
    });
  } catch (error) {
    if (SessionNotActiveError.is(error)) return Response.json({ ok: false }, { status: 409 });
    return Response.json({ ok: false, error: "access_recovery_unavailable" }, { status: 503 });
  }
}

export async function dispatchAccessRecovery(orgId: string, body: z.infer<typeof requestSchema>): Promise<boolean> {
  if (authProvider() === "selfhost" && (body.kind !== "input-expired" || !gatewayAuthEnabled())) return false;
  const connection = eveInternalConnection();
  const host = body.kind === "input" ? eveInternalHost() : connection?.host;
  const bearer = body.kind === "input" ? `${INPUT_WAIT_BEARER_PREFIX}${body.token}` : connection?.bearer;
  if (!host || !bearer) return false;
  const response = await fetch(new URL("/eve/v1/access-recovery", host), {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${bearer}`, "x-puffle-org": orgId, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return response.status === 202;
}

export async function recoverWaitingAccessRequests(orgId: string): Promise<void> {
  if (authProvider() === "selfhost") return;
  const rows = await query<AccessApprovalRow>(`WITH due AS (SELECT run_key FROM executor_runs WHERE org_id=$1
    AND approval_principal IS NOT NULL
    AND approval_next_dispatch_at<=clock_timestamp()
    AND ((approval_request_id IS NOT NULL AND approval_cancelled_at IS NULL
        AND ((state='awaiting_approval' AND (approval_expires_at>clock_timestamp() OR approval_decision='decline') AND approval_resume_settled_at IS NULL)
          OR (fixed_operation IS NOT NULL AND state='declined' AND renewal_call_id IS NOT NULL AND renewal_execution_call_id IS NULL)))
      OR (state IN ('awaiting_approval','declined') AND approval_cleanup_at IS NULL
        AND approval_principal->>'principalType'='service' AND approval_principal->>'authenticator'='automation'
        AND (approval_cancelled_at IS NOT NULL OR (approval_decision='decline' AND renewal_call_id IS NULL)
          OR (approval_decision IS NULL AND renewal_call_id IS NULL AND approval_resume_settled_at IS NOT NULL AND approval_expires_at<=clock_timestamp())))
      OR (approval_request_id IS NOT NULL AND state='declined' AND approval_cancelled_at IS NULL AND approval_decision='decline'
        AND renewal_call_id IS NULL AND approval_resume_settled_at IS NULL))
    ORDER BY approval_checked_at,started_at,run_key LIMIT 20 FOR UPDATE SKIP LOCKED)
    UPDATE executor_runs r SET approval_checked_at=clock_timestamp() FROM due
      WHERE r.org_id=$1 AND r.run_key=due.run_key RETURNING r.*`, [orgId]);
  for (const row of rows) {
    try {
      const expired = row.approval_decision === null && row.renewal_call_id === null
        && row.approval_resume_settled_at != null && row.approval_expires_at.getTime() <= Date.now();
      if (row.approval_cancelled_at || row.approval_decision === "decline" && row.renewal_call_id === null
        && (row.state === "declined" || row.approval_resume_settled_at != null) || expired) {
        const original = accessApprovalContext(row);
        if (original && isAutomationPrincipal(original.session.auth.current)) {
          const claimed = await query(`UPDATE executor_runs SET approval_next_dispatch_at=clock_timestamp()+interval '1 minute'
            WHERE org_id=$1 AND run_key=$2 AND approval_cleanup_at IS NULL AND approval_next_dispatch_at<=clock_timestamp()
              AND state IN ('awaiting_approval','declined') AND (approval_cancelled_at IS NOT NULL
                OR (approval_decision='decline' AND renewal_call_id IS NULL)
                OR (approval_decision IS NULL AND renewal_call_id IS NULL AND approval_resume_settled_at IS NOT NULL AND approval_expires_at<=clock_timestamp())) RETURNING run_key`, [orgId, row.run_key]);
          if (claimed.length > 0) {
            const { closeExecutorAccessWait } = await import("./executor.ts");
            if (await closeExecutorAccessWait(original, row)) await query(`UPDATE executor_runs SET approval_cleanup_at=clock_timestamp()
              WHERE org_id=$1 AND run_key=$2 AND state='declined' AND (approval_cancelled_at IS NOT NULL
                OR (approval_decision='decline' AND renewal_call_id IS NULL)
                OR (approval_decision IS NULL AND renewal_call_id IS NULL AND approval_resume_settled_at IS NOT NULL AND approval_expires_at<=clock_timestamp()))`, [orgId, row.run_key]);
          }
          if (row.approval_cancelled_at || row.approval_resume_settled_at != null) continue;
        }
      }
      const renewing = row.renewal_call_id !== null && row.state === "declined";
      if ((!renewing && !row.approval_decision && !await accessRuleAllowed(row)) || !row.source_session_id) continue;
      if (!eveInternalConnection()) continue;
      const token = randomBytes(32).toString("base64url");
      const minted = await query(`UPDATE executor_runs SET approval_resume_token_digest=$3,
        approval_resume_attempt=approval_resume_attempt+1, approval_next_dispatch_at=clock_timestamp()+interval '1 minute'
        WHERE org_id=$1 AND run_key=$2 AND approval_cancelled_at IS NULL AND approval_next_dispatch_at<=clock_timestamp()
          AND ((state='awaiting_approval' AND (approval_expires_at>clock_timestamp() OR approval_decision='decline') AND approval_resume_settled_at IS NULL)
            OR (state='declined' AND approval_decision='decline' AND renewal_call_id IS NULL AND approval_resume_settled_at IS NULL)
            OR (state='declined' AND renewal_call_id IS NOT NULL AND renewal_execution_call_id IS NULL))
        RETURNING run_key`, [orgId, row.run_key, tokenDigest(token)]);
      if (minted.length === 0) continue;
      await dispatchAccessRecovery(orgId, { kind: renewing ? "renewal" : row.approval_decision ? "decision" : "permission", runKey: row.run_key, sessionId: row.source_session_id, token });
    } catch {
      console.info(JSON.stringify({ event: "access_recovery_deferred" }));
    }
  }
}

export async function renewAccessApproval(ctx: OrgScopedContext, asked: { sessionId: string; callId: string; approve?: boolean }): Promise<{ status: "renewed" | "failed" | "forbidden"; message?: string; reason?: "account_unavailable" }> {
  return withOrgScope(ctx, async caller => {
    const row = await readAccessApproval(ctx, asked);
    const consent = asked.approve === true ? persistedPrincipal(ctx) : null;
    if (asked.approve === true && (caller.principalType !== "user" || !consent)) return { status: "forbidden" };
    const operation = fixedAccessOperationSchema.safeParse(row?.fixed_operation);
    if (!row || row.approval_cancelled_at || !operation.success || operation.data.identity === null || !row.approval_request_id) return { status: "forbidden" };
    if (row.renewal_call_id && row.state === "declined"
      && isDeepStrictEqual(consent, storedPrincipal(row.renewal_approved_by))) return { status: "renewed" };
    if (row.state === "awaiting_approval" && row.approval_expires_at.getTime() > Date.now()) return { status: "failed", message: "The current access card is still active." };
    if (!["awaiting_approval", "declined"].includes(row.state)) return { status: "failed", message: "This action cannot be renewed safely." };
    const { executorInventory } = await import("./executor.ts");
    const original = accessApprovalContext(row)!;
    const inventory = await executorInventory(original, { includeTools: false });
    if (inventory.status !== "ready" || !inventory.integrations.some(integration => integration.connections.some(connection =>
      `${integration.slug}.${connection.owner}.${connection.name}` === operation.data.connection && connection.identity === operation.data.identity))) {
      return { status: "failed", reason: "account_unavailable", message: "Reconnect the original account to continue this check." };
    }
    const token = randomBytes(32).toString("base64url");
    const canDispatch = eveInternalConnection() !== null;
    const claimed = await query<{ renewal_call_id: string }>(`UPDATE executor_runs SET state='declined',
      renewal_call_id=COALESCE(renewal_call_id,$4), renewal_approved_by=$7, approval_resume_token_digest=$5, approval_resume_accepted_at=NULL,
      approval_resume_settled_at=NULL, approval_resume_attempt=approval_resume_attempt+CASE WHEN $6 THEN 1 ELSE 0 END,
      approval_next_dispatch_at=clock_timestamp()+CASE WHEN $6 THEN interval '1 minute' ELSE interval '0 seconds' END
      WHERE org_id=$1 AND run_key=$2 AND owner_key=$3 AND state IN ('awaiting_approval','declined')
        AND approval_cancelled_at IS NULL AND (state<>'awaiting_approval' OR approval_expires_at <= clock_timestamp()) AND renewal_call_id IS NULL RETURNING renewal_call_id`,
    [caller.orgId, row.run_key, row.owner_key, randomUUID(), tokenDigest(token), canDispatch, consent ? JSON.stringify(consent) : null]);
    if (!claimed[0]) return { status: "failed", message: "A new card has already been requested." };
    if (row.execution_id) {
      const { declineEmbeddedApproval } = await import("./executor-v2-approvals.ts");
      await declineEmbeddedApproval(requireOrgCaller(original), row.owner_key, row.execution_id);
    }
    const accepted = await dispatchAccessRecovery(caller.orgId, { kind: "renewal", runKey: row.run_key, sessionId: asked.sessionId, token });
    return accepted ? { status: "renewed" } : { status: "failed", message: "The fresh card could not be delivered yet." };
  });
}

export async function answerAccessApproval(ctx: OrgScopedContext, asked: { sessionId: string; callId: string; requestId: string; decision: "approve" | "decline" }): Promise<{ status: "answered" | "failed" | "forbidden"; message?: string }> {
  return withOrgScope(ctx, async caller => {
    if (caller.principalType !== "user") return { status: "forbidden" };
    const row = await readAccessApproval(ctx, asked);
    if (!row || row.approval_cancelled_at || row.approval_request_id !== asked.requestId
      || (row.state !== "awaiting_approval" && !(asked.decision === "decline" && row.state === "declined" && !row.renewal_call_id))
      || asked.decision === "approve" && row.approval_expires_at.getTime() <= Date.now()) return { status: "forbidden" };
    if (asked.decision === "approve" && !await authorizeAccessApprovalResponder(ctx, { ...asked, turnId: row.approval_turn_id ?? "" })) return { status: "forbidden" };
    if (row.approval_decision) return row.approval_decision === asked.decision ? { status: "answered" }
      : { status: "failed", message: "This card already has a different answer." };
    const principal = persistedPrincipal(ctx);
    if (!principal) return { status: "forbidden" };
    const token = randomBytes(32).toString("base64url");
    const canDispatch = eveInternalConnection() !== null;
    const saved = await query(`UPDATE executor_runs SET approval_decision=$4, approval_decided_by=$5, approval_resume_token_digest=$6,
      approval_resume_attempt=approval_resume_attempt+CASE WHEN $7 THEN 1 ELSE 0 END,
      approval_next_dispatch_at=clock_timestamp()+CASE WHEN $7 THEN interval '1 minute' ELSE interval '0 seconds' END
      WHERE org_id=$1 AND run_key=$2 AND approval_request_id=$3 AND renewal_call_id IS NULL
        AND (state='awaiting_approval' OR ($4='decline' AND state='declined'))
        AND approval_cancelled_at IS NULL AND ($4='decline' OR approval_expires_at>clock_timestamp()) AND approval_decision IS NULL RETURNING run_key`,
    [caller.orgId, row.run_key, asked.requestId, asked.decision, JSON.stringify(principal), tokenDigest(token), canDispatch]);
    if (saved.length === 0) return { status: "failed", message: "This card already has an answer." };
    await dispatchAccessRecovery(caller.orgId, { kind: "decision", runKey: row.run_key, sessionId: asked.sessionId, token }).catch(() => false);
    return { status: "answered" };
  });
}
