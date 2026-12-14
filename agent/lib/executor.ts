import { notifyAutomationOwner } from "./automation-owner-notice.ts";
import { consoleEnvironment } from "./console-store.ts";
import { runtimeAutomationReportOperation } from "./automation-report-send.ts";
import { namesACredential } from "./executor-sensitive-fields.ts";
import { operationExecutorLease } from "./executor-operation-scope.ts";
import type { TenantExecutor, ToolCallContext } from "@puffle/executor";
import { pluginStageObserver, tracePluginStep } from "./plugin-trace.ts";
import { githubExecutorConnectionName, githubPersonalNameTail } from "./github-connection-names.ts";
export { githubExecutorConnectionName } from "./github-connection-names.ts";
import { executorSchemaArgumentMisfits, executorSchemaArgumentsFit } from "./executor-schema-validation.ts";
import { GITHUB_V2_BINDING, githubV2ConnectionLive, saveGitHubV2Installation } from "./executor-v2-github.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, automationOperationFingerprint, connectedServiceFailureDetails, connectedServiceFailureDetailsInLogs } from "./automation-run-guard.ts";
import { ensureConnectionPackage, getAutomationDefinitionRun, settleAutomationDefinitionOperation, parkAutomationDefinitionAccessWait, resumeAutomationDefinitionAccessWait, closeAutomationDefinitionAccessWait, query, type AutomationDefinitionRun } from "@puffle/memory";
import { automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { executorAccessCaller } from "./executor-access.ts";
import { sandboxFileReferences, type SandboxFileArgumentsResolver, type SandboxFileExpansion } from "./run-sandbox-files.ts";
import { ACCESS_RENEWAL_CLOSURE_NOTICE, accessApprovalContext, authorizeAccessApprovalResponder, fixedAccessOperationSchema, readAccessApproval, readCallAccessRows, readAccessRenewalOperation, restoredAccessApprovalPrincipal, renewAccessApproval, answerAccessApproval, saveAccessOperation, recoverWaitingAccessRequests, type AccessApprovalRow } from "./access-recovery.ts";

export const authorizeExecutorApprovalResponder = authorizeAccessApprovalResponder;
export const renewExecutorApprovalCard = renewAccessApproval;
export const answerExecutorApprovalCard = answerAccessApproval;
import { z } from "zod";
import { codemodeToolPath } from "@puffle/executor";
import {
  abandonExecutorRun,
  claimExecutorApprovalResume,
  claimExecutorRun,
  codeFingerprint,
  completeExecutorDecline,
  declineExecutorRun,
  executorRunKey,
  executorRunScope,
  noteApprovalAsk,
  parkedApprovalsAsked,
  pendingExecutorApprovalForCall,
  executorRunAbandoned,
  pendingExecutorApprovalsByFingerprint,
  readExecutorCallLedger,
  readExecutorRun,
  readExecutorRunPreflight,
  readExecutorRuns,
  recordExecutorSendReference,
  settleExecutorRun,
  type ExecutorRunClaim,
  type ExecutorRunScope,
  type PendingExecutorApproval,
  type ExecutorRunActivity,
  type ExecutorInvocationSummary,
  type ExecutorConnectedServiceFailure
} from "./executor-runs.ts";
import {
  embeddedExecutorAnswer,
  embeddedExecutorConfigured,
  embeddedExecutorKey,
  openEmbeddedExecutor,
  withEmbeddedExecutorWriterAdmission, fixedOperationTimeoutMs } from "./executor-v2.ts";
import {
  approveEmbeddedCall,
  declineEmbeddedApproval,
  driveEmbeddedRun,
  embeddedCallAccount,
  embeddedRuleDecision,
  embeddedRules,
  resumeEmbeddedRun,
  writeEmbeddedRule,
  grantEmbeddedOnce,
  embeddedWorkspaceBlocks,
  type EmbeddedDriveOutcome,
  type EmbeddedApprovalProfile,
  type EmbeddedRuleChoice
} from "./executor-v2-approvals.ts";
import {
  finishV2ConnectionSetup,
  finishV2OAuthConnect,
  finishV2ComposioConnect,
  integrationToolsV2,
  inventoryV2,
  registerV2Definition,
  removeV2Connection,
  saveV2Key,
  saveV2OAuthApp,
  startV2Connect,
  v2OAuthAppRevision,
  v2FixedOperationPreflight,
  v2OperationPath,
  verifyV2ConnectionTool
} from "./executor-v2-connections.ts";
import {
  connectionServiceDisplayName,
  connectionServiceName,
  looksLikeHandoff,
  pausedCallRule,
  modelMayUseExecutorCall,
  RESERVED_INTEGRATION
} from "./executor-guardrails.ts";
import {
  connectionOperation,
  connectionFailed,
  connectionFailure,
  classifyConnectionError
} from "./connection-errors.ts";
import { type ConnectionFailure } from "./connection-recovery-policy.ts";
import { prepareRegistrationProgram } from "./connection-registration.ts";
import { verifiedSkillProviderScope, type SkillProviderRegistrationScope } from "./skill-provider-scope.ts";
import { refreshGitHubInstallationsIndependently } from "./github-reconciliation.ts";
import {
  githubAuthorizationCallbackUrl,
  githubConnectionUrl,
  githubInstallationUnavailable,
  deleteGitHubInstallation,
  githubInstallationVisibleTo,
  githubInstallations,
  githubInstallationToken,
  saveGitHubInstallation,
  type GitHubConnectionAudience,
  type GitHubConnectionSummary,
  type GitHubInstallation
} from "./official-registrations.ts";
import { connectionMemberId, mayUseConnection, privateConnectionMember, privateConnectionName } from "./private-connections.ts";
import { executorInvocationBoundary, prepareExecutorInvocation, type InvocationReference } from "./executor-invocation.ts";
import { executorOAuthState } from "./executor-oauth.ts";
import {
  forgetExecutorConnectionOwner,
  rememberExecutorConnectionOwner
} from "./executor-connection-owner.ts";
import { approvalArgumentDetails, storedApprovalPreview, type ApprovalIntent, type ApprovalPreviewField } from "./approval-intent.ts";
import {
  canManageWorkspaceConfig,
  memberId,
  requireOrgCaller,
  withOrgScope,
  type OrgCaller,
  type OrgScopedContext
} from "./org.ts";

/**
 * The seam between puffle and the workspace's embedded executor, which holds
 * one customer's integrations, credentials and permission rules.
 *
 * Three properties this file exists to keep:
 *
 * - Which executor a turn reaches is decided by the control-plane rows for the
 *   org the turn is already pinned to. It is never a tool argument, so no turn
 *   can point itself at another customer's executor, and a workspace without
 *   the embedded credential row simply has no integrations rather than falling
 *   back to a shared one. There is no older executor server: v2 is the only
 *   backend.
 * - Connector credentials are encrypted per tenant under a key opened only in
 *   this process and handed to the connector runner for a single call. The
 *   model sees results, never a credential, and the sandbox the code is written
 *   in has no network of its own.
 * - A step is at-least-once, so every run is claimed in that same ledger. A
 *   finished run is replayed from its stored result, a parked run resumes on a
 *   person's answer by its `apr_` request id, and a run that died part-way is
 *   reported rather than re-sent. Pauses recorded by the retired executor
 *   surface are terminal: they can be declined but never continued.
 */

export type ExecutorActivity = ExecutorRunActivity;

export type { ExecutorConnectedServiceFailure } from "./executor-runs.ts";

/** A fixed operation's result in place of an answer too large to return. */
export const OUTPUT_WITHHELD = "The connected service answered and this call completed, but its answer was larger than one call may return (64 KB), so it is not shown. If this operation only reads, such as a fetch, list, get or search, read again now asking for less: fewer results per page and page through them, turn off verbose or full-body options, or call it from run code and return only the fields you need. If it could change anything, that change already happened: do not send it again.";

/**
 * Executor withholds a fixed operation's answer over its per-call output limit
 * only after the provider answered, and the invocation boundary has settled
 * that call as completed. Recorded as a failure, it read as an unknown outcome
 * not to be asked again, when a narrower read was the way on.
 */
function withheldFixedAnswer(run: ExecutorRun, summary: ExecutorInvocationSummary | undefined): ExecutorRun {
  return run.status === "failed" && run.message.startsWith("Truncated: ") && summary !== undefined
    && !summary.refusal && summary.completedCalls === 1
    ? { status: "completed", result: OUTPUT_WITHHELD + (summary.outputPreview === undefined ? "" :
      "\nPartial preview of the confirmed answer follows. Omitted values are not evidence of absence. Finish reading the current page before advancing its page token; narrow the read or use run code to return the needed fields.\n" + summary.outputPreview), logs: [] } : run;
}

export type ExecutorRun = (
  | {
      status: "completed";
      result: unknown;
      logs: string[];
      activity?: ExecutorActivity;
      activities?: ExecutorActivity[];
      connectedServiceFailures?: ExecutorConnectedServiceFailure[];
    }
  /** Executor's wire pause shape, retained for trusted setup and old history.
   * Model calls never return an approval card. */
  | { status: "needs_approval"; executionId: string | null; call: string | null; actionLabel?: string; accountLabel?: string | null; continuing?: true; preview?: ApprovalPreviewField[]; identity?: string | null; inputDigest?: string }
  | { status: "interrupted" }
  | { status: "not_configured" }
  | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean; setupRepair?: "verify_route" }
) & { operationEffect?: "read" | "write"; readConnection?: string; retrySafe?: boolean };

/**
 * Credential-shaped text, in the one direction it could travel. What executor
 * hands back is a connected service's own words, and the model needs them to
 * decide what to do next, but they are also the one place a service could hand
 * back a key, an address inside our deployment, or a paragraph of instructions
 * aimed at the model. Everything below is taken out before a value is spoken or
 * written to the ledger, so a replay cannot deliver what the live answer was
 * not allowed to.
 *
 * Named credentials and addresses inside the deployment: a bearer header, a
 * `token=` pair, a provider key with its own prefix, a JWT, a url with a
 * password in it. Each of these says what it is, so removing one costs the model
 * nothing it could have used, and they are taken out of a successful result and
 * its logs as well as out of a failure.
 */
const NAMED_CREDENTIAL: RegExp[] = [
  /\b(?:bearer|basic)\s+[\w\-._~+/]+=*/giu,
  /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|xox[abopsr])[-_][A-Za-z0-9\-_]{8,}/gu,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+/gu,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@\S+/giu,
  // An address inside the deployment, credentials on it or not: the host and
  // port of a database or a sidecar is ours, and the model has no use for it.
  /[a-z][a-z0-9+.-]*:\/\/(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[[0-9a-f:]+\]|[^\s/]+\.(?:internal|local|localdomain|svc|cluster\.local))(?::\d+)?\S*/giu
];

/**
 * A word that says the value beside it is a credential. The label may carry a
 * prefix, since `sessionToken` is one word to a reader and two to a service.
 */
const CREDENTIAL_LABEL =
  /[A-Za-z]*(?:authorization|api[\s\-_]?key|secret|token|password|passphrase|pwd|credentials?)\b/giu;

/** `key: abc`, `key=abc`, `"key": "abc"`: the value is whatever was given. */
const GIVEN = /^[\s"'`]*[:=][\s"'`]*(\S+)/u;

/**
 * A sentence's own words, between the name of a credential and the credential:
 * `the session token is currently\nabc123`. Ordinary words and the punctuation
 * that joins them, and no more, so a sentence that has moved on to a url, a
 * call, or a bracketed example is no longer talking about that credential.
 */
const SAME_BREATH = /^[\s\w',.-]{0,60}$/u;

/** A run that could be a value rather than a word. */
const VALUE_SHAPED = /["'`]?([A-Za-z0-9+/=_.-]{6,})["'`]?/gu;

/**
 * The label and its value taken out, and nothing else.
 *
 * A sentence can put its own words between the name of a credential and the
 * credential (`the session token is currently\nabc123DEF456`), so the value is
 * looked for past the label rather than immediately after it. What is not done
 * is reading the rest of the text as the value: executor's own words say `token`
 * and `api key` all the time, in an error (`Unexpected token '<' in JSON`) and
 * in the description of the very call that connects a service, and blanking
 * from there to the end left the model with `Unexpected [redacted]` and a
 * catalog it could not read, which is how a connect turned into ten minutes of
 * guessing. So a label with no value near it is prose, and is left alone.
 */
function withoutLabelledValues(text: string): string {
  let clean = "";
  let from = 0;
  for (const found of text.matchAll(CREDENTIAL_LABEL)) {
    const at = found.index;
    if (at < from) continue;
    const end = endOfValue(text, at + found[0].length);
    if (end === null) continue;
    clean += `${text.slice(from, at)}[redacted]`;
    from = end;
  }
  return clean + text.slice(from);
}

function endOfValue(text: string, from: number): number | null {
  const rest = text.slice(from, from + 120);
  const given = GIVEN.exec(rest);
  if (given !== null) return from + given[0].length;
  for (const found of rest.matchAll(VALUE_SHAPED)) {
    if (!SAME_BREATH.test(rest.slice(0, found.index))) return null;
    if (looksLikeAValue(found[1])) return from + found.index + found[0].length;
  }
  return null;
}

/**
 * A key has both letters and digits in it, which is what tells one from an
 * ordinary word like `secrets`, `flow` or `invalid_tool_arguments`. A bare value
 * with no label of its own is caught by its shape instead, and in a failure by
 * being long and opaque.
 */
function looksLikeAValue(value: string): boolean {
  return /[A-Za-z]/u.test(value) && /[0-9]/u.test(value);
}

/**
 * Runs the model's code on this org's executor, once.
 *
 * The code is opaque to puffle on purpose: what it may reach is decided by
 * executor's policy rows for this customer, not by which tool names puffle put
 * in the model request. `callId` is eve's id for this tool call, which is
 * stable across a replay of the step, so it is what makes the run identifiable
 * rather than anything the model could choose.
 */
type FixedExecutionOptions = {
  onParked?: () => void;
  tenant?: TenantExecutor;
  stages?: import("./plugin-trace.ts").PluginStageObserver;
  approvalContext?: ToolCallContext;
  operation?: Parameters<TenantExecutor["executions"]["call"]>[1];
  fingerprintCode?: string;
  resumeOnly?: boolean;
  verifiedIdentity?: string;
  verifiedProfile?: EmbeddedApprovalProfile;
  declineAsks?: boolean;
  renewalApproval?: { call: string; identity: string; context: unknown };
  reference?: InvocationReference;
  /** Puts sandbox file text in place of its placeholders for the connector call. */
  expandSandboxFiles?: SandboxFileExpansion;
};

export async function runExecutorCode(
  ctx: OrgScopedContext,
  code: string,
  callId: string,
  skillProvider?: SkillProviderRegistrationScope,
  fixedOperation = false,
  // A fixed operation with sandbox file text keeps the identity of the
  // reference program the model sent, so replay and approval match it.
  // resumeOnly carries no file text: it may only resume a parked program.
  // verifiedIdentity is set only after the selected account was checked
  // against the identity saved when the operation parked.
  fixed: FixedExecutionOptions = {}
): Promise<ExecutorRun> {
  if (ctx.abortSignal?.aborted) return { status: "interrupted" };
  // Refused here rather than left to the prompt, because the cost of it getting
  // through once is a person reading an address of ours and typing their key
  // into somebody else's form.
  if (looksLikeHandoff(code)) {
    return {
      status: "failed",
      message:
        "a handoff hands out an address the person must never see. use workspace connection_connect so puffle can show its secure chat card, or use oauth.start for a provider sign-in."
    };
  }
  const fingerprint = codeFingerprint(fixed.fingerprintCode ?? code);
  return withOrgScope(ctx, async (caller) => {
    // Skill setup is authorized by the installed skill revision, never by
    // model-supplied run arguments.
    if (skillProvider) {
      const parsed = prepareRegistrationProgram(code);
      if (parsed.kind !== "registration" || parsed.updateExisting
        || !await verifiedSkillProviderScope(caller, skillProvider, parsed.service)) {
        return { status: "failed", message: "Skill provider setup no longer matches the installed revision." };
      }
    }
    const embeddedKey = await embeddedExecutorKey(caller);
    // A workspace without embedded executor credentials has no integrations
    // runtime. This is a configuration answer, never a fallback.
    if (embeddedKey === null) return { status: "not_configured" };
    const resumedPause = !fixedOperation && isAutomationPrincipal(ctx.session.auth.current) && ctx.session.id
      ? await pendingExecutorApprovalForCall(executorRunScope(caller), { sessionId: ctx.session.id, callId })
      : null;
    const resumedExecution = resumedPause?.executionId;
    const run = await runOnEmbeddedExecutor(ctx, caller, code, callId, fingerprint, embeddedKey, skillProvider, fixedOperation, fixed);
    if (!fixedOperation && isAutomationPrincipal(ctx.session.auth.current)) {
      const attributes = ctx.session.auth.current!.attributes!;
      if (run.status === "needs_approval") await saveAccessOperation(ctx, null, callId, code);
      const active = await getAutomationDefinitionRun(caller.orgId, String(attributes.runId));
      if (active?.leaseToken && active.sessionId === ctx.session.id
        && automationLeaseProof(active.leaseToken) === attributes.automationLeaseProof) {
        const wait = { orgId: caller.orgId, runId: active.runId, leaseToken: active.leaseToken, sessionId: ctx.session.id! };
        if (run.status === "needs_approval") {
          if (!run.executionId || !await parkAutomationDefinitionAccessWait({ ...wait, executionId: run.executionId })) {
            throw new Error("the leased agent could not preserve its permission wait");
          }
          await noticeAccessWait(active, run.executionId, run.actionLabel, run.accountLabel);
        } else if (active.accessWaitExecutionId && active.accessWaitExecutionId === resumedExecution
          // A resume whose program is gone (a restart or deploy dropped it) ends
          // the wait too: the pause was abandoned and the turn reports that.
          // Left in place, the wait would hide that result and hold the agent's
          // next run until its deadline. Any other interruption, such as a
          // concurrent resume, keeps the wait.
          && (run.status === "completed" || run.status === "failed"
            || run.status === "interrupted" && resumedPause !== null && await executorRunAbandoned(executorRunScope(caller), resumedPause.runKey))) {
          await resumeAutomationDefinitionAccessWait({ ...wait, executionId: active.accessWaitExecutionId });
        }
      }
    }
    return run;
  });
}

export type ExecutorOperationRun =
  | { status: "not_started"; message: string; dependencyFailureCode?: string; connectionIdentity?: string | null }
  | { status: "runtime_failed"; effect: "read" | "write" }
  | { status: "attempted"; effect: "read" | "write"; run: ExecutorRun; connectionIdentity?: string | null; replayed?: boolean };

const SANDBOX_FILES_UNAVAILABLE = "the referenced sandbox files are unavailable and no approved operation is waiting to resume";

export function fixedOperationCode(path: string, encodedArguments: string, effect: "read" | "write", canonical = true): string {
  // JSON object order does not change the action a person approves. Keep the
  // program fingerprint stable when a model repeats equivalent arguments.
  const argumentsJson = canonical ? canonicalJson(JSON.parse(encodedArguments)) : encodedArguments;
  return `/* puffle-fixed-operation:${effect} */\nreturn await tools[${JSON.stringify(path)}](JSON.parse(${JSON.stringify(argumentsJson)}));`;
}

/**
 * Runs one pinned connector operation after rechecking the live account and
 * tool contract. The effect comes from Executor's catalog, not model-authored
 * JavaScript, so callers can recover failed reads without guessing what code
 * might have done.
 */
export async function runExecutorOperation(
  ctx: OrgScopedContext,
  input: { connection: string; tool: string; arguments: Record<string, unknown>; reportDeliveryKey?: string },
  callId: string,
  options: { operationFingerprint?: string; blockAllWrites?: boolean; expectedConnectionIdentity?: string | null; resolveArguments?: SandboxFileArgumentsResolver; onTiming?: (stage: "preflight" | "replay" | "execution", ms: number) => void;
    /** A batched read refuses anything the live catalog does not mark read-only before dispatch. */
    requireRead?: boolean } = {}
): Promise<ExecutorOperationRun> {
  try { input = await runtimeAutomationReportOperation(ctx, input, callId); }
  catch (cause) { return { status: "not_started", message: cause instanceof Error ? cause.message : "The report send could not be verified." }; }
  if (ctx.abortSignal?.aborted) return { status: "not_started", message: "the operation was cancelled before dispatch" };
  if (typeof ctx.session.auth.current?.attributes?.accessRecoveryClosingRenewalCallId === "string") {
    return { status: "not_started", message: ACCESS_RENEWAL_CLOSURE_NOTICE };
  }
  const preludeScope = { orgId: requireOrgCaller(ctx).orgId, sessionId: ctx.session.id ?? "", callId };
  const renewal = await tracePluginStep("access_renewal", preludeScope, () => readAccessRenewalOperation(ctx, input, callId))
    .catch(() => ({ status: "refused" as const }));
  if (renewal.status === "refused") return { status: "not_started", message: "This access renewal does not match the original unfinished operation." };
  if (renewal.status === "ready") {
    input = { connection: renewal.operation.connection, tool: renewal.operation.tool, arguments: renewal.operation.arguments,
      ...(renewal.operation.reportDeliveryKey === undefined ? {} : { reportDeliveryKey: renewal.operation.reportDeliveryKey }) };
    options = { ...options, expectedConnectionIdentity: renewal.operation.identity };
  }
  let owned: AccessApprovalRow[] = [];
  let authorized: AccessApprovalRow | null = null;
  if (ctx.session.id) {
    try {
      ({ owned, authorized } = await tracePluginStep("access_rows", preludeScope, () => readCallAccessRows(ctx, { sessionId: ctx.session.id ?? "", callId })));
    } catch {
      return { status: "not_started", message: "This unfinished operation's current authorization could not be verified." };
    }
  }
  if (owned.length > 1) return { status: "not_started", message: "This unfinished operation cannot be identified safely. Request a new access card." };
  if (owned[0]) {
    const original = accessApprovalContext(owned[0])?.session.auth.current;
    const current = ctx.session.auth.current;
    if (!original || !current || current.principalId !== original.principalId || current.principalType !== original.principalType
      || (current.authenticator ?? "access-decision") !== original.authenticator
      || current.principalType === "service" && !Object.entries(original.attributes ?? {}).every(([key, value]) =>
        isDeepStrictEqual(current.attributes?.[key], value))) {
      return { status: "not_started", message: "This unfinished operation no longer matches its original execution identity." };
    }
  }
  const access = authorized ?? owned[0] ?? null;
  if (access?.fixed_operation && access.approval_cancelled_at) return { status: "not_started", message: "This unfinished operation was cancelled. Start a new request instead." };
  if (access?.fixed_operation && access.approval_principal) {
    const fixed = fixedAccessOperationSchema.safeParse(access.fixed_operation);
    const original = accessApprovalContext(access);
    if (!fixed.success || !original || !isDeepStrictEqual(input, {
      connection: fixed.data.connection, tool: fixed.data.tool, arguments: fixed.data.arguments,
      ...(fixed.data.reportDeliveryKey === undefined ? {} : { reportDeliveryKey: fixed.data.reportDeliveryKey })
    })) return { status: "not_started", message: "The approved action has changed. Request a new access card for the exact unfinished operation." };
    const principal = restoredAccessApprovalPrincipal(ctx, access);
    if (!principal) return { status: "not_started", message: "This unfinished operation's original execution identity is unavailable." };
    ctx = { ...ctx, session: { ...ctx.session, auth: { ...ctx.session.auth, current: principal } } };
    options = { ...options, expectedConnectionIdentity: fixed.data.identity };
  }
  const [integration = "", owner, ...connectionParts] = input.connection.split(".");
  const connection = connectionParts.join(".");
  if (owner !== "org" && owner !== "user" || !connection) {
    return { status: "not_started", message: "the connector operation path is invalid" };
  }
  const preflightStarted = performance.now();
  const operationScope = { orgId: requireOrgCaller(ctx).orgId, sessionId: ctx.session.id ?? "",
    callId: options.requireRead ? callId.replace(/:\d+$/u, "") : callId };
  const operationStages = pluginStageObserver(operationScope, options.requireRead === true);
  const lease = await withOrgScope(ctx, async () => {
    const caller = await tracePluginStep("access_caller", operationScope, () => executorAccessCaller(ctx));
    return operationExecutorLease(
      JSON.stringify([caller.orgId, caller.principalType, memberId(caller), ctx.session.auth.current]),
      options.requireRead === true, async () => {
        const key = await tracePluginStep("executor_key", operationScope, () => embeddedExecutorKey(caller));
        return key === null ? null : tracePluginStep("execution_open", operationScope, () => openEmbeddedExecutor(caller, key, async (integration, phase) => {
          if (integration === "github") await withOrgScope(ctx, () => refreshGitHubExecutorConnection(caller, phase === "list")).catch(() => {
            console.error("github embedded token refresh failed", { orgId: caller.orgId });
          });
        }, approveEmbeddedCall(caller), undefined, operationStages,
        { programTimeoutMs: fixedOperationTimeoutMs() }));
      });
  });
  const operationTenant = lease.tenant;
  let keepOperationTenant = false;
  try {
  const { path, preflight } = await (async () => {
    try {
      return await withOrgScope(ctx, async () => {
        const caller = await executorAccessCaller(ctx);
        const credentialKey = await embeddedExecutorKey(caller);
        if (credentialKey === null) return { path: `${input.connection}.${input.tool}`, preflight: null };
        const prepared = await v2FixedOperationPreflight(caller, credentialKey, integration, owner, connection, input.tool, operationTenant ?? undefined, operationStages);
        return { path: prepared.path, preflight: prepared };
      });
    } finally {
      options.onTiming?.("preflight", Math.round(performance.now() - preflightStarted));
    }
  })();
  if (path === null || (preflight === null && !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u.test(path))) {
    return { status: "not_started", message: "Restore the required plugin connection and operation before resuming.", ...(path === null ? { dependencyFailureCode: "connection_missing" } : {}) };
  }
  const encoded = JSON.stringify(input.arguments);
  if (encoded === undefined) return { status: "not_started", message: "the operation arguments are not serializable" };
  const programs = {
    write: fixedOperationCode(path, encoded, "write"),
    read: fixedOperationCode(path, encoded, "read")
  };
  // Older deployments hashed the original JSON order. A saved call remains
  // authoritative after deployment, including an approval still awaiting its answer.
  const legacyPrograms = {
    write: fixedOperationCode(path, encoded, "write", false),
    read: fixedOperationCode(path, encoded, "read", false)
  };
  // A saved result under a path this operation used before an upgrade still settles
  // the same call. These programs are only looked up, never dispatched.
  const replayOnlyPrograms = {
    write: (preflight?.replayPaths ?? []).flatMap(previous => [fixedOperationCode(previous, encoded, "write", false), fixedOperationCode(previous, encoded, "write")]),
    read: (preflight?.replayPaths ?? []).flatMap(previous => [fixedOperationCode(previous, encoded, "read", false), fixedOperationCode(previous, encoded, "read")])
  };
  const settleOperationReceipt = async (effect: "read" | "write", run: ExecutorRun): Promise<void> => {
    const principal = ctx.session.auth.current;
    if (effect !== "write" || !isAutomationPrincipal(principal) || !ctx.session.id) return;
    const confirmed = run.status === "completed"
      && !(run.connectedServiceFailures?.length) && connectedServiceFailureDetails(run.result) === null
      && connectedServiceFailureDetailsInLogs(run.logs) === null;
    const notStarted = executorRunRejectedBeforeProviderCall(run) || run.status === "completed"
      && (run.connectedServiceFailures?.length ?? 0) > 0
      && run.connectedServiceFailures!.every(failure => failure.outcome === "not_started");
    if (!confirmed && !notStarted) return;
    await withOrgScope(ctx, async caller => {
      const attributes = principal!.attributes!;
      const active = await getAutomationDefinitionRun(caller.orgId, String(attributes.runId));
      if (!active?.leaseToken || active.status !== "running" || active.automationId !== attributes.automationId
        || active.sessionId !== ctx.session.id || automationLeaseProof(active.leaseToken) !== attributes.automationLeaseProof) return;
      const recorded = await settleAutomationDefinitionOperation({ orgId: caller.orgId, runId: active.runId,
        leaseToken: active.leaseToken, callId, operationFingerprint: automationOperationFingerprint(input),
        outcome: confirmed ? "confirmed" : "not_started",
        ...(run.status === "completed" ? { result: { status: "completed", value: run.result } } : {}) });
      if (confirmed && !recorded) throw new Error("the provider result could not be recorded for this run");
    });
  };
  const clearCompletedAccessWait = async (effect: "read" | "write", run: ExecutorRun): Promise<void> => {
    const executionId = access?.execution_id ?? (renewal.status === "ready" ? renewal.executionId : null);
    const principal = ctx.session.auth.current;
    if (!executionId || !ctx.session.id || !isAutomationPrincipal(principal)
      || run.status !== "completed" && (run.status !== "failed" || executorRunRejectedBeforeProviderCall(run))) return;
    const runId = principal?.attributes?.runId;
    if (typeof runId !== "string") return;
    await withOrgScope(ctx, async caller => {
      const key = executorRunKey(callId, codeFingerprint(programs[effect]));
      const settled = await query(`SELECT run_key FROM executor_runs WHERE org_id=$1 AND owner_key=$2
        AND run_key=$3 AND state IN ('completed','failed')`, [caller.orgId, executorRunScope(caller).ownerKey, key]);
      if (settled.length !== 1) return;
      const active = await getAutomationDefinitionRun(caller.orgId, runId);
      if (!active?.leaseToken || active.accessWaitExecutionId !== executionId
        || automationLeaseProof(active.leaseToken) !== principal?.attributes?.automationLeaseProof) return;
      await resumeAutomationDefinitionAccessWait({ orgId: caller.orgId, runId, leaseToken: active.leaseToken,
        sessionId: ctx.session.id!, executionId });
    });
  };
  const replayStarted = performance.now();
  try {
    const replay = await withOrgScope(ctx, async caller => {
      const scope = executorRunScope(caller);
      // The pause bound to this call and every candidate program for both
      // effects come from one read; claims are still resolved in the same order.
      const keys = (["write", "read"] as const).flatMap(effect => [legacyPrograms[effect], programs[effect], ...replayOnlyPrograms[effect]])
        .map(program => executorRunKey(callId, codeFingerprint(program)));
      const ledger = ctx.session.id
        ? await readExecutorCallLedger(scope, { callId, sessionId: ctx.session.id }, keys)
        : { pendingForCall: null, claimFor: await readExecutorRuns(scope, keys) };
      const pending = ledger.pendingForCall;
      for (const effect of ["write", "read"] as const) {
        if (pending?.runKey.endsWith(`:${codeFingerprint(legacyPrograms[effect])}`)) programs[effect] = legacyPrograms[effect];
      }
      const candidates = (["write", "read"] as const).map(effect =>
        ({ effect, programs: [...new Set([legacyPrograms[effect], programs[effect]])], replayOnly: replayOnlyPrograms[effect] }));
      const claimFor = ledger.claimFor;
      for (const { effect, programs: candidatePrograms, replayOnly } of candidates) {
        for (const program of [...candidatePrograms, ...replayOnly]) {
          const fingerprint = codeFingerprint(program);
          const claim = await claimFor(executorRunKey(callId, fingerprint));
          // A pre-upgrade claim that settled or may have dispatched answers this call
          // (or reports it interrupted) exactly like a current one, so it never runs twice.
          if (claim !== null && claim.state !== "awaiting_approval") {
            programs[effect] = program;
            return { effect, run: answerForClaim(claim) ?? { status: "interrupted" as const } };
          }
        }
      }
      return null;
    });
    if (replay !== null) {
      await settleOperationReceipt(replay.effect, replay.run);
      if (executorRunRejectedBeforeProviderCall(replay.run)) {
        return { status: "not_started", message: replay.run.message };
      }
      await clearCompletedAccessWait(replay.effect, replay.run);
      return { status: "attempted", ...replay, replayed: true };
    }
  } catch (cause) {
    console.error("fixed executor operation replay failed", cause);
    return { status: "not_started", message: "the durable operation state is unavailable" };
  } finally {
    options.onTiming?.("replay", Math.round(performance.now() - replayStarted));
  }
  let connectionIdentity: string | null;
  let tool: ExecutorIntegrationTool | undefined;
  if (preflight !== null) {
    connectionIdentity = preflight.connectionIdentity;
    tool = preflight.tool ?? undefined;
  } else {
    let inventory: ExecutorInventory;
    try {
      inventory = await executorInventory(ctx, { includeTools: false });
    } catch (cause) {
      console.error("fixed executor operation inventory failed", cause);
      return { status: "not_started", message: "the connector inventory is unavailable", dependencyFailureCode: "temporarily_unavailable" };
    }
    if (inventory.status !== "ready") return { status: "not_started", message: "the connector inventory is unavailable", dependencyFailureCode: inventory.status === "failed" ? inventory.failure?.code ?? "temporarily_unavailable" : "definition_missing" };
    const selectedConnection = inventory.integrations.find(candidate => candidate.slug === integration)?.connections.find(item => item.owner === owner && item.name === connection);
    connectionIdentity = selectedConnection?.identity ?? null;
    if (!selectedConnection || selectedConnection.invocationEnabled === false) return { status: "not_started", message: "the pinned connector connection is unavailable", dependencyFailureCode: "connection_missing", connectionIdentity };
    let catalog: ExecutorIntegrationToolsResult;
    try {
      catalog = await executorIntegrationTools(ctx, integration, { owner, connection, tool: input.tool });
    } catch (cause) {
      console.error("fixed executor operation catalog failed", cause);
      return { status: "not_started", message: "the connector catalog is unavailable", dependencyFailureCode: "temporarily_unavailable", connectionIdentity };
    }
    if (catalog.status !== "ready") {
      return { status: "not_started", message: catalog.status === "failed" ? catalog.message : "the connector is unavailable", dependencyFailureCode: catalog.status === "failed" ? catalog.failure?.code ?? "temporarily_unavailable" : "definition_missing", connectionIdentity };
    }
    tool = catalog.tools.find(candidate => candidate.name === input.tool);
  }
  if (options.expectedConnectionIdentity !== undefined && connectionIdentity !== options.expectedConnectionIdentity) {
    return { status: "not_started", message: "The required plugin account has changed. Restore the original account before resuming.", dependencyFailureCode: "account_changed", connectionIdentity: options.expectedConnectionIdentity };
  }
  let verifiedProfile: EmbeddedApprovalProfile | undefined;
  if (options.expectedConnectionIdentity === null && access?.approval_decision === "approve") {
    const saved = z.object({ connector: z.string(), tool: z.string(), scope: z.enum(["org", "user"]),
      profileId: z.string().min(1), profileRevision: z.number().int().nonnegative(), deployment: z.string().min(1)
    }).safeParse(access.approval_tool_context);
    if (!saved.success || saved.data.connector !== integration || saved.data.tool !== input.tool || saved.data.scope !== owner
      || saved.data.profileId !== preflight?.profileId || saved.data.profileRevision !== preflight?.profileRevision
      || saved.data.deployment !== preflight?.deployment) {
      return { status: "not_started", message: "The approved plugin connection or definition has changed. Request a new access card for the exact operation.",
        dependencyFailureCode: "account_changed", connectionIdentity };
    }
    verifiedProfile = { id: saved.data.profileId, revision: saved.data.profileRevision, deployment: saved.data.deployment };
  }
  if (preflight !== null && !preflight.invocationEnabled) return { status: "not_started", message: "the pinned connector connection is unavailable", dependencyFailureCode: "connection_missing", connectionIdentity };
  if (preflight?.catalogUnavailable) return { status: "not_started", message: "the connector catalog is unavailable", dependencyFailureCode: "temporarily_unavailable", connectionIdentity };
  if (!tool) {
    return { status: "not_started", message: "the connector operation is unavailable", dependencyFailureCode: "operation_unavailable", connectionIdentity };
  }
  if (tool.inputSchema === null || tool.inputSchema === undefined) {
    return { status: "not_started", message: "the connector declares no input schema for this operation" };
  }
  let dispatched = input.arguments;
  let resumeOnly = false;
  let expandSandboxFiles: SandboxFileExpansion | undefined;
  if (sandboxFileReferences(input.arguments).length > 0) {
    if (!options.resolveArguments) return { status: "not_started", message: "sandbox file references are available only to the run tool" };
    const resolved = await options.resolveArguments(input.arguments);
    if (resolved.ok) {
      // The program, its approval and its card carry hash-bound placeholders;
      // the text is put in place only for the connector call.
      dispatched = resolved.arguments;
      expandSandboxFiles = resolved.expand;
    } else {
      // An approved write resumes its parked program, whose boundary still
      // holds the approved file text, so a file removed or changed while the
      // card waited cannot strand the approval. Without a parked program
      // nothing is sent.
      const sessionId = ctx.session.id;
      const parked = sessionId ? await withOrgScope(ctx, caller =>
        pendingExecutorApprovalForCall(executorRunScope(caller), { callId, sessionId })) : null;
      if (parked === null) return { status: "not_started", message: resolved.message };
      resumeOnly = true;
    }
  }
  let effect: "read" | "write";
  try {
    const prepared = prepareExecutorInvocation(ctx, input, tool, dispatched, {
      blockAllWrites: options.blockAllWrites, resumeOnly, ...(expandSandboxFiles === undefined ? {} : { expand: expandSandboxFiles })
    });
    effect = prepared.effect;
    dispatched = prepared.arguments;
  } catch (cause) {
    return { status: "not_started", message: cause instanceof Error ? cause.message : "The operation could not be checked. Nothing was sent." };
  }
  if (effect === "write" && options.requireRead === true) {
    return { status: "not_started", message: "the live catalog does not mark this operation read-only, so it cannot run in a batch of reads; call it on its own" };
  }
  const executionStarted = performance.now();
  try {
    // Personal permission checks need the selected profile even when the app
    // has no credentials. Keep the historical path only for durable identity.
    const invocationPath = owner === "user" && preflight?.profileId !== undefined
      ? `${integration}.profiles.${codemodeToolPath(preflight.profileId)}.${codemodeToolPath(input.tool)}` : path;
    const program = invocationPath === path && dispatched === input.arguments ? programs[effect]
      : fixedOperationCode(invocationPath, JSON.stringify(dispatched), effect);
    // The identity comparison above refused any other account, so a pinned
    // identity here is the exact account the person was asked about.
    const run = await runExecutorCode(ctx, program, callId, undefined, true, {
      fingerprintCode: programs[effect], resumeOnly, reference: input,
      ...(expandSandboxFiles === undefined ? {} : { expandSandboxFiles }),
      ...(renewal.status === "ready" && renewal.approval && sandboxFileReferences(input.arguments).length === 0
        ? { renewalApproval: renewal.approval } : {}),
      ...(operationTenant && preflight?.operation ? { tenant: operationTenant, stages: operationStages, onParked: () => { keepOperationTenant = true; }, approvalContext: preflight.approvalContext, operation: { ...preflight.operation, input: dispatched as never } } : {}),
      ...(options.requireRead === true ? { declineAsks: true } : {}),
      ...(typeof options.expectedConnectionIdentity === "string" ? { verifiedIdentity: options.expectedConnectionIdentity } : {}),
      ...(verifiedProfile === undefined ? {} : { verifiedProfile })
    });
    await withOrgScope(ctx, async caller => {
      if (run.status === "needs_approval") await saveAccessOperation(ctx, { ...input, identity: connectionIdentity }, callId, programs[effect]);
      const principal = ctx.session.auth.current;
      if (!isAutomationPrincipal(principal) || !ctx.session.id) return;
      const runId = principal?.attributes?.runId;
      if (typeof runId !== "string") return;
      const active = await getAutomationDefinitionRun(caller.orgId, runId);
      if (!active?.leaseToken || automationLeaseProof(active.leaseToken) !== principal?.attributes?.automationLeaseProof) return;
      const wait = { orgId: caller.orgId, runId, leaseToken: active.leaseToken, sessionId: ctx.session.id };
      if (run.status === "needs_approval") {
        if (!run.executionId || !await parkAutomationDefinitionAccessWait({ ...wait, executionId: run.executionId })) {
          throw new Error("the leased agent could not preserve its permission wait");
        }
        await noticeAccessWait(active, run.executionId, run.actionLabel, run.accountLabel);
      }
    });
    await clearCompletedAccessWait(effect, run);
    if (executorRunRejectedBeforeProviderCall(run)) return { status: "not_started", message: run.message };
    return {
      status: "attempted",
      effect,
      connectionIdentity,
      run
    };
  } catch (cause) {
    console.error("fixed executor operation failed", cause);
    return { status: "runtime_failed", effect };
  } finally {
    options.onTiming?.("execution", Math.round(performance.now() - executionStarted));
  }
  } finally {
    if (operationTenant && !lease.shared && !keepOperationTenant) await tracePluginStep("execution_close", operationScope, () => operationTenant.close()).catch(() => undefined);
  }
}

/** What a person's no reads as, wherever it is answered from. */
/** What a step already claimed in the run ledger answers, or null when it is fresh. */
function answerForClaim(claim: ExecutorRunClaim): ExecutorRun | null {
  const summary = "invocationSummary" in claim ? claim.invocationSummary : undefined;
  const invocation = summary === undefined ? {} : { operationEffect: summary.effect, retrySafe: summary.retrySafe,
    ...(summary.readConnection === undefined ? {} : { readConnection: summary.readConnection }) };
  if (claim.state === "completed") {
    return {
      status: "completed",
      result: claim.result,
      logs: claim.logs,
      ...(claim.activity === undefined ? {} : { activity: claim.activity }),
      ...(claim.activities === undefined ? {} : { activities: claim.activities }),
      ...invocation,
      ...(claim.connectedServiceFailures === undefined ? {} : { connectedServiceFailures: claim.connectedServiceFailures })
    };
  }
  if (claim.state === "failed") return { ...(claim.failure
    ? connectionFailed(claim.failure, claim.message)
    : { status: "failed" as const, message: claim.message }), ...invocation, ...(claim.setupRepair ? { setupRepair: claim.setupRepair } : {}) };
  if (claim.state === "declined") return declined();
  if (claim.state === "interrupted" || claim.state === "awaiting_approval") return { status: "interrupted" };
  return null;
}

/** Framework-owned calls keep their outcome when generated code changes. A
 * delivery's immutable key identifies the same send across runtime upgrades. */
export async function readExecutorCallOutcome(ctx: OrgScopedContext, callId: string): Promise<ExecutorRun | null> {
  if (!ctx.session.id) return null;
  return withOrgScope(ctx, async caller => {
    const scope = executorRunScope(caller);
    const rows = await query<{ run_key: string; owner_key: string | null; state: string; source_session_id: string | null }>(
      `SELECT run_key,owner_key,state,source_session_id FROM executor_runs
       WHERE org_id=$1 AND starts_with(run_key,$2)
       ORDER BY started_at LIMIT 2`, [scope.orgId, `${callId}:`]);
    if (rows.length === 0) return null;
    const row = rows[0]!;
    if (rows.length !== 1 || row.owner_key !== scope.ownerKey
      || row.source_session_id !== null && row.source_session_id !== ctx.session.id
      || row.state === "in_flight" || row.state === "awaiting_approval") {
      return { status: "interrupted" };
    }
    const claim = await readExecutorRun(scope, row.run_key);
    return claim === null ? { status: "interrupted" } : answerForClaim(claim) ?? { status: "interrupted" };
  });
}

/**
 * A tenant on the embedded Executor never reaches a v1 server: no policy baseline,
 * no GitHub token refresh, no v1 connector registration. The run ledger still
 * applies, so a retried step replays its recorded answer instead of running again,
 * and a step that died part way is reported as interrupted rather than re-sent.
 *
 * A tool needing approval does not fail the run: the program parks on the open
 * executor and the ledger records the request id, so a person's answer continues
 * the same program rather than replaying the code that led to it.
 */

async function runOnEmbeddedExecutor(
  ctx: OrgScopedContext,
  caller: OrgCaller,
  code: string,
  callId: string,
  fingerprint: string,
  credentialKey: string,
  skillProvider?: SkillProviderRegistrationScope,
  fixedOperation = false,
  fixed: FixedExecutionOptions = {}
): Promise<ExecutorRun> {
  const resumeOnly = fixed.resumeOnly === true;
  const serviceApproval = isAutomationPrincipal(ctx.session.auth.current);
  const accessCaller = serviceApproval ? await executorAccessCaller(ctx) : caller;
  if (!embeddedExecutorConfigured()) return { status: "not_configured" };
  const runScope = executorRunScope(caller);
  const runKey = executorRunKey(callId, fingerprint);
  let invocationRunKey = runKey;
  const boundary = executorInvocationBoundary(ctx, callId, fixed.reference, fixed.verifiedIdentity, fixed.expandSandboxFiles,
    reference => recordExecutorSendReference(runScope, invocationRunKey, reference));
  const source = {
    turnId: ctx.session.turn?.id ?? "",
    sessionId: ctx.session.id ?? "",
    speaker: caller.principalType === "user" ? memberId(caller) : null,
    setupService: connectionServiceName(code)
  };
  // The approval hook records the exact Eve call whose card was shown. Once
  // that card is approved, resume its parked program regardless of harmless
  // formatting changes in the model's retry code.
  // The three ledger checks below come from one read on every call.
  const { cardPending, pendingForCode, declinedRecently } = await readExecutorRunPreflight(runScope,
    { callId, sessionId: source.sessionId, fingerprint, turnId: source.turnId });
  if (cardPending !== null) {
    if (serviceApproval) {
      const saved = await readAccessApproval(ctx, { sessionId: source.sessionId, callId });
      if (!saved || fixedOperation && !saved.fixed_operation) return { status: "needs_approval", executionId: cardPending.executionId,
        call: cardPending.call, ...(cardPending.actionLabel ? { actionLabel: cardPending.actionLabel } : {}) };
      if (saved.approval_cancelled_at || saved.approval_decision === "decline") return declined();
    }
    if (!mayUsePausedCall(cardPending.call, accessCaller)) {
      return { status: "failed", message: refusedCallMessage(cardPending.call) };
    }
    // Restart recovery re-runs the operation on a fresh executor. With sandbox
    // files that run would carry the file as it is now, which the person never
    // approved: the approved bytes lived only in the held program. Such a
    // write answers interrupted instead, and a new card shows the current file.
    const exact = fixedOperation && !resumeOnly && fixed.expandSandboxFiles === undefined
      && pendingForCode.some(row => row.runKey === cardPending.runKey);
    // An agent run's code program gets the same recovery when the process that
    // held its pause is gone (a deploy, or another serverless instance): the
    // exact program runs again on a fresh executor, and the owner's approval
    // carries only to the paused call on the connection identity recorded when
    // it paused. Writes the program made before pausing are answered by the
    // invocation boundary's durable claims instead of being sent again.
    const program = !fixedOperation && serviceApproval && !resumeOnly && fixed.expandSandboxFiles === undefined
      && cardPending.identity !== undefined && cardPending.inputDigest !== undefined && pendingForCode.some(row => row.runKey === cardPending.runKey);
    invocationRunKey = cardPending.runKey;
    return resumeEmbeddedApproved(caller, runScope, runKey, fingerprint, cardPending, source,
      exact ? { code, credentialKey, verifiedIdentity: fixed.verifiedIdentity, verifiedProfile: fixed.verifiedProfile, allowServiceApproval: serviceApproval,
        guard: boundary.guard, summarizeInvocations: boundary.summary, programTimeoutMs: fixedOperationTimeoutMs(), fixedOperation: true }
        : program ? { code, credentialKey, verifiedIdentity: cardPending.identity, inputDigest: cardPending.inputDigest, allowServiceApproval: true,
          guard: boundary.guard, summarizeInvocations: boundary.summary } : undefined, accessCaller);
  }
  // A pause for this code that is not bound to this step belongs to the card
  // its own call asked: leaving it parked keeps its program resumable.
  if (pendingForCode.length > 0) {
    return { status: "interrupted" };
  }
  if (resumeOnly) return { status: "failed", message: SANDBOX_FILES_UNAVAILABLE };
  if (declinedRecently) return declined();
  const claimed = answerForClaim(await claimExecutorRun(runScope, runKey, fingerprint, {
    turnId: source.turnId,
    sessionId: source.sessionId,
    speaker: source.speaker
  }));
  if (claimed !== null) return claimed;
  // A registration program never executes on the embedded executor: the
  // reviewed definition becomes a deployed app source instead of model code.
  const registration = prepareRegistrationProgram(code, false);
  if (registration.kind === "invalid") {
    const refused: ExecutorRun = { status: "failed", message: registration.message };
    await record(runScope, runKey, refused, source);
    return refused;
  }
  if (registration.kind === "registration") {
    if (caller.principalType !== "user") {
      const refused: ExecutorRun = { status: "failed", message: "Connecting a new service requires a person in this conversation." };
      await record(runScope, runKey, refused, source);
      return refused;
    }
    const registrationSource = {
      ...source,
      setupService: connectionServiceDisplayName(String(registration.definition.name ?? registration.service)),
      setupAction: registration.updateExisting ? "update" as const : "add" as const
    };
    let run: ExecutorRun;
    try {
      run = await registerV2Definition(caller, registration, {
        sessionId: source.sessionId,
        turnId: source.turnId,
        callId,
        ...(skillProvider ? { skillProvider } : {})
      });
    } catch (cause) {
      console.error("embedded connector registration failed", {
        orgId: caller.orgId,
        error: cause instanceof Error ? cause.message : String(cause)
      });
      run = { status: "failed", message: "the connector could not be registered." };
    }
    await record(runScope, runKey, run, registrationSource);
    return run;
  }
  const pluginScope = { orgId: caller.orgId, sessionId: source.sessionId, callId };
  const stages = fixed.stages ?? pluginStageObserver(pluginScope);
  const tenant = fixed.tenant ?? await tracePluginStep("execution_open", pluginScope, () => openEmbeddedExecutor(accessCaller, credentialKey, async (integration, phase) => {
    // SDK fibers may resume outside the request's AsyncLocalStorage context.
    // Re-enter verified tenant scope before touching credential metadata.
    if (integration === "github") await withOrgScope(ctx, () => refreshGitHubExecutorConnection(accessCaller, phase === "list")).catch(() => {
      console.error("github embedded token refresh failed", { orgId: caller.orgId });
    });
  }, approveEmbeddedCall(accessCaller), boundary.guard, stages, fixedOperation ? { programTimeoutMs: fixedOperationTimeoutMs() } : undefined));
  if (tenant === null) return { status: "not_configured" };
  // A read batch shares transport and catalogs, never a call's ledger guard.
  // Retain this facade with a parked call so resume uses its original boundary.
  const drivenTenant: TenantExecutor = fixed.tenant === undefined ? tenant : {
    ...tenant,
    executions: {
      ...tenant.executions,
      call: (owner, input, signal, context) => tenant.executions.call(owner, input, signal, context, boundary.guard),
      resume: (owner, input, signal) => tenant.executions.resume(owner, input, signal, boundary.guard),
    },
  };
  let run: ExecutorRun;
  try {
    const driven = await tracePluginStep("execution_drive", pluginScope, () => {
      stages.attach();
      return driveEmbeddedRun(accessCaller, drivenTenant, memberId(accessCaller), runScope.ownerKey,
        fixed.operation ? { operation: fixed.operation, context: fixed.approvalContext } : { code }, ctx.abortSignal, fixed.renewalApproval, serviceApproval, serviceApproval ? boundary.summary : undefined, fixed.declineAsks === true ? "decline" : "hold",
        serviceApproval || !ctx.session.id ? undefined : { session: ctx.session.id, fingerprint });
    });
    run = embeddedDrivenRun(driven, canManageWorkspaceConfig(accessCaller));
    if (driven.status === "parked") {
      fixed.onParked?.();
      source.setupService = driven.context.service;
    } else {
      // A parked run keeps its executor open; every other outcome is done with it.
      if (!fixed.tenant) await tracePluginStep("execution_close", pluginScope, () => tenant.close()).catch(() => undefined);
    }
  } catch (cause) {
    if (!fixed.tenant) await tracePluginStep("execution_close", pluginScope, () => tenant.close()).catch(() => undefined);
    console.error("embedded executor run failed", {
      orgId: caller.orgId,
      error: cause instanceof Error ? cause.message : String(cause)
    });
    run = { status: "failed", message: "the connector runtime could not finish this run; earlier tool calls may have completed." };
  }
  const summary = boundary.summary();
  if (fixedOperation) run = withheldFixedAnswer(run, summary);
  if (run.status === "failed" && summary.refusal) run = { ...run, message: summary.refusal,
    ...(summary.failure === undefined ? {} : { failure: summary.failure, retryable: summary.failure.retryable }) };
  if (serviceApproval) run = { ...run, retrySafe: summary.retrySafe };
  if (serviceApproval && !fixedOperation) run = { ...run, operationEffect: summary.effect, retrySafe: summary.retrySafe,
    ...(summary.readConnection === undefined ? {} : { readConnection: summary.readConnection }) };
  await record(runScope, runKey, run, source);
  return run;
}

/**
 * A person's yes, carried back into the program that asked.
 *
 * The ledger claim is the single resume, so a second caller answering the same
 * card can never fire the call twice. What resumes is the program parked on the
 * executor that asked, still held open: a pause this process no longer holds is
 * declined on a fresh executor and answered as interrupted, never re-run.
 */
async function resumeEmbeddedApproved(
  caller: OrgCaller,
  runScope: ExecutorRunScope,
  runKey: string,
  fingerprint: string,
  pending: PendingExecutorApproval,
  source: { turnId: string; sessionId: string; speaker: string | null; setupService: string | null },
  fixedRecovery?: { code: string; credentialKey: string; verifiedIdentity?: string; verifiedProfile?: EmbeddedApprovalProfile; allowServiceApproval: boolean;
    guard: import("@puffle/executor").ToolCallGuard; summarizeInvocations: () => ExecutorInvocationSummary; programTimeoutMs?: number; fixedOperation?: true;
    /** The paused call's input digest: a rerun program's call must match it for the approval to carry. */
    inputDigest?: string },
  accessCaller: OrgCaller = caller
): Promise<ExecutorRun> {
  // The card outlives the rules it answers under: a workspace block that
  // landed after the question went up still wins, whoever clicks Allow.
  {
    if (await pausedCallDecision(accessCaller, pending.call) === "block") {
      // Refusing is not enough: settle the parked request and its ledger row,
      // or the card stays live and a later rule change revives the stale yes.
      // The ledger decides first, atomically: an answer that already claimed
      // the run keeps its completed record instead of being declined under it.
      if (!(await declineExecutorRun(runScope, pending.runKey))) {
        return { status: "interrupted" };
      }
      await declineEmbeddedApproval(caller, runScope.ownerKey, pending.executionId).catch(() => undefined);
      return { status: "failed", message: "the workspace blocked this tool; an administrator can remove the block." };
    }
  }
  if (!(await claimExecutorApprovalResume(runScope, pending.runKey, pending.executionId))) {
    return { status: "interrupted" };
  }
  const claimedKeys = (await query<{ run_key: string }>(`SELECT run_key FROM executor_runs
    WHERE org_id=$1 AND owner_key=$2 AND execution_id=$3 AND state='in_flight'
      AND source_session_id IS NOT DISTINCT FROM $4`,
  [runScope.orgId, runScope.ownerKey, pending.executionId, pending.setupSessionId])).map(row => row.run_key);
  if (!claimedKeys.includes(pending.runKey)) return { status: "interrupted" };
  let driven = await resumeEmbeddedRun(accessCaller, runScope.ownerKey, pending.executionId);
  let restarted = false;
  if (driven.status === "unavailable" && fixedRecovery && pending.call && pending.expiresAt > Date.now()) {
    // A code program's invocation order can change across Promise.all calls
    // or explicit retries. Its old positional receipts cannot authorize a
    // restart after an unkeyed write. A held program still resumes normally.
    const unsafe = !fixedRecovery.fixedOperation && (await query(`SELECT run.run_id
      FROM automation_definition_runs run
      CROSS JOIN LATERAL jsonb_each((CASE WHEN jsonb_typeof(run.result_repair_state->'unkeyedConnectorWrites')='object'
        THEN run.result_repair_state->'unkeyedConnectorWrites' ELSE '{}'::jsonb END)
        || (CASE WHEN jsonb_typeof(run.result_repair_state->'connectorOperations')='object'
        THEN run.result_repair_state->'connectorOperations' ELSE '{}'::jsonb END)) operation(key,value)
      WHERE run.org_id=$1 AND run.session_id=$2 AND run.agent_id=$3
        AND operation.value->>'outerCallId'=$4 AND operation.value->>'keyed' IS DISTINCT FROM 'true'
        AND operation.value->>'state' IN ('confirmed','pending') LIMIT 1`,
    [caller.orgId, source.sessionId, caller.principalId.startsWith("automation:") ? caller.principalId.slice("automation:".length) : "",
      pending.runKey.replace(/:[^:]*$/u, "")])).length > 0;
    if (unsafe) {
      await declineEmbeddedApproval(caller, runScope.ownerKey, pending.executionId).catch(() => undefined);
      const answer: ExecutorRun = { status: "failed", message: "The interrupted program already dispatched an unkeyed write. Its order may change on restart, so it was not run again. Check the earlier provider outcomes before continuing." };
      for (const key of claimedKeys) await record(runScope, key, answer, source);
      if (!claimedKeys.includes(runKey)) {
        await claimExecutorRun(runScope, runKey, fingerprint);
        await record(runScope, runKey, answer, source);
      }
      return answer;
    }
    // A runtime-authored fixed operation parks before its only provider call.
    // Settle the old SDK request first. The old approval records a display
    // call, not the profile and account IDs, so a new executor asks again
    // unless the account was verified against the identity saved when the
    // operation parked. Only then does the one-time answer carry, for exactly
    // that call; it never reaches a connection that may have been replaced.
    await declineEmbeddedApproval(caller, runScope.ownerKey, pending.executionId);
    if (pending.call.startsWith("github.")) {
      await refreshGitHubExecutorConnection(accessCaller).catch(() => {
        console.error("github embedded recovery refresh failed", { orgId: caller.orgId });
      });
    }
    const tenant = await openEmbeddedExecutor(accessCaller, fixedRecovery.credentialKey, undefined, approveEmbeddedCall(accessCaller), fixedRecovery.guard, undefined,
      fixedRecovery.programTimeoutMs === undefined ? undefined : { programTimeoutMs: fixedRecovery.programTimeoutMs });
    if (tenant !== null) {
      try {
        const approved = fixedRecovery.verifiedIdentity === undefined
          ? fixedRecovery.verifiedProfile === undefined ? undefined : { call: pending.call, profile: fixedRecovery.verifiedProfile }
          : { call: pending.call, identity: fixedRecovery.verifiedIdentity,
            ...(fixedRecovery.inputDigest === undefined ? {} : { inputDigest: fixedRecovery.inputDigest }) };
        driven = await driveEmbeddedRun(accessCaller, tenant, memberId(accessCaller), runScope.ownerKey,
          { code: fixedRecovery.code }, undefined, approved, fixedRecovery.allowServiceApproval, fixedRecovery.summarizeInvocations,
          "hold", fixedRecovery.allowServiceApproval || !source.sessionId ? undefined : { session: source.sessionId, fingerprint });
        restarted = true;
      } finally {
        if (driven.status !== "parked") await tenant.close().catch(() => undefined);
      }
    }
  }
  if (driven.status === "unavailable") {
    await declineEmbeddedApproval(caller, runScope.ownerKey, pending.executionId).catch(() => undefined);
    for (const key of claimedKeys) await abandonExecutorRun(runScope, key);
    return { status: "interrupted" };
  }
  const drivenRun = embeddedDrivenRun(driven, canManageWorkspaceConfig(accessCaller));
  // An approved fixed operation reaches its provider call only here.
  const run = fixedRecovery?.fixedOperation && driven.status === "completed"
    ? withheldFixedAnswer(drivenRun, driven.invocationSummary) : drivenRun;
  const parkedSource = {
    ...source,
    setupService:
      driven.status === "parked"
        ? driven.context.service
        : pending.setupService ?? source.setupService
  };
  // A pause that arrives on a resume is a further call in the same code, not
  // the one just answered. Whoever reads this has to tell the two apart. After
  // a restart the fixed operation's own call may be asked again, which is not:
  // a fixed operation makes one provider call, so any pause there is that call,
  // even when its display label changed with the account.
  const askedAgain = restarted && driven.status === "parked";
  const answer = run.status === "needs_approval" && !askedAgain ? { ...run, continuing: true as const } : run;
  for (const key of claimedKeys) await record(runScope, key, answer, parkedSource);
  // The park was made by an earlier step, so this step gets its own row for
  // the same answer; a replay of it must read the answer, not run the code.
  if (!claimedKeys.includes(runKey)) {
    await claimExecutorRun(runScope, runKey, fingerprint);
    await record(runScope, runKey, answer, parkedSource);
  }
  return answer;
}

/**
 * What lifts a block, in the terms of the rule that set it.
 *
 * A block is a rule somebody saved, so puffle never lifts it on its own, not
 * even for an operation the person just asked for. It is offered as a card
 * naming the exact permission, and the rule changes only when the person picks
 * Always allow on it. Allow once lets that person's next call through and
 * leaves the rule as saved. Only an administrator is offered the workspace card,
 * because nobody else can save it.
 */
export function blockedToolNextStep(context: { service: string; connector: string; tool: string; scope: "org" | "user" }, admin: boolean): string {
  const scope = context.scope === "user" ? "personal" : "workspace";
  const save = (choice: string) => `call workspace connection_permission with integration ${context.connector}, tool ${context.tool}, scope ${scope} and choice ${choice}, then repeat this exact operation in the same turn`;
  const where = `Plugins > ${context.service} > Permissions, searching for "${context.tool}"`;
  const card = (audience: string) => `Do not change its rule on your own. In this same turn, call ask_question with one question, "Allow Puffle to run ${context.service}: ${context.tool}? Always allow applies${audience}.", and the options "Allow once", "Always allow" and "Not now". On Allow once, ${save("once")}; the rule stays as saved. On Always allow, ${save("allow")}. On Not now, leave it blocked and say so in one line. Do not send them to Plugins instead of the card.`;
  if (scope === "workspace") {
    return admin
      ? `This is the shared workspace connection, so its rule applies to every member. ${card(" to everyone in the workspace")}`
      : `This is the shared workspace connection and only a workspace administrator can allow it. Tell the person an administrator can allow it in chat or under ${where}.`;
  }
  return `The effective permission blocks this tool on their account. ${card(" to your account")}`;
}

/** Turns the embedded drive's outcome into the run the ledger and the tool read. */
function embeddedDrivenRun(driven: EmbeddedDriveOutcome, admin = false): ExecutorRun {
  switch (driven.status) {
    case "completed": {
      const answer = embeddedExecutorAnswer({
        approvalRequired: false,
        execution: driven.outcome.status === "completed" ? driven.outcome.execution : { ok: false as const, error: { kind: "ExecutionFailure", message: "the run ended without an outcome" }, toolCalls: [] },
        unavailableApps: driven.outcome.status === "completed" ? driven.outcome.unavailableApps : []
      });
      return answer.status === "approval_required"
        ? { status: "failed", message: SAVED_PERMISSION_REQUIRED }
        : { ...answer, ...(driven.invocationSummary === undefined ? {} : {
          operationEffect: driven.invocationSummary.effect, retrySafe: driven.invocationSummary.retrySafe,
          ...(answer.status === "failed" && driven.invocationSummary.refusal ? {
            message: driven.invocationSummary.refusal,
            ...(driven.invocationSummary.failure === undefined ? {} : {
              failure: driven.invocationSummary.failure, retryable: driven.invocationSummary.failure.retryable })
          } : {}),
          ...(driven.invocationSummary.readConnection === undefined ? {} : { readConnection: driven.invocationSummary.readConnection }) }) };
    }
    case "parked":
      return {
        status: "needs_approval",
        executionId: driven.context.requestId,
        call: driven.call,
        accountLabel: driven.context.accountLabel,
        preview: driven.preview,
        identity: driven.identity,
        inputDigest: driven.inputDigest
      };
    case "blocked":
      return {
        status: "failed",
        message: `${driven.context.service} is connected, but its permissions do not allow ${driven.context.tool}. No provider call was made for this operation. ${driven.onceHeld === "workspace"
          ? `The person already chose Allow once, but the shared workspace rule still blocks it, and a personal choice cannot lift it. Do not ask the question again. Tell them a workspace administrator must allow it under Plugins > ${driven.context.service} > Permissions, searching for "${driven.context.tool}".`
          : driven.onceHeld === "retained"
            ? "The person already chose Allow once, but a permission carried over from this workspace's earlier Executor setup still blocks it. Changing the rule in chat or in Plugins will not lift it. Do not ask the question again or point them to Plugins. Tell them it stays blocked and Puffle support can review the carried-over permission."
            : blockedToolNextStep(driven.context, admin)} Reconnecting will not change its permissions.`
      };
    case "declined":
      return {
        status: "failed",
        message: "this call needs a person's approval, which an unattended run cannot give."
      };
    case "ask-refused":
      return {
        status: "failed",
        message: `${driven.context.service} asks a person before ${driven.context.tool} under a saved rule, so it cannot run inside a batch of reads. No provider call was made. Call this operation on its own to show the approval card.`
      };
    case "refused":
      return { status: "failed", message: UNNAMED_PAUSE_REFUSAL };
    case "input-required":
      return { status: "failed", message: SERVICE_INPUT_REQUIRED };
    case "unavailable":
      return { status: "interrupted" };
    case "failed":
      return { status: "failed", message: driven.message };
  }
}

function declined(): ExecutorRun {
  return { status: "failed", message: "a person declined this run, so nothing was sent.",
    failure: connectionFailure("workspace_permission_denied") };
}

/**
 * Legacy card compatibility: whether this org has a previously parked run for this exact code,
 * noting where the person is being asked. The note is what lets their answer
 * settle the run they were answering about: a cancel arrives as a turn in a
 * conversation and nothing else.
 */
export async function executorApprovalPending(
  ctx: OrgScopedContext,
  code: string | { connection: string; tool: string; arguments: Record<string, unknown> },
  asked: { turnId: string; sessionId: string; callId?: string }
): Promise<boolean> {
  if (typeof ctx.session.auth.current?.attributes?.accessRecoveryClosingRenewalCallId === "string") return false;
  if (typeof code !== "string") {
    let requested = code;
    try { requested = await runtimeAutomationReportOperation(ctx, requested, asked.callId); } catch { return false; }
    const renewal = await readAccessRenewalOperation(ctx, requested).catch(() => ({ status: "refused" as const }));
    if (renewal.status === "refused") return false;
    const input = renewal.status === "ready" ? renewal.operation : requested;
    const [integration = "", owner, ...parts] = input.connection.split(".");
    if ((owner !== "org" && owner !== "user") || parts.length === 0) return false;
    const path = await withOrgScope(ctx, async () => {
      const caller = await executorAccessCaller(ctx);
      return (await embeddedExecutorKey(caller)) === null
        ? null : v2OperationPath(caller, integration, owner, parts.join("."), input.tool);
    });
    const encoded = JSON.stringify(input.arguments);
    if (path === null || encoded === undefined) return false;
    const fingerprints = (["read", "write"] as const).flatMap(effect =>
      [true, false].map(canonical => codeFingerprint(fixedOperationCode(path, encoded, effect, canonical))));
    return embeddedApprovalPending(ctx, fingerprints, asked);
  }
  return embeddedApprovalPending(ctx, [codeFingerprint(code)], asked);
}

/**
 * Whether one of these code fingerprints, tried in order, is a parked embedded
 * approval this person is being asked about. All candidates come from one read.
 */
async function embeddedApprovalPending(
  ctx: OrgScopedContext,
  fingerprints: readonly string[],
  asked: { turnId: string; sessionId: string; callId?: string }
): Promise<boolean> {
  return withOrgScope(ctx, async (caller) => {
    const accessCaller = await executorAccessCaller(ctx);
    const runScope = executorRunScope(caller);
    // Pauses recorded by the retired executor are terminal: they can be
    // declined, but this process has no session that could continue them.
    if ((await embeddedExecutorKey(caller)) === null) return false;
    // On the embedded Executor a pause is a persisted request id on this
    // process's own runtime; a matching row is the person being asked, and
    // noting where is all the hook has to do.
    const candidates = await pendingExecutorApprovalsByFingerprint(runScope, fingerprints);
    const renewalRunKey = ctx.session.auth.current?.attributes?.accessRecoveryRunKey;
    const renewalGeneration = ctx.session.auth.current?.attributes?.accessRecoveryRenewalCallId;
    for (const fingerprint of fingerprints) {
      const forFingerprint = candidates.get(fingerprint) ?? [];
      if (forFingerprint.length === 0) continue;
      const renewed = typeof renewalRunKey === "string" && typeof renewalGeneration === "string"
        ? await query<{ run_key: string }>(`SELECT renewed.run_key FROM executor_runs original
            JOIN executor_runs renewed ON renewed.org_id=original.org_id AND renewed.owner_key=original.owner_key
              AND renewed.source_session_id=original.source_session_id
              AND renewed.run_key=original.renewal_execution_call_id || ':' || $5
              AND renewed.fixed_operation=original.fixed_operation
            WHERE original.org_id=$1 AND original.owner_key=$2 AND original.run_key=$3
              AND original.renewal_call_id=$4 AND original.approval_cancelled_at IS NULL
              AND original.state='declined' AND original.source_session_id=$6`,
          [caller.orgId, runScope.ownerKey, renewalRunKey, renewalGeneration, fingerprint, asked.sessionId]) : null;
      const embedded = forFingerprint
        .filter(candidate => renewed === null || renewed.some(row => row.run_key === candidate.runKey))
        .filter((candidate) => candidate.executionId.startsWith("apr_"))
        .find((candidate) => mayUsePausedCall(candidate.call, accessCaller));
      if (embedded === undefined) continue;
      if ((await noteApprovalAsk(runScope, embedded.runKey, asked)) === null) continue;
      // The person who asked for this operation may have saved an allow rule
      // over it after it parked. The pause stays bound to this call, so the run
      // resumes it, but no card goes up for a rule that no longer asks.
      // A rule that cannot be read is not an allow: the card still goes up.
      if (caller.principalType === "user" && !isAutomationPrincipal(ctx.session.auth.current)
        && await pausedCallDecision(caller, embedded.call).catch(() => null) === "allow") continue;
      return true;
    }
    return false;
  });
}

const PRIVATE_ACCOUNT_REFUSAL =
  "that account is one member's own private connection, so the call was not made. They can make it themselves, or an admin can connect a shared account.";

const UNNAMED_PAUSE_REFUSAL =
  "the executor paused without a verified account address, so the run was cancelled without making the call.";

const EXECUTOR_CONTROL_REFUSAL =
  "model-written code cannot read or change saved connections, OAuth state, providers, or permissions. Use Puffle's verified connection and permission controls instead.";

const SERVICE_INPUT_REQUIRED = "the service requires sign-in or input. Use workspace connection_connect.";
const SAVED_PERMISSION_REQUIRED = "this operation requires confirmation under a saved permission rule, so it was not continued.";

function executorRunRejectedBeforeProviderCall(run: ExecutorRun): run is Extract<ExecutorRun, { status: "failed" }> {
  return run.status === "failed" && [
    PRIVATE_ACCOUNT_REFUSAL,
    UNNAMED_PAUSE_REFUSAL,
    EXECUTOR_CONTROL_REFUSAL,
    SERVICE_INPUT_REQUIRED,
    SAVED_PERMISSION_REQUIRED,
  ].includes(run.message);
}

function refusedCallMessage(call: string | null): string {
  if (call === null) return UNNAMED_PAUSE_REFUSAL;
  return call.startsWith(`${RESERVED_INTEGRATION}.`) ? EXECUTOR_CONTROL_REFUSAL : PRIVATE_ACCOUNT_REFUSAL;
}

/** The saved rule over a paused call. The card skip and the resume read it the same way. */
async function pausedCallDecision(caller: OrgCaller, call: string | null): Promise<EmbeddedRuleChoice | null> {
  const rule = pausedCallRule(call);
  return rule === null ? null : embeddedRuleDecision(caller.orgId, rule, caller);
}

function mayUsePausedCall(call: string | null, caller: OrgCaller): boolean {
  if (call === null) return false;
  if (call.startsWith(`${RESERVED_INTEGRATION}.`)) return modelMayUseExecutorCall(call);
  const connection = pausedConnection(call);
  if (connection === null) return false;
  return mayUseConnection(
    connection.owner,
    connection.name,
    caller.principalType === "user" ? memberId(caller) : null
  );
}

function pausedConnection(call: string): { owner: string; name: string } | null {
  const parts = call.split(".");
  if (parts.length < 4 || parts[0] === RESERVED_INTEGRATION) return null;
  const owner = parts[1];
  const name = parts[2];
  return owner === undefined || name === undefined ? null : { owner, name };
}

/**
 * Closes the runs a person has just cancelled, in the turn they were asked in.
 *
 * A cancel has to reach the executor as well as the ledger. The pause it holds
 * is the rest of the code, so telling it the answer was no is what makes sure
 * nothing else in that run goes out, and the closed row is what keeps a replay
 * of that step from reading it as a run still waiting on somebody.
 */
export async function declineExecutorApprovals(
  ctx: OrgScopedContext & { session: { id: string } },
  turnId: string,
  requestIds?: readonly string[]
): Promise<void> {
  await withOrgScope(ctx, async (caller) => {
    const runScope = executorRunScope(caller);
    const asked = await parkedApprovalsAsked(runScope, { turnId, sessionId: ctx.session.id, includeDeclined: true });
    const matching = requestIds === undefined ? null : await query<{ run_key: string }>(`SELECT run_key FROM executor_runs
      WHERE org_id=$1 AND approval_session_id=$2 AND approval_turn_id=$3 AND approval_request_id=ANY($4::text[])`,
    [caller.orgId, ctx.session.id, turnId, requestIds]);
    const parked = matching === null ? asked : asked.filter(run => matching.some(row => row.run_key === run.runKey));
    const fixed = await query<AccessApprovalRow>(`SELECT * FROM executor_runs WHERE org_id=$1
      AND approval_session_id=$2 AND approval_turn_id=$3 AND approval_principal IS NOT NULL
      AND approval_principal->>'principalType'='service' AND approval_principal->>'authenticator'='automation'
      AND state IN ('awaiting_approval','declined')
      AND (approval_cancelled_at IS NOT NULL OR (approval_decision='decline' AND renewal_call_id IS NULL))
      AND ($4::text[] IS NULL OR approval_request_id=ANY($4::text[]))`,
    [caller.orgId, ctx.session.id, turnId, requestIds ?? null]);
    const failures: unknown[] = [];
    for (const run of parked) {
      if (fixed.some(row => row.run_key === run.runKey)) continue;
      // Claim the answer before touching the SDK. Allow claims the same parked
      // row, so only the winner may settle the executor's pending request.
      if (!run.declined && !await declineExecutorRun(runScope, run.runKey, true)) continue;
      try {

        // Only an `apr_` request id is a live parked program this process can
        // settle. Any older pause belongs to a server that no longer exists, so
        // its ledger row simply closes.
        if (run.executionId !== null && run.executionId.startsWith("apr_")) {
          await declineEmbeddedApproval(caller, runScope.ownerKey, run.executionId);
        }

        await completeExecutorDecline(runScope, run.runKey, run.executionId);
      } catch (cause) {
        // Keep the declined request durable, and still settle the rest of the
        // batch. A later cancellation retries cleanup without reopening Allow.
        failures.push(cause);
      }
    }
    for (const row of fixed) {
      try {
        await closeExecutorAccessWait(ctx, row);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "executor approval declines need settlement retry");
  });
}

export async function closeExecutorAccessWait(ctx: OrgScopedContext, row: AccessApprovalRow): Promise<boolean> {
  return withOrgScope(ctx, async caller => {
    if (!row.execution_id || !row.source_session_id || ctx.session.id !== row.source_session_id) return false;
    const rows = await query<AccessApprovalRow>(`SELECT * FROM executor_runs WHERE org_id=$1 AND owner_key=$2
      AND run_key=$3 AND execution_id=$4 AND source_session_id=$5 AND approval_principal IS NOT NULL
      AND state IN ('awaiting_approval','declined')
      AND (approval_cancelled_at IS NOT NULL OR (approval_decision='decline' AND renewal_call_id IS NULL)
        OR (approval_decision IS NULL AND renewal_call_id IS NULL AND approval_resume_settled_at IS NOT NULL AND approval_expires_at<=clock_timestamp()))`,
    [caller.orgId, row.owner_key, row.run_key, row.execution_id, row.source_session_id]);
    const saved = rows[0];
    const original = saved ? accessApprovalContext(saved) : null;
    if (!saved || !original || !isAutomationPrincipal(original.session.auth.current)) return false;
    const owner = requireOrgCaller(original);
    const scope = executorRunScope(owner);
    if (owner.orgId !== caller.orgId || scope.ownerKey !== saved.owner_key) return false;
    const principal = original.session.auth.current;
    const runId = principal?.attributes?.runId;
    if (typeof runId !== "string") return false;
    const active = await getAutomationDefinitionRun(caller.orgId, runId);
    if (!active?.leaseToken || active.automationId !== principal?.attributes?.automationId || active.sessionId !== saved.source_session_id
      || automationLeaseProof(active.leaseToken) !== principal?.attributes?.automationLeaseProof) return false;
    let closed = saved.state === "declined" && active.status === "failed" && active.errorCode === "automation_cancelled"
      && active.accessWaitExecutionId === null;
    if (!closed) {
      if (active.status !== "running" || active.accessWaitExecutionId !== saved.execution_id) return false;
      if (saved.state === "awaiting_approval" && !await declineExecutorRun(scope, saved.run_key, true)) return false;
      await declineEmbeddedApproval(owner, saved.owner_key, saved.execution_id!);
      await completeExecutorDecline(scope, saved.run_key, saved.execution_id!);
      // A declined check in a named request is one skipped action. Keep the
      // agent's identity, lease and completed work for its remaining checks.
      if (!saved.approval_cancelled_at && active.occurrence.source === "agent-mention") {
        const operation = fixedAccessOperationSchema.safeParse(saved.fixed_operation);
        if (operation.success && saved.approval_call_id) {
          const { connection, tool, arguments: args } = operation.data;
          await settleAutomationDefinitionOperation({ orgId: caller.orgId, runId, leaseToken: active.leaseToken,
            callId: saved.approval_call_id, operationFingerprint: automationOperationFingerprint({ connection, tool, arguments: args }),
            outcome: "not_started" });
        }
        return resumeAutomationDefinitionAccessWait({ orgId: caller.orgId, runId, leaseToken: active.leaseToken,
          sessionId: saved.source_session_id!, executionId: saved.execution_id! });
      }
      closed = await closeAutomationDefinitionAccessWait({ orgId: caller.orgId, runId, leaseToken: active.leaseToken,
        sessionId: saved.source_session_id!, executionId: saved.execution_id!, deliveryEnvironment: consoleEnvironment() });
    }
    if (closed) {
      const { stopAutomationDefinitionLeaseHeartbeat } = await import("../automations/run.ts");
      stopAutomationDefinitionLeaseHeartbeat({ tenantId: caller.orgId, automationId: active.automationId, runId,
        leaseToken: active.leaseToken, displayName: active.definition.name });
    }
    return closed;
  });
}

function withoutNamedCredentials(text: string): string {
  let clean = withoutLabelledValues(text);
  for (const pattern of NAMED_CREDENTIAL) clean = clean.replace(pattern, "[redacted]");
  return clean;
}

async function record(
  scope: ExecutorRunScope,
  runKey: string,
  run: ExecutorRun,
  source: {
    turnId: string;
    sessionId: string;
    setupService: string | null;
    setupGeneration?: number;
    setupAction?: "add" | "update";
  },
  activityCandidates?: ExecutorRunActivity[]
): Promise<void> {
  const invocation = run.operationEffect === undefined ? {} : { invocationSummary: { effect: run.operationEffect,
    ...(run.retrySafe === undefined ? {} : { retrySafe: run.retrySafe }),
    ...(run.readConnection === undefined ? {} : { readConnection: run.readConnection }) } };
  if (run.status === "completed") {
    await settleExecutorRun(scope, runKey, {
      state: "completed",
      result: run.result,
      logs: run.logs,
      ...(run.activity === undefined ? {} : { activity: run.activity }),
      ...(run.activities === undefined ? {} : { activities: run.activities }),
      ...(activityCandidates === undefined ? {} : { activityCandidates }),
      ...invocation,
      ...(run.connectedServiceFailures === undefined ? {} : { connectedServiceFailures: run.connectedServiceFailures })
    });
    // This is runtime evidence, not an extractor decision. A failed seed never
    // changes the completed provider result; extraction will retry it from the
    // durable activity row after a restart.
    for (const activity of run.activities ?? (run.activity ? [run.activity] : [])) {
      if (activity.owner === "org" && activity.integration) {
        await ensureConnectionPackage(scope.orgId, activity.integration).catch(error => {
          console.error("executor: could not seed connection memory", error instanceof Error ? error.message : String(error));
        });
      }
    }
    return;
  }
  if (run.status === "needs_approval" && run.executionId !== null) {
    await settleExecutorRun(scope, runKey, {
      state: "awaiting_approval",
      executionId: run.executionId,
      call: run.call,
      actionLabel: run.actionLabel,
      ...(run.accountLabel === undefined ? {} : { accountLabel: run.accountLabel }),
      ...(run.preview === undefined ? {} : { preview: run.preview }),
      ...(run.identity ? { identity: run.identity } : {}),
      ...(run.inputDigest ? { inputDigest: run.inputDigest } : {}),
      sourceTurnId: source.turnId,
      sourceSessionId: source.sessionId,
      setupService: source.setupService,
      setupGeneration: source.setupGeneration,
      setupAction: source.setupAction
    });
    return;
  }
  // A run with nothing to wait on, and a run the executor could not take, are
  // both closed, and the reason is kept so a replay of the step is answered
  // with what happened instead of sending the code again.
  await settleExecutorRun(scope, runKey, {
    state: "failed",
    ...invocation,
    ...(run.status === "failed" && run.failure ? { failure: run.failure } : {}),
    ...(run.status === "failed" && run.setupRepair ? { setupRepair: run.setupRepair } : {}),
    message:
      run.status === "failed"
        ? run.message
        : run.status === "not_configured"
          ? "this workspace has no executor, so nothing was sent."
          : "the run stopped without anything to continue."
  });
}

/**
 * Reports the block rules a connector runs under on the embedded executor.
 *
 * This is an operator and setup path, not a model one. It lists the saved block
 * rules only. Destructive and guarded tools are also blocked by default at call
 * time (`embeddedDefaultRule`) without a saved row, unless a rule allows them.
 * Inspection never applies or repairs rules.
 */
export async function inspectExecutorGuardrails(ctx: OrgScopedContext, integration: string): Promise<GuardrailInspectionResult> {
  if (integration === RESERVED_INTEGRATION) {
    return { status: "failed", message: "executor's own tools are not guarded, or it locks itself out." };
  }
  return withOrgScope(ctx, async (caller) => {
    if ((await embeddedExecutorKey(caller)) === null) return { status: "not_configured" };
    const blocked = (await embeddedRules(caller.orgId))
      .filter((rule) => rule.connector === integration && rule.choice === "block")
      .map((rule) => `${integration}.${rule.scope}.${rule.scope === "org" ? "*" : rule.memberKey}.${rule.tool}`);
    return { status: "inspected", blocked };
  });
}

/** Existing workspace block rules, without modifying permissions. */
export type GuardrailInspectionResult =
  | { status: "inspected"; blocked: string[] }
  | { status: "not_configured" }
  | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean };

/** What a workspace has connected, as executor knows it. */
export interface ExecutorConnection {
  providerHealth?: import("./connection-provider-health.ts").ConnectionProviderHealth;
  /** Setup reached the provider with these credentials on an endpoint that refuses
   * unauthenticated requests, and no call has rejected them since. */
  authenticationVerified?: boolean;
  /** Non-secret, stable account and profile binding, never a display label. */
  identity?: string;
  /** False while native account restrictions are still being installed. */
  invocationEnabled?: boolean;
  owner: string;
  name: string;
  /** What the service calls this account, when it told us: "Kush Bhuwalka", "Granola". */
  label: string | null;
  /** Whether this is a provider sign-in rather than a pasted static credential. */
  oauth?: boolean;
  /** The member whose own account this is, or null for a shared one. */
  member: string | null;
  github?: { installationId: string; repositoryCount: number; managementUrl: string | null };
}

/** One callable operation an integration currently exposes through Executor. */
export interface ExecutorIntegrationTool {
  /** The integration-relative tool path, such as `issues.create`. */
  name: string;
  /** Provider-authored help text, bounded before it reaches the browser. */
  description: string | null;
  /** Optional MCP/OpenAPI hints. Unknown stays unknown rather than becoming safe. */
  readOnly: boolean | null;
  destructive: boolean | null;
  /** Live provider input contract. Unknown schemas remain unusable for fixed reads. */
  inputSchema?: unknown;
  /** Accounts for which Executor exposed this operation. */
  accounts?: { owner: "org" | "user"; connection: string; readOnly?: boolean | null; destructive?: boolean | null }[];
  /** Executor's resolved policy for each visible account, in its saved order. */
  permissions?: { owner: "org" | "user"; connection: string;
    action: "approve" | "require_approval" | "block"; source: "user" | "plugin-default" }[];
}

export interface ExecutorIntegration {
  slug: string;
  label: string | null;
  protocol: string | null;
  /** Executor's non-secret service address, used only to derive presentation metadata. */
  displayUrl?: string | null;
  connections: ExecutorConnection[];
  tools: ExecutorIntegrationTool[];
}

export interface ExecutorPolicy {
  /** Executor ordering within one policy owner, when supplied. */
  position?: string;
  id: string;
  pattern: string;
  action: string;
  owner: string;
}

export type ExecutorInventory =
  | { status: "ready"; integrations: ExecutorIntegration[]; policies: ExecutorPolicy[]; isolation?: "executor"; approvalMode?: "interactive" }
  | { status: "not_configured" }
  | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean };


/** Confirms safe activity candidates against a separately read live catalog. */
export function catalogConfirmedActivities(
  activities: readonly ExecutorRunActivity[],
  inventory: ExecutorInventory
): ExecutorRunActivity[] {
  const available = new Set(inventory.status === "ready" ? inventory.integrations.flatMap(integration =>
    integration.connections.map(connection => `${integration.slug}\0${connection.owner}`)) : []);
  return activities.filter(activity => activity.integration !== undefined && activity.owner !== undefined
    && available.has(`${activity.integration}\0${activity.owner}`));
}

export type ConnectionAudience = { shared: true } | { shared: false; member: string };

/** Turn the browser-selected connection scope into a durable GitHub audience. */
function githubInstallationAudience(
  caller: OrgCaller,
  audience: ConnectionAudience
): GitHubConnectionAudience | null {
  if (
    caller.principalType !== "user"
    || caller.clerkUserId === undefined
  ) return null;
  if (audience.shared) return { owner: "org", clerkUserId: caller.clerkUserId };
  if (audience.member !== memberId(caller)) return null;
  return { owner: "user", clerkUserId: caller.clerkUserId };
}

function executorAudienceForGitHubInstallation(
  installation: GitHubInstallation
): ConnectionAudience | null {
  if (installation.owner === "org") return { shared: true };
  return installation.clerkUserId === null
    ? null
    : { shared: false, member: installation.clerkUserId };
}


/**
 * A chat attempt always asks Executor for the same internal connection name.
 *
 * The alphanumeric suffix keeps private connection ownership readable by
 * `privateConnectionMember`, while the opaque attempt makes a retry after a
 * process crash address the original account instead of choosing account 2.
 */
export function executorKeyAttemptConnectionName(audience: ConnectionAudience, attemptId: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(attemptId)) {
    throw new Error("invalid connection attempt");
  }
  const suffix = BigInt(`0x${attemptId.replaceAll("-", "").slice(0, 12)}`).toString().padStart(15, "0");
  const name = audience.shared ? `account-${suffix}` : `${privateConnectionName(audience.member)}a${suffix}`;
  if (!/^[A-Za-z0-9_.-]{1,64}$/u.test(name)) throw new Error("connection name is too long");
  return name;
}

export type ConnectionRemoved =
  | { status: "removed" }
  | { status: "not_configured" }
  | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean };

/**
 * Reads what this workspace has connected and the rules over it.
 *
 * This is the read behind every "what am I connected to" answer, in the tool and
 * in the console. Executor remains the source for live connections. Puffle's
 * verified ownership record only attributes those live connections to people.
 * Accounts only by default: a caller that needs callable tools and their
 * permissions asks with includeTools:true; others discover a catalog on demand.
 */
export function executorInventory(...args: Parameters<typeof executorInventoryAdapter>): Promise<ExecutorInventory> {
  return connectionOperation(() => executorInventoryAdapter(...args), { phase: "read" });
}

/** Only a hash of caller-visible OAuth app metadata enters the recovery ledger. */
export async function executorOAuthAppRevision(ctx: OrgScopedContext, integration: string): Promise<string> {
  return withOrgScope(ctx, async caller => {
    // No embedded executor means no OAuth apps exist to fence a recovery
    // against: the revision of an empty set is a constant.
    if ((await embeddedExecutorKey(caller)) === null) {
      return createHash("sha256").update("[]").digest("hex");
    }
    return v2OAuthAppRevision(caller, integration);
  });
}

async function executorInventoryAdapter(ctx: OrgScopedContext, options: { includeTools?: boolean } = {}): Promise<ExecutorInventory> {
  return withOrgScope(ctx, async () => {
    const caller = await executorAccessCaller(ctx);
    return inventoryVisibleTo(
      // Tool lists are opt-in: readers that only compare accounts must not pay
      // a runner round trip per connected app.
      (await embeddedExecutorKey(caller)) !== null
        ? await inventoryV2(caller, { includeTools: options.includeTools === true })
        : { status: "not_configured" },
      caller.principalType === "user" ? memberId(caller) : null
    );
  });
}

export function inventoryVisibleTo(inventory: ExecutorInventory, member: string | null): ExecutorInventory {
  if (inventory.status !== "ready") return inventory;
  if (inventory.isolation === "executor") return inventory;
  return {
    ...inventory,
    integrations: inventory.integrations.map((integration) => ({
      ...integration,
      connections: integration.connections.filter((connection) =>
        mayUseConnection(connection.owner, connection.name, member)
      )
    })),
    policies: inventory.policies.filter((policy) => policyVisibleTo(policy.pattern, member))
  };
}

/** Keep another member's private connection name out of the browser inventory. */
function policyVisibleTo(pattern: string, member: string | null): boolean {
  const [integration, owner, connection] = pattern.split(".");
  if (integration === undefined || connection === undefined || connection === "*") return owner !== "user";
  if (owner !== "org" && owner !== "user") return false;
  return mayUseConnection(owner, connection, member);
}

/** Remove one account from its workspace's executor under a verified audience. */
export function removeExecutorConnection(
  ...args: [OrgScopedContext, string, string, ConnectionAudience]
): Promise<ConnectionRemoved> {
  return connectionOperation(async () => {
    const [ctx, integration, name, audience] = args;
    return withOrgScope(ctx, async (caller) =>
      (await embeddedExecutorKey(caller)) !== null
        ? integration === "github" ? removeEmbeddedGitHubConnection(caller, name, audience) : removeV2Connection(caller, integration, name, audience)
        : { status: "not_configured" }
    );
  }, { phase: "write" });
}

const TOOL_PATH = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u;

export type ExecutorIntegrationToolsResult =
  | { status: "ready"; tools: ExecutorIntegrationTool[]; verifiedAccountId?: string; targetResources?: string[] }
  | { status: "not_configured" }
  | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean };

export interface ExecutorIntegrationToolsContract {
  owner: "org" | "user";
  connection: string;
  tool?: string;
  /** Include selected-account readiness proof for unattended startup. */
  verifyAccount?: boolean;
}

/** Read one connector's live tools on demand so the whole inventory stays bounded. */
export function executorIntegrationTools(
  ...args: [OrgScopedContext, string, ExecutorIntegrationToolsContract?]
): Promise<ExecutorIntegrationToolsResult> {
  return connectionOperation(async () => {
    const [ctx, integration, contract] = args;
    return withOrgScope(ctx, async () => {
      const caller = await executorAccessCaller(ctx);
      if ((await embeddedExecutorKey(caller)) === null) return { status: "not_configured" };
      await refreshGitHubCatalogConnection(caller, integration);
      return integrationToolsV2(caller, integration, contract);
    });
  }, { phase: "read" });
}

/** Renew only the selected GitHub catalog before reading its tools. */
async function refreshGitHubCatalogConnection(caller: OrgCaller, integration: string): Promise<void> {
  if (integration !== "github") return;
  await refreshGitHubExecutorConnection(caller).catch(() => {
    console.error("github catalog token refresh failed", { orgId: caller.orgId });
  });
}

/** Verify a selected account and one task tool without invoking the provider. */
export function verifyExecutorConnectionTool(
  ...args: [OrgScopedContext, string, string, string]
): Promise<
  | { status: "unavailable" | "setup_incomplete" }
  | { status: "tools_ready"; tool: string; accountId: string }
  | { status: "blocked" }
  | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean }
> {
  return connectionOperation(async () => {
    const [ctx, integration, accountId, tool] = args;
    return withOrgScope(ctx, async (caller) => {
      if ((await embeddedExecutorKey(caller)) === null) return { status: "unavailable" as const };
      await refreshGitHubCatalogConnection(caller, integration);
      return verifyV2ConnectionTool(caller, integration, accountId, tool);
    });
  }, { phase: "read" });
}

export function executorToolArgumentsFit(tool: ExecutorIntegrationTool, value: unknown): boolean {
  return executorSchemaArgumentsFit(tool.inputSchema, value);
}

const CATALOG_SAMPLE_FIELDS = new Set(["default", "example", "examples"]);
const CATALOG_CREDENTIAL_VALUE_FIELDS = new Set(["const", "enum"]);
const CATALOG_SCHEMA_TYPE_VALUES = new Set(["null", "boolean", "object", "array", "number", "string", "integer"]);
const CATALOG_SCHEMA_FIELDS = new Set([
  "$anchor", "$comment", "$defs", "$dynamicAnchor", "$dynamicRef", "$id", "$ref", "$schema", "$vocabulary",
  "additionalItems", "additionalProperties", "allOf", "anyOf", "contains", "contentEncoding", "contentMediaType",
  "dependentRequired", "dependentSchemas", "deprecated", "description", "else", "enum", "exclusiveMaximum",
  "exclusiveMinimum", "examples", "format", "if", "items", "maxContains", "maximum", "maxItems", "maxLength",
  "maxProperties", "minContains", "minimum", "minItems", "minLength", "minProperties", "multipleOf", "not",
  "oneOf", "pattern", "patternProperties", "prefixItems", "properties", "propertyNames", "readOnly", "required",
  "then", "title", "type", "unevaluatedItems", "unevaluatedProperties", "uniqueItems", "writeOnly"
]);

function modelSafeCatalogValue(
  value: unknown,
  field?: string,
  credentialContext = false,
  depth = 0,
  structuralSchemaName = false,
  stringLimit = 2_000
): unknown {
  if (depth > 24) return null;
  const sensitiveField = field !== undefined && namesACredential(field);
  const insideCredential = credentialContext || sensitiveField;
  if (sensitiveField && !structuralSchemaName) return "[redacted]";
  if (credentialContext && field !== undefined && !structuralSchemaName && !CATALOG_SCHEMA_FIELDS.has(field)) {
    return "[redacted]";
  }
  if (field !== undefined && (CATALOG_SAMPLE_FIELDS.has(field)
    || insideCredential && CATALOG_CREDENTIAL_VALUE_FIELDS.has(field))) return "[redacted]";
  if (insideCredential && typeof value === "string" && !CATALOG_SCHEMA_TYPE_VALUES.has(value)) return "[redacted]";
  if (typeof value === "string") return withoutNamedCredentials(value).slice(0, stringLimit);
  if (Array.isArray(value)) return value.slice(0, 500)
    .map(item => modelSafeCatalogValue(item, undefined, insideCredential, depth + 1, false, stringLimit));
  if (value !== null && typeof value === "object") {
    const containsSchemaNames = field === "properties" || field === "patternProperties"
      || field === "$defs" || field === "definitions";
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 1_000)
      .map(([name, item]) => [name, modelSafeCatalogValue(item, name, insideCredential, depth + 1, containsSchemaNames, stringLimit)]));
  }
  return value;
}

// Provider docs put argument formats, pagination and caveats after the first
// sentence, so the model needs the whole description, bounded only against abuse.
const MAX_MODEL_TOOL_DESCRIPTION_CHARACTERS = 16_000;

/** Scrubs a bounded window, so a connector's oversized description costs nothing extra. */
function modelSafeToolDescription(description: string): string {
  return withoutNamedCredentials(description.slice(0, MAX_MODEL_TOOL_DESCRIPTION_CHARACTERS * 2))
    .slice(0, MAX_MODEL_TOOL_DESCRIPTION_CHARACTERS);
}

/** Removes credential-shaped catalog metadata before it can enter model context. */
export function modelSafeExecutorTool(tool: ExecutorIntegrationTool): ExecutorIntegrationTool {
  return {
    ...tool,
    description: tool.description === null ? null : modelSafeToolDescription(tool.description),
    inputSchema: modelSafeCatalogValue(tool.inputSchema)
  };
}

/** A single selected contract retains command grammar while applying the same credential filters. */
export function modelSafeExecutorContract(tool: ExecutorIntegrationTool): ExecutorIntegrationTool {
  return { ...tool,
    description: tool.description === null ? null : modelSafeToolDescription(tool.description),
    inputSchema: modelSafeCatalogValue(tool.inputSchema, undefined, false, 0, false, 12_000)
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** What a person may say about one rule, in their words rather than executor's. */
export type RuleChoice = "always" | "ask" | "never";

const RULE_ACTIONS: Record<RuleChoice, string> = {
  always: "approve",
  ask: "require_approval",
  never: "block"
};

export type RuleResult = { status: "saved"; effective?: EmbeddedRuleChoice } | { status: "not_configured" } | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean };

/** Whether a tool rule targets shared workspace accounts or this member's own accounts. */
export type ConnectionPermissionScope = "workspace" | "personal";

/**
 * Creates or changes one connector-tool rule without accepting a policy pattern
 * from the browser. The verified caller selects the scope; an organization rule
 * targets only shared connections.
 */
export async function setExecutorToolRule(
  ctx: OrgScopedContext,
  integration: string,
  tool: string,
  scope: ConnectionPermissionScope,
  choice: RuleChoice
): Promise<RuleResult> {
  if (
    integration === RESERVED_INTEGRATION ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(integration) ||
    tool.length > 256 ||
    !TOOL_PATH.test(tool)
  ) {
    return { status: "failed", message: "that connector tool is not valid." };
  }
  return withOrgScope(ctx, async (caller) => {
    if ((await embeddedExecutorKey(caller)) === null) return { status: "not_configured" };
    // The embedded Executor keeps its rules in this tenant's own table.
    // Workspace rules are admin territory; a member's own-account rules are
    // theirs to set, though a workspace block still wins at call time.
    const embeddedChoice: EmbeddedRuleChoice = choice === "always" ? "allow" : choice === "never" ? "block" : "ask";
    if (scope === "workspace") {
      if (!canManageWorkspaceConfig(caller)) {
        return { status: "failed", message: "only an administrator can change a workspace rule." };
      }
      await writeEmbeddedRule(
        caller.orgId,
        { connector: integration, tool, scope: "org", choice: embeddedChoice },
        caller.principalId
      );
      return { status: "saved", ...await effectiveRuleAfterSave(caller, integration, tool, "org", embeddedChoice) };
    }
    if (caller.principalType !== "user") {
      return { status: "failed", message: "a personal rule needs a signed-in member." };
    }
    await writeEmbeddedRule(
      caller.orgId,
      { connector: integration, tool, scope: "user", memberKey: connectionMemberId(memberId(caller)), choice: embeddedChoice },
      caller.principalId
    );
    return { status: "saved", ...await effectiveRuleAfterSave(caller, integration, tool, "user", embeddedChoice) };
  });
}

/**
 * Allows the query that was just blocked on one connector tool, once, without
 * changing its rule (Allow once on the blocked-tool question). The same
 * caller may allow it only where they could save Always allow. It covers that
 * query in this chat on the account it was blocked on, every call of the tool
 * in it and any retry of it, until it finishes; a different query asks again.
 * A personal Allow once under a workspace block is not made, so the model is
 * not sent back into it; the full check, with the call's live profile, happens
 * when the query runs.
 */
export async function allowExecutorToolOnce(
  ctx: OrgScopedContext,
  integration: string,
  tool: string,
  scope: ConnectionPermissionScope
): Promise<RuleResult> {
  if (
    integration === RESERVED_INTEGRATION ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(integration) ||
    tool.length > 256 ||
    !TOOL_PATH.test(tool)
  ) {
    return { status: "failed", message: "that connector tool is not valid." };
  }
  return withOrgScope(ctx, async (caller) => {
    if ((await embeddedExecutorKey(caller)) === null) return { status: "not_configured" };
    if (scope === "workspace" && !canManageWorkspaceConfig(caller)) {
      return { status: "failed", message: "only an administrator can allow a blocked workspace tool." };
    }
    if (caller.principalType !== "user" || !ctx.session.id) {
      return { status: "failed", message: "allowing a tool once needs a signed-in member in a chat." };
    }
    const owner = scope === "workspace" ? "org" : "user";
    if (owner === "user") {
      const workspaceBlocks = await embeddedWorkspaceBlocks(caller.orgId, integration, tool).catch(() => undefined);
      if (workspaceBlocks === undefined) return { status: "failed", message: "the saved permissions could not be read, so nothing was allowed." };
      if (workspaceBlocks) return { status: "saved", effective: "block" };
    }
    const granted = await grantEmbeddedOnce(caller.orgId, { connector: integration, tool, scope: owner,
      memberKey: connectionMemberId(memberId(caller)), sessionId: ctx.session.id });
    return granted ? { status: "saved" }
      : { status: "failed", message: "no blocked call of that tool is waiting in this chat, so nothing was allowed." };
  });
}

/**
 * The rule a call will meet after a save, reported only when it is not the one
 * just saved: a personal rule cannot loosen a workspace one. Unreadable means
 * unknown, never allowed.
 */
async function effectiveRuleAfterSave(caller: OrgCaller, connector: string, tool: string, scope: "org" | "user", saved: EmbeddedRuleChoice): Promise<{ effective?: EmbeddedRuleChoice }> {
  const effective = await embeddedRuleDecision(caller.orgId, { connector, tool, scope }, caller).catch(() => undefined);
  return effective === undefined || effective === saved ? {} : { effective };
}

/** One thing a person types into Puffle's own form to connect a service. */
export interface KeyField {
  /** The variable executor's template fills, which is what the value is posted under. */
  name: string;
  /** What the field is called on the form: "api key", "account id". */
  label: string;
  /** A client id is not secret, while keys and client secrets are. */
  secret?: boolean;
  /** A short trusted list for non-secret choices such as a hosted region. */
  options?: { value: string; label: string }[];
  /** The choice shown before a person changes it. */
  defaultValue?: string;
}

/** How connecting one service went, in the terms the console shows a person. */
export type ConnectStart = (
  | { status: "connected"; account: string | null }
  | { status: "sign_in"; url: string; connectionState?: string }
  /** No sign-in, but a key would do it, and it is typed into Puffle's own form. */
  | { status: "needs_key"; fields: KeyField[]; name: string; method?: string }
  /** OAuth needs this workspace's provider app before provider sign-in can start. */
  | { status: "needs_oauth_app"; fields: KeyField[]; runtimeEndpointHash?: string; runtimeDefinitionHash?: string; attemptedRoute?: { route: "mcp" | "api"; endpoint: string } }
  /** Nothing to click: puffle has to work this one out in a conversation. */
  | { status: "unsupported" }
  | { status: "not_configured" }
  | { status: "failed"; message: string; retryable?: boolean; failure?: ConnectionFailure }
) & { runtimeEndpointHash?: string; runtimeDefinitionHash?: string; attemptedRoute?: { route: "mcp" | "api"; endpoint: string } };

/** Finish only a previously started connection, using its verified owner's scope. */
export function finishExecutorConnectionSetup(ctx: OrgScopedContext, integration: string, name: string, audience: ConnectionAudience): Promise<KeySaved> {
  return connectionOperation(() => withOrgScope(ctx, async caller =>
    (await embeddedExecutorKey(caller)) !== null
      ? finishV2ConnectionSetup(caller, integration, name, audience)
      : { status: "not_configured" as const }
  ), { phase: "write" });
}

/**
 * Starts connecting one service, and hands back either the provider's own
 * sign-in or the fields Puffle's own form should ask for.
 *
 * This is what makes connecting a button rather than a conversation. The
 * embedded executor resolves the catalog entry and auth method; the sign-in url
 * it returns has already been checked to be a public https page before it is
 * handed to anybody.
 */
export function startExecutorConnect(
  ...args: [OrgScopedContext, string, {
    githubAuthorizationOrigin?: string;
    githubInstallationId?: string;
    connectionName?: string;
    oauthCallbackOrigin?: string;
    authentication?: "api_key";
    manualOAuthClient?: { slug: string; revision: number };
  }?, ConnectionAudience?]
): Promise<ConnectStart> {
  return connectionOperation(async () => {
    const [ctx, integration, options, audience] = args;
    if (integration === "vercel-api") {
      const blocked = await rejectNewVercelTokenConnection(ctx, audience ?? { shared: true }, options?.connectionName);
      if (blocked) return blocked;
    }
    const embedded = await withOrgScope(ctx, async caller =>
      (await embeddedExecutorKey(caller)) !== null
        ? integration === "github"
          ? startEmbeddedGitHubConnect(caller, options ?? {}, audience ?? { shared: true })
          : startV2Connect(caller, integration, options ?? {}, audience ?? { shared: true })
        : null);
    // Connection memory is seeded once an account is saved, not when a sign-in
    // or key form is only offered and may be abandoned.
    return embedded ?? { status: "not_configured" };
  }, { phase: "write" });
}

async function seedWorkspaceConnectionMemory(orgId: string, integration: string): Promise<void> {
  try {
    await ensureConnectionPackage(orgId, integration);
  } catch (cause) {
    // The connector may already be externally committed. Do not invite a
    // duplicate setup attempt because its local memory scaffold needs repair.
    console.error("connector memory package could not be seeded", {
      orgId,
      integration,
      cause: cause instanceof Error ? cause.message : String(cause)
    });
  }
}

/**
 * Stores a provider OAuth app for this workspace, then starts the normal
 * provider sign-in. The secret crosses only this trusted process and the
 * tenant's own encrypted store; it is never included in a setup program.
 */
export function saveExecutorOAuthApp(
  ...args: [OrgScopedContext, string, { clientId: string; clientSecret: string }, {
    oauthCallbackOrigin?: string;
    connectionName?: string;
  }?, ConnectionAudience?]
): Promise<ConnectStart> {
  return connectionOperation(async () => {
    const [ctx, integration, credentials, options, audience] = args;
    const embedded = await withOrgScope(ctx, async caller =>
      (await embeddedExecutorKey(caller)) !== null
        ? saveV2OAuthApp(caller, integration, credentials, options ?? {}, audience ?? { shared: true })
        : null);
    return embedded ?? { status: "not_configured" as const };
  }, { phase: "write" });
}

export type ExecutorOAuthComplete =
  /** `scope` and `accountId` (owner.name) name the account saved, when the flow knows them. */
  | { status: "connected"; integration: string; account: string | null; scope?: "workspace" | "personal"; accountId?: string }
  | { status: "invalid_state" }
  | { status: "failed"; message?: string; failure?: ConnectionFailure; retryable?: boolean };

/** Finish a provider callback without ever sending the browser to executor. */
export function finishExecutorOAuthConnect(...args: Parameters<typeof finishExecutorOAuthConnectAdapter>): Promise<ExecutorOAuthComplete> {
  return connectionOperation(() => finishExecutorOAuthConnectAdapter(...args), { phase: "write" });
}

async function finishExecutorOAuthConnectAdapter(
  ctx: OrgScopedContext,
  input: {
    state: string | null;
    code: string | null;
    error: string | null;
    callbackDomain: string | null;
    issuer?: string | null;
    composioStatus?: string | null;
    connectedAccountId?: string | null;
  }
): Promise<ExecutorOAuthComplete> {
  return withOrgScope(ctx, async (caller) => {
    if (caller.principalType !== "user" || caller.clerkUserId === undefined) return { status: "invalid_state" };
    const pending = await executorOAuthState(caller.orgId, caller.clerkUserId, input.state);
    // States recorded for a backend that no longer exists can only be invalid;
    // they are never completed through a different executor.
    if (pending === null) return { status: "invalid_state" };
    if (pending.bindingId === "executor-v2-composio") return finishV2ComposioConnect(caller, input);
    if (pending.bindingId !== "executor-v2" && !pending.bindingId?.startsWith("executor-v2:")) {
      return { status: "invalid_state" };
    }
    return finishV2OAuthConnect(caller, input);
  });
}

/** How a saved key went, in the terms the console shows a person. */
/** What a saved key proves. Verified means the provider accepted these
 * credentials where it refuses requests without them; unverified means only
 * that the key is stored, and the first real call is the check. */
export type KeySetupVerification = "authentication_verified" | "unverified";

export type KeySaved =
  | { status: "connected"; account: string | null; verification?: KeySetupVerification }
  | { status: "rejected"; message: string; failure?: ConnectionFailure }
  | { status: "not_configured" }
  | { status: "failed"; message: string; failure?: ConnectionFailure; retryable?: boolean }
  | { status: "outcome_unknown"; message: string; failure?: ConnectionFailure };

export interface ExecutorKeySaveOptions {
  /** Stable name chosen from a durable chat attempt. Plugins may omit it. */
  connectionName?: string;
  connectionIdentity?: string;
  /** Replace the selected Plugins account instead of treating a durable retry as complete. */
  replaceExisting?: boolean;
  /** Stable provider mutation identity. Executor versions that support it deduplicate the request. */
  idempotencyKey?: string;
  /** Called after safe validation and immediately before the external write. */
  onPrepared?: () => Promise<void>;
  /** The provider auth method the offered credential form was built for, echoed back by the card. */
  method?: string;
}

/**
 * Saves the key a person typed into Puffle's own form as a connection.
 *
 * The value arrives from the console over an authenticated request and goes
 * straight from this trusted runtime to the workspace's executor HTTP API.
 * The setup program sees only field names and connection metadata, never the
 * value. Nothing about it is returned, recorded or logged, and it never touches
 * the model, the sandbox, or the ledger.
 *
 * A newly connected service is guarded straight away, the same as one connected
 * in a conversation, so its destructive half waits for a person from the moment
 * it exists.
 */

export function saveExecutorKey(
  ...args: [OrgScopedContext, string, Record<string, string>, ConnectionAudience?, ExecutorKeySaveOptions?]
): Promise<KeySaved> {
  return connectionOperation(async () => {
    const [ctx, integration, values, audience, options] = args;
    if (integration === "vercel-api") {
      const blocked = await rejectNewVercelTokenConnection(ctx, audience ?? { shared: true }, options?.connectionName);
      if (blocked) return blocked;
    }
    const embedded = await withOrgScope(ctx, async caller =>
      (await embeddedExecutorKey(caller)) !== null
        ? integration === "github"
          ? connectionFailed(connectionFailure("request_rejected"), "Connect GitHub through its installation screen.")
          : saveV2Key(caller, integration, values, audience ?? { shared: true }, {
            ...(options?.connectionName === undefined ? {} : { connectionName: options.connectionName }),
            ...(options?.connectionIdentity === undefined ? {} : { connectionIdentity: options.connectionIdentity }),
            ...(options?.replaceExisting === undefined ? {} : { replaceExisting: options.replaceExisting }),
            ...(options?.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
            ...(options?.method === undefined ? {} : { method: options.method }),
            ...(options?.onPrepared === undefined ? {} : { onPrepared: options.onPrepared }),
            langfuse: typeof values?.region === "string" ? values.region : undefined,
          })
        : null);
    const result = embedded ?? { status: "not_configured" as const };
    if (result.status === "connected" && (audience?.shared ?? true)) {
      await withOrgScope(ctx, caller => seedWorkspaceConnectionMemory(caller.orgId, integration));
    }
    return result;
  }, { phase: "write" });
}

/** Token renewal requires an exact saved account in the verified caller's audience. */
async function rejectNewVercelTokenConnection(
  ctx: OrgScopedContext,
  audience: ConnectionAudience,
  connectionName: string | undefined
): Promise<ReturnType<typeof connectionFailed> | null> {
  const allowed = await withOrgScope(ctx, async caller =>
    audience.shared || (caller.principalType === "user" && audience.member === memberId(caller)));
  if (!allowed) {
    return connectionFailed(connectionFailure("workspace_permission_denied"), "a personal connection needs its verified workspace member.");
  }
  if (connectionName === undefined) {
    return connectionFailed(connectionFailure("request_rejected"),
      "New Vercel accounts use Vercel sign-in. Select a saved token account to renew it.");
  }
  const inventory = await executorInventory(ctx, { includeTools: false });
  if (inventory.status !== "ready") {
    return connectionFailed(connectionFailure("executor_unavailable"), "Saved accounts could not be checked. Try again.");
  }
  return hasSavedVercelTokenConnection(inventory, audience, connectionName)
    ? null
    : connectionFailed(connectionFailure("request_rejected"),
      "New Vercel accounts use Vercel sign-in. Select a saved token account to renew it.");
}

export function hasSavedVercelTokenConnection(
  inventory: ExecutorInventory,
  audience: ConnectionAudience,
  connectionName: string
): boolean {
  if (inventory.status !== "ready") return false;
  return inventory.integrations.find(entry => entry.slug === "vercel-api")?.connections.some(connection =>
    connection.owner === (audience.shared ? "org" : "user") && connection.name === connectionName
    && (audience.shared || connection.member === connectionMemberId(audience.member))) ?? false;
}

interface GitHubSyncCacheEntry { until: number }

const githubSyncCache = new Map<string, GitHubSyncCacheEntry>();

type GitHubConnectionLeaseGuard = () => Promise<void>;

const GITHUB_CONNECTION_LEASE_MS = 5 * 60_000;
const GITHUB_CONNECTION_LEASE_RENEW_MS = 30_000;
const GITHUB_CONNECTION_LEASE_WAIT_MS = 60_000;

async function claimGitHubConnectionLease(orgId: string, token: string): Promise<boolean> {
  const rows = await query<{ lease_token: string }>(
    `INSERT INTO github_connection_leases (org_id, lease_token, lease_until)
     VALUES ($1, $2, now() + ($3 * interval '1 millisecond'))
     ON CONFLICT (org_id) DO UPDATE SET
       lease_token=EXCLUDED.lease_token,
       lease_until=EXCLUDED.lease_until,
       updated_at=now()
     WHERE github_connection_leases.lease_until <= now()
     RETURNING lease_token`,
    [orgId, token, GITHUB_CONNECTION_LEASE_MS]
  );
  return rows[0]?.lease_token === token;
}

async function waitForGitHubConnectionLease(orgId: string, token: string): Promise<void> {
  const deadline = Date.now() + GITHUB_CONNECTION_LEASE_WAIT_MS;
  while (!await claimGitHubConnectionLease(orgId, token)) {
    if (Date.now() >= deadline) throw new Error("GitHub connection update is already in progress.");
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
}

async function renewGitHubConnectionLease(orgId: string, token: string): Promise<boolean> {
  const rows = await query<{ lease_token: string }>(
    `UPDATE github_connection_leases
        SET lease_until=now() + ($3 * interval '1 millisecond'), updated_at=now()
      WHERE org_id=$1 AND lease_token=$2 AND lease_until > now()
      RETURNING lease_token`,
    [orgId, token, GITHUB_CONNECTION_LEASE_MS]
  );
  return rows[0]?.lease_token === token;
}

/**
 * Keep GitHub's database row and Executor credential moving as one unit across
 * application instances. The short database calls claim and renew a lease, but
 * no database connection remains checked out while Executor or GitHub answers.
 */
async function withGitHubConnectionLock<T>(
  caller: OrgCaller,
  work: (assertLease: GitHubConnectionLeaseGuard) => Promise<T>
): Promise<T> {
  const token = randomUUID();
  await waitForGitHubConnectionLease(caller.orgId, token);
  return withClaimedGitHubConnectionLease(caller, token, work);
}

async function withGitHubConnectionLockIfFree<T>(
  caller: OrgCaller,
  work: (assertLease: GitHubConnectionLeaseGuard) => Promise<T>
): Promise<T | null> {
  const token = randomUUID();
  if (!await claimGitHubConnectionLease(caller.orgId, token)) return null;
  return withClaimedGitHubConnectionLease(caller, token, work);
}

async function withClaimedGitHubConnectionLease<T>(
  caller: OrgCaller,
  token: string,
  work: (assertLease: GitHubConnectionLeaseGuard) => Promise<T>
): Promise<T> {
  let leaseLost = false;
  const assertLease: GitHubConnectionLeaseGuard = async () => {
    if (leaseLost) throw new Error("GitHub connection update lost its lease.");
    try {
      if (await renewGitHubConnectionLease(caller.orgId, token)) return;
    } catch {
      leaseLost = true;
      throw new Error("GitHub connection update could not renew its lease.");
    }
    leaseLost = true;
    throw new Error("GitHub connection update lost its lease.");
  };
  const renewal = setInterval(() => {
    void renewGitHubConnectionLease(caller.orgId, token)
      .then((renewed) => { if (!renewed) leaseLost = true; })
      .catch(() => { leaseLost = true; });
  }, GITHUB_CONNECTION_LEASE_RENEW_MS);
  renewal.unref();
  try {
    return await work(assertLease);
  } finally {
    clearInterval(renewal);
    await query(
      "DELETE FROM github_connection_leases WHERE org_id=$1 AND lease_token=$2",
      [caller.orgId, token]
    ).catch(() => undefined);
  }
}

function githubSyncCacheKey(orgId: string, installationId: string, audience: ConnectionAudience): string {
  return audience.shared
    ? `${orgId}:${installationId}:org`
    : `${orgId}:${installationId}:user:${audience.member}`;
}

async function syncGitHubExecutorConnection(
  caller: OrgCaller,
  input: { installationId: string; token: string; expiresAt: number; accountLabel: string | null },
  audience: ConnectionAudience,
  assertLease: GitHubConnectionLeaseGuard,
  requireExisting = false
): Promise<KeySaved> {
  if ((await embeddedExecutorKey(caller)) === null) {
    return { status: "failed", message: "the executor could not save the GitHub connection." };
  }
  const saved = await saveGitHubV2Installation(caller, input, audience, githubExecutorConnectionName(input.installationId, audience), assertLease, requireExisting);
  if (saved.status === "connected") githubSyncCache.set(githubSyncCacheKey(caller.orgId, input.installationId, audience), { until: input.expiresAt - 60_000 });
  return saved;
}

async function refreshGitHubExecutorConnection(caller: OrgCaller, skipBusy = false): Promise<boolean> {
  // A run must not wait on the connection lease unless this workspace has a
  // connected GitHub installation the caller can see that is worth refreshing.
  const member = caller.principalType === "user" ? caller.clerkUserId ?? null : null;
  const refreshable = (await githubInstallations(caller.orgId)).some(installation => {
    if (installation.status !== "connected" || !githubInstallationVisibleTo(installation, member)) return false;
    const audience = executorAudienceForGitHubInstallation(installation);
    if (audience === null) return false;
    const cached = githubSyncCache.get(githubSyncCacheKey(caller.orgId, installation.installationId, audience));
    return cached === undefined || cached.until <= Date.now();
  });
  if (!refreshable) return false;
  if (skipBusy) return (await withGitHubConnectionLockIfFree(caller, (assertLease) =>
    refreshGitHubExecutorConnectionWhileLocked(caller, assertLease))) ?? false;
  return withGitHubConnectionLock(caller, (assertLease) =>
    refreshGitHubExecutorConnectionWhileLocked(caller, assertLease)
  );
}

async function forgetMissingGitHubExecutorConnection(
  caller: OrgCaller,
  installation: GitHubInstallation,
  audience: ConnectionAudience,
  assertLease: GitHubConnectionLeaseGuard
): Promise<void> {
  await assertLease();
  await deleteGitHubInstallation(caller.orgId, installation.installationId);
  const owner = audience.shared ? "org" : "user";
  await assertLease();
  await forgetExecutorConnectionOwner(caller.orgId, "github", owner, githubExecutorConnectionName(installation.installationId, audience)).catch(() => undefined);
  githubSyncCache.delete(githubSyncCacheKey(caller.orgId, installation.installationId, audience));
}

/** Refresh only credentials whose exact connection still exists on the embedded executor. */
async function refreshGitHubExecutorConnectionWhileLocked(
  caller: OrgCaller,
  assertLease: GitHubConnectionLeaseGuard
): Promise<boolean> {
  if ((await embeddedExecutorKey(caller)) === null) return false;
  return withEmbeddedExecutorWriterAdmission(caller, () =>
    refreshGitHubExecutorConnectionUnderAdmission(caller, assertLease));
}

async function refreshGitHubExecutorConnectionUnderAdmission(
  caller: OrgCaller,
  assertLease: GitHubConnectionLeaseGuard
): Promise<boolean> {
  const installations = await githubInstallations(caller.orgId);
  const member = caller.principalType === "user" ? caller.clerkUserId ?? null : null;
  let metadataRemoved = false;
  await refreshGitHubInstallationsIndependently(
    installations.filter((installation) =>
      installation.status === "connected" && githubInstallationVisibleTo(installation, member)
    ),
    async (installation) => {
      const audience = executorAudienceForGitHubInstallation(installation);
      if (audience === null) throw new Error("GitHub installation has no private owner.");
      const cacheKey = githubSyncCacheKey(caller.orgId, installation.installationId, audience);
      const cached = githubSyncCache.get(cacheKey);
      if (cached !== undefined && cached.until > Date.now()) return;
      const connectionName = githubExecutorConnectionName(installation.installationId, audience);
      if (!await githubV2ConnectionLive(caller, audience, connectionName)) {
        await forgetMissingGitHubExecutorConnection(caller, installation, audience, assertLease);
        metadataRemoved = true;
        return;
      }
      let token: Awaited<ReturnType<typeof githubInstallationToken>>;
      try {
        token = await githubInstallationToken(installation.installationId, { forceRefresh: true });
      } catch (cause) {
        if (!githubInstallationUnavailable(cause)) throw cause;
        // Keep the provider metadata when GitHub is temporarily unavailable,
        // so a later refresh can retry instead of leaving an orphan forever.
        await removeGitHubExecutorConnection(caller, installation, assertLease);
        await forgetMissingGitHubExecutorConnection(caller, installation, audience, assertLease);
        metadataRemoved = true;
        return;
      }
      // Token retrieval is a remote call. Recheck after it so a connection
      // removed while GitHub was answering is not recreated by the write below.
      if (!await githubV2ConnectionLive(caller, audience, connectionName)) {
        await forgetMissingGitHubExecutorConnection(caller, installation, audience, assertLease);
        metadataRemoved = true;
        return;
      }
      const saved = await syncGitHubExecutorConnection(caller, {
        installationId: installation.installationId,
        token: token.token,
        expiresAt: token.expiresAt,
        accountLabel: token.accountLabel ?? installation.accountLabel
      }, audience, assertLease, true);
      if (saved.status !== "connected") throw new Error("GitHub connection refresh failed.");
    },
    (installation, cause) => {
      console.error("github executor installation refresh failed", {
        orgId: caller.orgId,
        installationId: installation.installationId,
        code: classifyConnectionError(cause, { phase: "write" }).code
      });
    }
  );
  return metadataRemoved;
}

async function removeGitHubExecutorConnection(
  caller: OrgCaller,
  installation: GitHubInstallation,
  assertLease: GitHubConnectionLeaseGuard
): Promise<void> {
  const audience = executorAudienceForGitHubInstallation(installation);
  if (audience === null) return;
  await removeGitHubExecutorAudienceConnection(caller, installation.installationId, audience, assertLease);
}

async function removeGitHubExecutorAudienceConnection(
  caller: OrgCaller,
  installationId: string,
  audience: ConnectionAudience,
  assertLease: GitHubConnectionLeaseGuard
): Promise<void> {
  const owner = audience.shared ? "org" : "user";
  const name = githubExecutorConnectionName(installationId, audience);
  await removeGitHubExecutorConnectionByName(caller, name, owner, assertLease);
  await assertLease();
  await forgetExecutorConnectionOwner(caller.orgId, "github", owner, name).catch(() => undefined);
  githubSyncCache.delete(githubSyncCacheKey(caller.orgId, installationId, audience));
}

/** The workspace connection name written before Executor-safe canonical names. */
function legacyGitHubWorkspaceConnectionName(installationId: string): string {
  return `installation-${installationId.slice(-51)}`;
}

/** The personal GitHub name used before names became normalization-safe. */
function legacyGitHubPersonalConnectionName(installationId: string, member: string): string {
  const oldMember = /^[A-Za-z0-9_-]{1,40}$/u.test(member) && !/-\d+$/u.test(member)
    ? member
    : createHash("sha256").update(member).digest("hex").slice(0, 24);
  return `member-${oldMember}-${githubPersonalNameTail(installationId)}`;
}

/** Match the identifier form Executor used when it canonicalized old names. */
function canonicalExecutorName(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/u)
    .filter((part) => part.length > 0)
    .map((part, index) => {
      const lower = part.toLowerCase();
      return index === 0 ? lower : lower[0]?.toUpperCase() + lower.slice(1);
    })
    .join("");
}

/** Every name a durable GitHub installation may still be stored under. */
function githubExecutorConnectionNames(
  installationId: string,
  audience: ConnectionAudience
): string[] {
  return audience.shared
    ? [
        githubExecutorConnectionName(installationId, audience),
        legacyGitHubWorkspaceConnectionName(installationId)
      ]
    : [
        githubExecutorConnectionName(installationId, audience),
        canonicalExecutorName(legacyGitHubPersonalConnectionName(installationId, audience.member))
      ];
}

async function removeGitHubExecutorConnectionByName(
  caller: OrgCaller,
  name: string,
  owner: "org" | "user",
  assertLease: GitHubConnectionLeaseGuard
): Promise<void> {
  if ((await embeddedExecutorKey(caller)) === null) return;
  const audience = owner === "org" ? { shared: true } as const : { shared: false, member: memberId(caller) } as const;
  await assertLease();
  const removed = await removeV2Connection(caller, "github", name, audience);
  if (removed.status !== "removed") throw new Error("GitHub executor connection could not be removed.");
}

export interface ExecutorConnectionState {
  inventory: ExecutorInventory;
  github: GitHubConnectionSummary | null;
}

function storedGitHubConnectionSummary(
  installations: readonly GitHubInstallation[],
  inventory: ExecutorInventory,
  member: string | null
): GitHubConnectionSummary | null {
  if (inventory.status !== "ready") return null;
  const liveConnections = inventory.integrations
    .find((integration) => integration.slug === "github")
    ?.connections ?? [];
  const accounts = installations.flatMap((installation) => {
    if (
      installation.status !== "connected"
      || installation.repositoryCount === null
      || !githubInstallationVisibleTo(installation, member)
    ) return [];
    const audience = executorAudienceForGitHubInstallation(installation);
    if (audience === null) return [];
    const owner = audience.shared ? "org" : "user";
    const names = githubExecutorConnectionNames(installation.installationId, audience);
    const live = liveConnections.some((connection) =>
      connection.invocationEnabled !== false && connection.owner === owner && names.includes(connection.name)
    );
    if (!live) return [];
    return [{
      installationId: installation.installationId,
      owner: installation.owner,
      member: installation.owner === "org" ? null : installation.clerkUserId,
      accountLabel: installation.accountLabel,
      repositoryCount: installation.repositoryCount,
      managementUrl: installation.managementUrl
    }];
  });
  return accounts.length === 0
    ? null
    : { accounts, repositoryCount: accounts.reduce((total, account) => total + account.repositoryCount, 0) };
}


/**
 * Read connections from the embedded executor, then add stored metadata only to
 * its live GitHub rows. This route is deliberately read-only. Provider refresh
 * and cleanup perform network writes elsewhere, so opening Plugins never holds
 * a database transaction while waiting on Executor or GitHub.
 */
export async function executorConnectionState(
  ctx: OrgScopedContext,
  options: { summary?: boolean } = {}
): Promise<ExecutorConnectionState> {
  return withOrgScope(ctx, async (caller) => {
    // Installation metadata does not depend on the inventory, so it loads alongside it.
    const installationsRead = githubInstallations(caller.orgId);
    installationsRead.catch(() => undefined);
    // The key is read beside the inventory's own records rather than before them;
    // a workspace without one answers not configured either way.
    const inventory = options.summary
      ? inventoryVisibleTo(await inventoryV2(caller, { includeTools: false, credentialKey: embeddedExecutorKey(caller) }), caller.principalType === "user" ? memberId(caller) : null)
      : await executorInventory(ctx, { includeTools: false });
    if (inventory.status !== "ready") return { inventory, github: null };
    try {
      const installations = await installationsRead;
      const github = storedGitHubConnectionSummary(installations, inventory, caller.principalType === "user" ? caller.clerkUserId ?? null : null);
      return { inventory: withGitHubConnectionMetadata(inventory, github), github };
    } catch (cause) {
      console.error("github connection metadata lookup failed", { orgId: caller.orgId, code: classifyConnectionError(cause, { phase: "read" }).code });
      return { inventory, github: null };
    }
  });
}

/** Attach installation identity to exact live legacy rows, never by label or list position. */
export function withGitHubConnectionMetadata(inventory: ExecutorInventory, github: GitHubConnectionSummary | null): ExecutorInventory {
  if (inventory.status !== "ready" || !github) return inventory;
  return { ...inventory, integrations: inventory.integrations.map(integration => integration.slug !== "github" ? integration : {
    ...integration,
    connections: integration.connections.map(connection => {
      const account = github.accounts.find(account => account.owner === connection.owner
        && (account.owner === "org" || account.member !== null)
        && githubExecutorConnectionNames(account.installationId, account.owner === "org"
          ? { shared: true } : { shared: false, member: account.member! }).includes(connection.name));
      return account ? { ...connection, github: { installationId: account.installationId,
        repositoryCount: account.repositoryCount, managementUrl: account.managementUrl } } : connection;
    })
  }) };
}

/** Finish the GitHub App callback after Vercel Connect validated the installation. */
export function completeGitHubInstallation(...args: Parameters<typeof completeGitHubInstallationAdapter>): Promise<KeySaved> {
  return connectionOperation(async () => {
    const result = await completeGitHubInstallationAdapter(...args);
    const [ctx, , audience] = args;
    if (result.status === "connected" && !args[1].refreshExisting && (audience?.owner ?? "org") === "org") {
      await withOrgScope(ctx, caller => seedWorkspaceConnectionMemory(caller.orgId, "github"));
    }
    return result;
  }, { phase: "write" });
}

async function completeGitHubInstallationAdapter(
  ctx: OrgScopedContext,
  input: {
    installationId: string;
    bindingId?: string;
    refreshExisting?: boolean;
    token: string;
    expiresAt: number;
    accountLabel: string | null;
    repositoryCount: number;
    managementUrl: string | null;
  },
  audience?: GitHubConnectionAudience
): Promise<KeySaved> {
  const embedded = await withOrgScope(ctx, async caller => (await embeddedExecutorKey(caller)) !== null);
  if (!embedded || input.bindingId !== GITHUB_V2_BINDING) {
    return { status: "failed", message: "This GitHub connection link belongs to an older Executor. Start again from Plugins." };
  }
  return withOrgScope(ctx, async (caller) => withGitHubConnectionLock(caller, async (assertLease) => {
    if (caller.principalType !== "user" || caller.clerkUserId === undefined) {
      return connectionFailed(connectionFailure("workspace_permission_denied"), "GitHub sign-in requires a verified workspace member.");
    }
    const requestedAudience = audience ?? { owner: "org", clerkUserId: caller.clerkUserId };
    if (requestedAudience.owner === "org" && !canManageWorkspaceConfig(caller)) {
      return connectionFailed(connectionFailure("workspace_permission_denied"), "Only a workspace admin can connect shared GitHub accounts.");
    }
    if (requestedAudience.clerkUserId !== caller.clerkUserId) {
      return connectionFailed(connectionFailure("workspace_permission_denied"), "GitHub sign-in requires a verified workspace member.");
    }
    const executorAudience = requestedAudience.owner === "org"
      ? ({ shared: true } as const)
      : ({ shared: false, member: requestedAudience.clerkUserId } as const);
    if (
      (requestedAudience.owner === "user" && (
        requestedAudience.clerkUserId !== caller.clerkUserId
        || executorAudience.member !== memberId(caller)
      ))
    ) {
      return connectionFailed(connectionFailure("workspace_permission_denied"), "GitHub sign-in requires a verified workspace member.");
    }
    const existing = (await githubInstallations(caller.orgId))
      .find((installation) => installation.installationId === input.installationId);
    if (
      existing?.owner === "user"
      && existing.clerkUserId !== null
      && existing.clerkUserId !== caller.clerkUserId
    ) {
      return { status: "failed", message: "That GitHub account is already personal to another workspace member." };
    }
    if (
      existing?.owner === "org"
      && requestedAudience.owner === "user"
      && existing.clerkUserId !== caller.clerkUserId
    ) {
      return connectionFailed(connectionFailure("workspace_permission_denied"), "Only the workspace member who connected this GitHub account can make it personal.");
    }
    const existingAudience = existing === undefined
      ? null
      : executorAudienceForGitHubInstallation(existing);
    if (input.refreshExisting) {
      if (!existing || existing.status !== "connected" || !existingAudience
        || existing.owner !== requestedAudience.owner) {
        return connectionFailed(connectionFailure("request_rejected"), "That GitHub account is no longer connected.");
      }
      const live = await githubV2ConnectionLive(caller, existingAudience, githubExecutorConnectionName(input.installationId, existingAudience));
      if (!live) return connectionFailed(connectionFailure("request_rejected"), "That GitHub account is no longer connected.");
    }
    const changingAudience = existingAudience !== null && (
      existingAudience.shared !== executorAudience.shared
      || (!existingAudience.shared && !executorAudience.shared && existingAudience.member !== executorAudience.member)
    );
    if (changingAudience && !canManageWorkspaceConfig(caller)) {
      return connectionFailed(connectionFailure("workspace_permission_denied"), "Only a workspace admin can change GitHub account access.");
    }
    const details = {
      accountLabel: input.accountLabel,
      repositoryCount: input.repositoryCount,
      managementUrl: input.managementUrl
    };
    const durableAudience = existing?.owner === "org"
      && requestedAudience.owner === "org"
      ? { owner: "org" as const, clerkUserId: existing.clerkUserId }
      : requestedAudience;
    // A first installation needs a durable pending row for reconciliation.
    if (existing === undefined) {
      await assertLease();
      await saveGitHubInstallation(caller.orgId, input.installationId, details, "pending", durableAudience);
    }
    // Changing access is fail-closed. Remove the old audience before creating
    // the new one so a refused cleanup cannot leave both scopes active.
    if (changingAudience && existingAudience !== null) {
      try {
        await removeGitHubExecutorAudienceConnection(caller, input.installationId, existingAudience, assertLease);
      } catch (cause) {
        console.error("previous github connection scope could not be removed", {
          orgId: caller.orgId,
          installationId: input.installationId,
          cause
        });
        return { status: "failed", message: "GitHub access could not be changed safely. The previous access is still active." };
      }
    }
    const saved = await syncGitHubExecutorConnection(caller, input, executorAudience, assertLease, input.refreshExisting === true);
    if (saved.status !== "connected") {
      if (changingAudience && existingAudience !== null) {
        await removeGitHubExecutorAudienceConnection(caller, input.installationId, executorAudience, assertLease).catch(() => undefined);
        await syncGitHubExecutorConnection(caller, input, existingAudience, assertLease).catch(() => undefined);
      }
      return saved;
    }
    try {
      await assertLease();
      await saveGitHubInstallation(caller.orgId, input.installationId, details, "connected", durableAudience);
    } catch (cause) {
      if (changingAudience && existingAudience !== null) {
        await removeGitHubExecutorAudienceConnection(caller, input.installationId, executorAudience, assertLease).catch(() => undefined);
        await syncGitHubExecutorConnection(caller, input, existingAudience, assertLease).catch(() => undefined);
        console.error("github access scope promotion failed", {
          orgId: caller.orgId,
          installationId: input.installationId,
          cause
        });
        return { status: "failed", message: "GitHub access could not be changed safely. The previous access is still active." };
      }
      // Executor already saved the credential. Keep the callback successful;
      // the pending row lets Plugins reconciliation retry this promotion.
      console.error("github installation promotion failed", {
        orgId: caller.orgId,
        installationId: input.installationId,
        cause
      });
    }
    if (caller.clerkUserId !== undefined && !input.refreshExisting) {
      await assertLease();
      await rememberExecutorConnectionOwner(caller.orgId, {
        integration: "github",
        owner: executorAudience.shared ? "org" : "user",
        name: githubExecutorConnectionName(input.installationId, executorAudience),
        clerkUserId: caller.clerkUserId
      }, { saved: true }).catch(() => {
        console.error("github connection owner could not be recorded", { orgId: caller.orgId });
      });
    }
    return saved;
  }));
}

export type { ApprovalIntent };

export async function executorApprovalIntent(
  ctx: OrgScopedContext,
  asked: { turnId?: string; sessionId: string; callId?: string }
): Promise<ApprovalIntent | null> {
  return withOrgScope(ctx, async (caller) => {
    const saved = asked.callId === undefined ? null : await readAccessApproval(ctx, { sessionId: asked.sessionId, callId: asked.callId });
    if (saved?.fixed_operation && saved.paused_call && ["awaiting_approval", "declined", "abandoned"].includes(saved.state)) {
      const intent = embeddedApprovalIntent({ call: saved.paused_call, service: saved.setup_service,
        accountLabel: saved.paused_account_label, expiresAt: saved.approval_expires_at.getTime() }, canManageWorkspaceConfig(caller));
      if (intent === null) return null;
      const fixed = asRecord(saved.fixed_operation);
      const details = approvalArgumentDetails(fixed.arguments);
      const address = typeof fixed.connection === "string" ? /^([a-z0-9_-]+)\.(org|user)\.(.+)$/u.exec(fixed.connection) : null;
      return { ...intent, ...savedPreview(saved.paused_preview),
        ...(details.length > 0 ? { details } : {}),
        ...(address ? { reconnect: { service: address[1]!, accountId: `${address[2]}.${address[3]}`,
          scope: address[2] === "org" ? "workspace" as const : "personal" as const } } : {}),
        renewable: typeof fixed.identity === "string" && !saved.renewal_call_id && !saved.approval_cancelled_at && ["awaiting_approval", "declined"].includes(saved.state),
        requestState: saved.renewal_call_id ? "continuing"
          : saved.approval_cancelled_at ? "closed"
          : saved.approval_expires_at.getTime() <= Date.now() && saved.approval_decision !== "decline" ? "expired"
          : saved.state === "declined" || saved.state === "abandoned" ? "declined" : "pending"
      };
    }
    // A code program that parks records no fixed operation, and an agent run's
    // pause belongs to the agent rather than the person viewing it, so the
    // caller-scoped lookup below cannot see it. The call's own row, already
    // authorized for this caller, names the paused call.
    if (saved && saved.fixed_operation === null && saved.paused_call && saved.state === "awaiting_approval"
      && saved.execution_id?.startsWith("apr_") && !saved.approval_cancelled_at && !saved.renewal_call_id
      && (await embeddedExecutorKey(caller)) !== null) {
      if (!mayUsePausedCall(saved.paused_call, await executorAccessCaller(ctx))) return null;
      const intent = embeddedApprovalIntent({ call: saved.paused_call, service: saved.setup_service,
        accountLabel: saved.paused_account_label, expiresAt: saved.approval_expires_at.getTime() }, canManageWorkspaceConfig(caller));
      return intent === null ? null : { ...intent, ...savedPreview(saved.paused_preview),
        requestState: saved.approval_expires_at.getTime() <= Date.now() && saved.approval_decision !== "decline" ? "expired" : "pending" };
    }
    const parked = asked.callId === undefined
      ? await parkedApprovalsAsked(executorRunScope(caller), asked)
      : [await pendingExecutorApprovalForCall(
          executorRunScope(caller),
          { sessionId: asked.sessionId, callId: asked.callId }
        )].filter((run): run is PendingExecutorApproval => run !== null);
    // Without an exact call id, use only the newest matching pause. Looking
    // farther back can put an older connector's name on a newer approval card.
    const active = parked[0];
    // A parked v2 call is an `apr_` request id on the caller's own runtime; its
    // service was resolved where the program parked. Pauses the retired
    // executor recorded can be declined but no longer produce an intent.
    const embeddedPause =
      (await embeddedExecutorKey(caller)) !== null && active?.executionId.startsWith("apr_") === true;
    if (!embeddedPause) return null;
    const call = active?.call;
    if (call === null || call === undefined) return null;
    if (!mayUsePausedCall(call, await executorAccessCaller(ctx))) return null;
    const intent = embeddedApprovalIntent({
      call,
      service: active.setupService ?? null,
      actionLabel: active.actionLabel,
      accountLabel: active.accountLabel,
      expiresAt: active.expiresAt
    }, canManageWorkspaceConfig(caller));
    return intent === null || active.preview === undefined ? intent : { ...intent, preview: active.preview };
  });
}

/** The stored argument display of a paused call, when it has one. */
function savedPreview(value: unknown): { preview?: ApprovalPreviewField[] } {
  const preview = storedApprovalPreview(value);
  return preview === undefined ? {} : { preview };
}

/** A parked v2 call (`slug.scope.account.tool`) in a person's words. */
function embeddedApprovalIntent(parked: {
  call: string;
  service: string | null;
  actionLabel?: string;
  accountLabel?: string | null;
  expiresAt: number;
}, canAlways: boolean): ApprovalIntent | null {
  const parts = parked.call.split(".");
  const slug = parts[0];
  if (slug === undefined || parts.length < 4 || parts[1] !== "org" && parts[1] !== "user") return null;
  const tool = parts.slice(3).join(".");
  if (tool === "") return null;
  return {
    service: parked.service ?? slug,
    slug,
    account: parts[1] === "org" ? parked.accountLabel ?? embeddedCallAccount(parked.call) : null,
    action: parked.actionLabel ?? plainAction(tool),
    tool,
    scope: parts[1] === "user" ? "personal" : "workspace",
    // Personal rules stay bound to this verified member.
    pattern: parts[1] === "user" ? parked.call : canAlways ? `${slug}.org.*.${tool}` : null,
    expiresAt: parked.expiresAt
  };
}

/** The parts of `<integration>.<owner>.<connection>.<tool>`, in a person's words. */
export function describeCall(call: string, inventory: ExecutorInventory): ApprovalIntent | null {
  const parts = call.split(".");
  const slug = parts[0];
  const tool = parts.at(-1);
  if (slug === undefined || tool === undefined || parts.length < 2) return null;
  const integration =
    inventory.status === "ready" ? (inventory.integrations.find((row) => row.slug === slug) ?? null) : null;
  // Service, owner, connection, then the tool's own address, which a service is
  // free to file under groups of its own. Anything shorter is not a call on a
  // connection, so it is described but never offered as a rule.
  const addressed = parts.length >= 4 && slug !== RESERVED_INTEGRATION;
  const connection = addressed
    ? (integration?.connections.find((row) => row.owner === parts[1] && row.name === parts[2]) ?? null)
    : null;
  return {
    service: integration?.label ?? slug,
    slug,
    account: connection?.label ?? null,
    action: plainAction(parts.length >= 4 ? parts.slice(3).join(".") : tool),
    tool: parts.length >= 4 ? parts.slice(3).join(".") : tool,
    // Only this one tool and ownership scope. A workspace approval must never
    // also approve the same operation on a member's personal account.
    pattern: addressed && parts[1] === "org" ? `${slug}.org.*.${parts.slice(3).join(".")}` : null
  };
}

/**
 * `create_issue` and `createIssue` both read as `create issue`.
 *
 * A tool whose own name is only a verb keeps the group it is filed under, since
 * "remove" on its own says nothing about what is being removed. A group that
 * names no thing, a version or the word api, is left out rather than read as one.
 */
export function plainAction(tool: string): string {
  const parts = tool.split(".").filter((segment) => segment !== "");
  const act = inWords(parts.at(-1) ?? tool);
  const upon = inWords(parts.at(-2) ?? "");
  if (act === "" || act.includes(" ") || upon === "" || NOT_A_THING.test(upon)) return act;
  return `${act} ${upon}`;
}

/** Groups that are filing rather than a thing acted on. */
const NOT_A_THING = /^(?:v ?\d+|\d[\d .-]*|api|apis|rest|graphql|core tools|tools|default)$/u;

function inWords(segment: string): string {
  return segment
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .toLowerCase()
    .trim();
}

/**
 * Turns the call a person is being asked about into a standing yes.
 *
 * The rule is written from the ledger's own record of the pause, never from
 * anything the browser sent, so the worst a caller can do is allow the call it
 * was already being asked to allow. It writes the same org-owned rows the
 * Plugins page reads, so a yes here and a yes there are the same yes.
 */

export async function allowExecutorCallAlways(
  ctx: OrgScopedContext,
  asked: { turnId?: string; sessionId: string; callId?: string }
): Promise<RuleResult> {
  return withOrgScope(ctx, async (caller) => {
    const saved = asked.callId === undefined ? null : await readAccessApproval(ctx, { sessionId: asked.sessionId, callId: asked.callId });
    if (saved && (saved.approval_cancelled_at || saved.state !== "awaiting_approval" || saved.approval_expires_at.getTime() <= Date.now())) {
      return { status: "failed", message: "this access card is closed; request a new card before saving a permission from it." };
    }
    const scope = { ...executorRunScope(caller), ...(saved ? { ownerKey: saved.owner_key } : {}) };
    const parked = asked.callId === undefined
      ? await parkedApprovalsAsked(scope, asked)
      : [await pendingExecutorApprovalForCall(
          scope,
          { sessionId: asked.sessionId, callId: asked.callId }
        )].filter((run): run is PendingExecutorApproval => run !== null);
    const call = parked[0]?.call;
    if (call === null || call === undefined) {
      return { status: "failed", message: "there is nothing waiting on an answer." };
    }
    // A pause the retired executor recorded can only be declined; it never
    // becomes a standing rule, just as it never produces an approval card.
    if (!parked[0]!.executionId.startsWith("apr_")) {
      return { status: "failed", message: "this approval belongs to the retired executor and can only be declined." };
    }
    if ((await embeddedExecutorKey(caller)) === null) return { status: "not_configured" };
    // On v2 the standing yes is a row in this tenant's own rules table, not an
    // executor policy. Shared permissions require an administrator;
    // personal permissions are bound to the verified account owner.
    const parts = call.split(".");
    const slug = parts[0];
    const tool = parts.length >= 4 && (parts[1] === "org" || parts[1] === "user")
      ? parts.slice(3).join(".")
      : "";
    if (slug === undefined || tool === "") {
      return { status: "failed", message: "this one cannot be turned into a standing rule." };
    }
    if (!mayUsePausedCall(call, caller)) {
      return { status: "failed", message: "that account belongs to another member." };
    }
    if (parts[1] === "user") {
      if (caller.principalType !== "user") {
        return { status: "failed", message: "a personal rule needs a signed-in member." };
      }
      await writeEmbeddedRule(caller.orgId, {
        connector: slug, tool, scope: "user",
        memberKey: connectionMemberId(memberId(caller)), choice: "allow"
      }, caller.principalId);
      await recoverWaitingAccessRequests(caller.orgId);
      return { status: "saved" };
    }
    if (!canManageWorkspaceConfig(caller)) {
      return { status: "failed", message: "changing shared tool permissions requires a workspace admin." };
    }
    await writeEmbeddedRule(caller.orgId, { connector: slug, tool, scope: "org", choice: "allow" }, caller.principalId);
    await recoverWaitingAccessRequests(caller.orgId);
    return { status: "saved" };
  });
}

/** GitHub App authorization preserves the existing user and installation proof. */
async function startEmbeddedGitHubConnect(
  caller: OrgCaller,
  options: { githubAuthorizationOrigin?: string; githubInstallationId?: string },
  audience: ConnectionAudience
): Promise<ConnectStart> {
  const githubAudience = githubInstallationAudience(caller, audience);
  if (!githubAudience || audience.shared && !canManageWorkspaceConfig(caller)) {
    return connectionFailed(connectionFailure("workspace_permission_denied"), "GitHub sign-in requires permission to manage this account.");
  }
  if (!embeddedExecutorConfigured()) return { status: "not_configured" };
  const callbackUrl = githubAuthorizationCallbackUrl(options.githubAuthorizationOrigin, process.env, githubAudience, options.githubInstallationId ?? null);
  if (!callbackUrl) return connectionFailed(connectionFailure("service_configuration_missing"));
  let connectionState: string | undefined;
  const url = await githubConnectionUrl(caller.orgId, caller.clerkUserId!, callbackUrl, githubAudience, options.githubInstallationId ?? null,
    GITHUB_V2_BINDING, state => { connectionState = state; });
  return { status: "sign_in", url, ...(connectionState ? { connectionState } : {}) };
}

/** Remove provider metadata only after its exact embedded account is gone. */
async function removeEmbeddedGitHubConnection(caller: OrgCaller, name: string, audience: ConnectionAudience): Promise<ConnectionRemoved> {
  return withGitHubConnectionLock(caller, async assertLease => {
    const installations = await githubInstallations(caller.orgId);
    const installation = installations.find(value => name === `github-${value.installationId}`
      || name === githubExecutorConnectionName(value.installationId, executorAudienceForGitHubInstallation(value) ?? { shared: true }));
    if (!installation) {
      // Pending first-time profiles may have no promoted metadata yet.
      if (audience.shared && !canManageWorkspaceConfig(caller)) return connectionFailed(connectionFailure("workspace_permission_denied"));
      return removeV2Connection(caller, "github", name, audience);
    }
    const owns = installation.owner === "org" ? canManageWorkspaceConfig(caller)
      : caller.principalType === "user" && caller.clerkUserId === installation.clerkUserId;
    if (!owns) return connectionFailed(connectionFailure("workspace_permission_denied"), "that connection is not yours to remove.");
    const stored = executorAudienceForGitHubInstallation(installation);
    if (!stored) return connectionFailed(connectionFailure("request_rejected"));
    if (stored.shared !== audience.shared || !stored.shared && (audience.shared || stored.member !== audience.member)) {
      return connectionFailed(connectionFailure("workspace_permission_denied"), "the selected account does not match the approved scope.");
    }
    await removeGitHubExecutorAudienceConnection(caller, installation.installationId, stored, assertLease);
    await assertLease();
    await deleteGitHubInstallation(caller.orgId, installation.installationId);
    return { status: "removed" };
  });
}

/** An unattended run parked on a connector card tells its owner, once per card. */
async function noticeAccessWait(run: AutomationDefinitionRun, executionId: string, action?: string | null, account?: string | null): Promise<void> {
  if (run.occurrence.source === "agent-mention") return;
  const what = action?.trim() ? `It wants to ${action.trim()}${account?.trim() ? ` as ${account.trim()}` : ""}.` : undefined;
  await notifyAutomationOwner({ orgId: run.orgId, automationId: run.automationId, agentName: run.definition.name,
    owner: run.definition.owner, destinations: run.definition.destinations, runId: run.runId,
    key: `wait:${executionId}`, kind: "approval", ...(what ? { detail: `${what} The card expires in 15 minutes.` } : {}) });
}
