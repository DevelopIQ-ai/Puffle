import {
  claimQueuedAutomationDefinitionRun,
  claimQueuedAutomationDefinitionRuns,
  ensureDeploymentSecrets,
  bindAutomationBrowserAccessProblem,
  browserLoginAccessProblem,
  browserLoginSiteAdmission,
  confirmAutomationBrowserAccessProblem,
  markAutomationBrowserAccessRemoved,
  reconcileBrowserLoginUnsupportedAttention,
  getAutomationDefinitionRun,
  recoverAutomationDefinitionRunState,
  claimAutomationDefinitionRecoveryTick,
  withActiveTenant,
  withTenant,
  type AutomationDefinitionRun
} from "@puffle/memory";
import { defineChannel, POST, type ChannelContext, type ChannelEventContext } from "eve/channels";
import type { SessionContext } from "eve/context";
import type { Delivery } from "eve/sessions";
import { activeTurn, call, callOutputSource, interaction, interactions, tasks, waiting } from "eve/events";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { isCancelledTurn, settledTurnData, turnSequenceOf } from "../lib/turn-stop.ts";
import { modelMessageText } from "../lib/session-event-text.ts";
import { AUTOMATION_DEFINITION_RESULT_SCHEMA } from "../lib/automation-message.ts";
import { automationWebhookDependencies, handleAutomationWebhook } from "../lib/automation-webhook.ts";
import { recoverExpiredInputWaitTurns } from "../lib/input-wait-expiry.ts";
import { consoleEnvironment } from "../lib/console-store.ts";
import { handleAutomationPreviewDispatch, wakeAutomationQueue } from "../lib/automation-preview-dispatch.ts";
import { verifySession } from "../lib/auth-session.ts";
import { recordConsoleChatCancellation, registerConsoleChatTurn, reportChatRunTransition } from "../lib/console-chat-registration.ts";
import { handleAutomationAgentIngress } from "../lib/automation-agent-ingress.ts";
import { gatewayPrincipalForRequest } from "../lib/runtime-auth.ts";
import { assertPreviewTenant } from "../lib/org.ts";
import { failedAutomationRunAction, automationActionResultCallId } from "../lib/automation-run-guard.ts";
import { browserLoginRemovedFailure, browserReuseUnsupportedFailure, browserSignInFailure } from "../lib/browser-auth.ts";
import { browserEgressToolFailure } from "../lib/browser-egress.ts";
import { runCodexLoginsForPrincipal } from "../schedules/codex-logins.ts";
import { runCodexRevocationsForPrincipal } from "../schedules/codex-revocations.ts";
import {
  activateAutomationDefinitionTurn,
  automationDefinitionTurnRunId,
  type AutomationDefinitionChannelState
} from "../automations/session.ts";
import { continueClosedAutomationReport, projectAutomationDefinitionLifecycle } from "../automations/lifecycle.ts";
import { automationDefinitionStartDependencies, deliverAutomationDefinitionRun, type AutomationDefinitionStartDependencies } from "../automations/run.ts";
import { getDirectAutomationDefinition } from "../lib/automation-definition-authoring.ts";
import { ACCESS_RENEWAL_CLOSURE_REPLY, handleAccessRecovery } from "../lib/access-recovery.ts";
import { observeWorkflowTask } from "../lib/workflow-task-outcome.ts";

export const AUTOMATION_WEBHOOK_ROUTE = "/eve/v1/automations/webhooks/:routeId";
export const CODEX_CONNECTIONS_TRIGGER_ROUTE = "/eve/v1/codex-connections/trigger";
export const CODEX_CONNECTIONS_REVOKE_ROUTE = "/eve/v1/codex-connections/revoke";

const accessRenewalClosureResultSchema = {
  ...AUTOMATION_DEFINITION_RESULT_SCHEMA,
  properties: {
    ...AUTOMATION_DEFINITION_RESULT_SCHEMA.properties,
    outcome: { type: "string", const: "failed" },
    finalOutput: { type: "string", const: ACCESS_RENEWAL_CLOSURE_REPLY },
    deliver: { type: "boolean", const: false }
  },
  required: [...AUTOMATION_DEFINITION_RESULT_SCHEMA.required, "deliver"]
};

export interface CodexConnectionWorkerOptions {
  authenticate?: (request: Request) => Promise<{ orgId: string | null; userId: string } | null>;
}

export async function handleCodexConnectionWorker(
  request: Request,
  waitUntil: (work: Promise<unknown>) => void,
  work: (principalId: string) => Promise<void>,
  options: CodexConnectionWorkerOptions = {}
): Promise<Response> {
  const authorization = request.headers.get("authorization");
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const session = await (options.authenticate ?? verifySession)(request);
  if (session === null || !session.orgId || typeof session.userId !== "string" || !session.userId.trim()) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  waitUntil(work(session.userId).catch(cause => {
    console.error("codex-connections worker failed", cause);
  }));
  return Response.json({ ok: true });
}

const emptyState: AutomationDefinitionChannelState = { tenantId: null, automationId: null, runId: null, leaseToken: null, displayName: null };

/* null identifies a person's turn; undefined means its ownership is unproven. */
const turnDeliveredRunId = (ctx: SessionContext): string | null | undefined =>
  ctx.session?.auth === undefined ? undefined : automationDefinitionTurnRunId(ctx.session.auth.current);

type AutomationChannelContext = { state: AutomationDefinitionChannelState; session: ChannelContext["session"] };
type AutomationEventContext = ChannelEventContext<AutomationChannelContext>;

const backgroundTasksPending = (ctx: AutomationEventContext): boolean => tasks(ctx.view).some(task => task.outcome === undefined);
const sequence = (ctx: AutomationEventContext, turnId: string): number | undefined =>
  ctx.session.turn.id === turnId ? ctx.session.turn.sequence : turnSequenceOf(turnId);

function reportActivity(event: { readonly data: { readonly callId: string } }, ctx: AutomationEventContext): void {
  const turnId = call(ctx.view, event.data.callId)?.turnId;
  if (turnId === undefined || ctx.session.turn.id !== turnId) return;
  const ordinal = sequence(ctx, turnId);
  if (ordinal !== undefined) automationActionsRequested({ sequence: ordinal }, ctx.channel, ctx);
  else ctx.channel.state.actionRequested = true;
}

/** Records a tool request before it can fail, under either event adapter. */
export function automationActionsRequested(event: { sequence: number }, channel: { state: AutomationDefinitionChannelState }, ctx: SessionContext): void {
  reportChatRunTransition(ctx, "running", event.sequence);
  channel.state.actionRequested = true;
}

async function projectWait(ctx: AutomationEventContext, turnId: string): Promise<void> {
  if (ctx.session.turn.id !== turnId) return;
  const requests = interactions(ctx.view).filter(request => request.turnId === turnId && request.status === "open");
  if (requests.length === 0) return;
  const ordinal = sequence(ctx, turnId);
  if (ordinal !== undefined) reportChatRunTransition(ctx, "waiting", ordinal);
  const input = requests.filter(request => request.request.kind !== "sign-in");
  await projectAutomationDefinitionLifecycle(ctx.channel.state, input.length === 0 ? { type: "authorization.required" }
    : { type: "input.requested", turnId, requests: input.map(request => ({ requestId: request.interactionId,
      kind: request.request.kind, prompt: request.request.prompt })) }, undefined, turnDeliveredRunId(ctx) ?? null);
}

type DirectRun = Pick<AutomationDefinitionRun,
  "orgId" | "runId" | "automationId" | "definition" | "occurrence" | "leaseToken" | "createdAt"
  | "resultRepairAttempts" | "resultRepairReason" | "resultRepairMessage" | "resultRepairState">;

const startRun = async (run: DirectRun, operations: Pick<AutomationDefinitionStartDependencies, "from" | "resolveSession">): Promise<Delivery | void> => {
  if (await continueClosedAutomationReport(run)) return;
  return deliverAutomationDefinitionRun(run, { ...operations, ...automationDefinitionStartDependencies });
};

export default defineChannel<AutomationDefinitionChannelState, AutomationChannelContext, DirectRun>({
  state: emptyState,
  context: (state, channel) => ({ state, session: channel.session }),
  async deliver(payload, channel) {
    const caller = channel.session.auth.current;
    const closingAccessRenewal = typeof caller?.attributes?.accessRecoveryClosingRenewalCallId === "string";
    const runId = automationDefinitionTurnRunId(caller);
    if (runId && typeof caller?.attributes?.orgId === "string") {
      observeWorkflowTask({ orgId: caller.attributes.orgId, runId, sessionId: channel.session.id });
    }
    // A delivery into the agent's shared session may belong to a different
    // job than the last turn; point the channel state at it first.
    await activateAutomationDefinitionTurn(channel.state, channel.session.auth?.current);
    return {
      message: payload.message,
      answers: payload.answers,
      context: payload.context,
      ...(caller?.principalType === "service"
        && caller.attributes?.automationRevisionId === "direct"
        && caller.attributes?.runId === channel.state.runId
        && caller.attributes?.automationId === channel.state.automationId
        && closingAccessRenewal
        ? { outputSchema: accessRenewalClosureResultSchema }
        : {})
    };
  },
  async receive(input, operations) {
    const run = input.target;
    return deliverAutomationDefinitionRun(run, { ...operations, ...automationDefinitionStartDependencies });
  },
  routes: [
    POST("/eve/v1/access-recovery", handleAccessRecovery),
    POST("/eve/v1/automations/mentions", (request, { waitUntil }) => handleAutomationAgentIngress(request, {
      queued: (orgId, runId) => waitUntil(wakeAutomationQueue(orgId, runId)),
      authenticate: async req => {
        const orgId = gatewayPrincipalForRequest(req)?.attributes.orgId;
        if (typeof orgId !== "string") return null;
        assertPreviewTenant(orgId);
        return orgId;
      }
    })),
    POST(AUTOMATION_WEBHOOK_ROUTE, async (request, { waitUntil }) => {
      const routeId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
      return handleAutomationWebhook(routeId, request, { ...automationWebhookDependencies,
        accepted: (orgId, runId) => waitUntil(wakeAutomationQueue(orgId, runId)) });
    }),
    POST(CODEX_CONNECTIONS_TRIGGER_ROUTE, (request, { waitUntil }) =>
      handleCodexConnectionWorker(request, waitUntil, runCodexLoginsForPrincipal)
    ),
    POST(CODEX_CONNECTIONS_REVOKE_ROUTE, (request, { waitUntil }) =>
      handleCodexConnectionWorker(request, waitUntil, runCodexRevocationsForPrincipal)
    ),
    POST("/eve/v1/automations/preview-dispatch", async (request, { from, resolveSession, waitUntil }) => {
      await ensureDeploymentSecrets();
      return handleAutomationPreviewDispatch(request, {
        env: process.env,
        authenticate: verifySession,
        getRun: (orgId, runId) => withActiveTenant(orgId, tenant => withTenant(tenant, () => getAutomationDefinitionRun(orgId, runId))),
        claim: (orgId, automationId) => withActiveTenant(orgId, tenant => withTenant(tenant, async () =>
          (await claimQueuedAutomationDefinitionRuns(orgId, 1, undefined, automationId))[0] ?? null)),
        claimRun: (orgId, runId) => withActiveTenant(orgId, tenant => withTenant(tenant, () => claimQueuedAutomationDefinitionRun(orgId, runId))),
        claimQueued: async orgId => await withActiveTenant(orgId, tenant => withTenant(tenant, () => claimQueuedAutomationDefinitionRuns(orgId))) ?? [],
        // The same recovery as the minute tick: expire overdue waits, then close
        // the turns they left parked so the run about to start cannot join one.
        // Loaded on use: the schedule module imports this channel.
        tick: async orgId => { const { runAutomationScheduleDispatcher } = await import("../schedules/automations.ts");
          await runAutomationScheduleDispatcher(new Date(), undefined, waitUntil, { onlyTenantId: orgId, start: run => startRun(run, { from, resolveSession }) }); },
        recover: async orgId => { await withActiveTenant(orgId, tenant => withTenant(tenant, async () => {
          if (!await claimAutomationDefinitionRecoveryTick(orgId)) return;
          await recoverAutomationDefinitionRunState(orgId, new Date(), consoleEnvironment());
          await recoverExpiredInputWaitTurns(orgId);
        })); },
        async dispatch(run) {
          const pending = startRun(run, { from, resolveSession });
          waitUntil(pending);
          await pending;
        }
      });
    })
  ],
  events: {
    "turn.started": async (event, ctx) => {
      const ordinal = sequence(ctx, event.data.turnId);
      if (ordinal === undefined) return;
      ctx.channel.state.turnSequence = ordinal;
      await registerConsoleChatTurn(ctx, ordinal, { channel: "web", label: null, title: ctx.channel.state.displayName });
    },
    "model.settled": async (event, ctx) => {
      const run = sessionTables(ctx.view).runs[event.data.runId];
      if (event.data.outcome !== "completed" || run === undefined || !("turnId" in run.owner) || ctx.session.turn.id !== run.owner.turnId) return;
      const ordinal = sequence(ctx, run.owner.turnId);
      if (ordinal === undefined) return;
      reportChatRunTransition(ctx, "running", ordinal);
      await projectAutomationDefinitionLifecycle(ctx.channel.state, { type: "message.completed", finishReason: event.data.finishReason,
        message: modelMessageText(ctx.view, run.owner.turnId, run.runId),
        internalRecovery: typeof ctx.session.auth?.current?.attributes?.accessRecoveryClosingRenewalCallId === "string",
        backgroundTasksPending: backgroundTasksPending(ctx) }, undefined, turnDeliveredRunId(ctx) ?? null);
    },
    "content.completed": async (event, ctx) => {
      if (event.data.kind !== "result" || event.data.phase !== "reply" || event.data.value === undefined) return;
      const runId = event.data.runId ?? event.scope?.runId;
      const run = runId === undefined ? undefined : sessionTables(ctx.view).runs[runId];
      if (run === undefined || !("turnId" in run.owner) || ctx.session.turn.id !== run.owner.turnId) return;
      await projectAutomationDefinitionLifecycle(ctx.channel.state, { type: "result.completed", result: event.data.value,
        backgroundTasksPending: backgroundTasksPending(ctx) }, undefined, turnDeliveredRunId(ctx) ?? null);
    },
    "call.requested": reportActivity,
    "call.started": reportActivity,
    "call.progress": reportActivity,
    "call.settled": async (event, ctx) => {
      const row = call(ctx.view, event.data.callId);
      if (row?.turnId === undefined || row.kind !== "tool" || ctx.session.turn.id !== row.turnId) return;
      const ordinal = sequence(ctx, row.turnId);
      if (ordinal === undefined) return;
      await handleActionResult({ sequence: ordinal, result: { kind: "tool-result", callId: row.callId, toolName: row.name,
        output: event.data.output ?? callOutputSource(ctx.view, row.callId)?.output,
        isError: event.data.outcome !== "completed" } }, ctx.channel, ctx);
    },
    "interaction.opened": async (event, ctx) => {
      const row = interaction(ctx.view, event.data.interactionId);
      if (row?.turnId === undefined) return;
      const first = Object.values(sessionTables(ctx.view).interactions).filter(request => interaction(ctx.view, request.interactionId)?.turnId === row.turnId
        && request.introducedAt === ctx.position.line).map(request => request.interactionId).sort()[0];
      if (first === row.interactionId) await projectWait(ctx, row.turnId);
    },
    "turn.paused": (event, ctx) => projectWait(ctx, event.data.turnId),
    "turn.settled": async (event, ctx) => {
      // Eve publishes a terminal event outside its turn under a placeholder turn, so the
      // settled turn names itself; skipping it would leave the run unsettled and the queue idle.
      const ordinal = sequence(ctx, event.data.turnId);
      if (ordinal === undefined) return;
      const data = settledTurnData(event.data, ctx.view), state = ctx.channel.state;
      const cancelled = isCancelledTurn(data);
      if (cancelled) await recordConsoleChatCancellation(ctx, ordinal);
      if (turnDeliveredRunId(ctx) === null) reportChatRunTransition(ctx, cancelled || data.outcome === "failed" ? "failed" : "done", ordinal);
      if (cancelled) await projectAutomationDefinitionLifecycle(state, { type: "turn.cancelled" }, undefined, turnDeliveredRunId(ctx) ?? null);
      else if (data.outcome === "failed") await projectAutomationDefinitionLifecycle(state,
        { type: "turn.failed", code: data.error?.code, message: data.error?.message }, undefined, turnDeliveredRunId(ctx) ?? null);
      else {
        const leaseProof = ctx.session.auth.current?.attributes?.automationLeaseProof;
        if (typeof leaseProof === "string") await projectAutomationDefinitionLifecycle(state,
          { type: "turn.completed", sequence: ordinal, leaseProof, backgroundTasksPending: backgroundTasksPending(ctx) }, undefined, turnDeliveredRunId(ctx) ?? null);
      }
      await wakeAutomationQueue(state.tenantId, state.runId);
    },
    "session.ended": async (event, ctx) => {
      await projectAutomationDefinitionLifecycle(ctx.channel.state, event.data.outcome === "failed"
        ? { type: "session.failed", code: event.data.error?.code, message: event.data.error?.message } : { type: "session.completed" });
      await wakeAutomationQueue(ctx.channel.state.tenantId, ctx.channel.state.runId);
    },
    committed: (line, ctx) => {
      const turn = activeTurn(ctx.view);
      if (turn === undefined || ctx.session.turn.id !== turn.turnId || !line.facts.some(event =>
        ["turn.started", "turn.paused", "model.requested", "model.started", "model.settled", "call.requested", "call.started",
          "call.settled", "interaction.opened", "task.started", "task.ended", "content.completed"].includes(event.type))) return;
      const ordinal = sequence(ctx, turn.turnId);
      if (ordinal !== undefined) reportChatRunTransition(ctx, waiting(ctx.view, turn.turnId)?.on === "interaction" ? "waiting" : "running", ordinal);
    }
  }
});

async function handleActionResult(event: { sequence: number; result: unknown }, channel: AutomationChannelContext, ctx: AutomationEventContext): Promise<void> {
  reportChatRunTransition(ctx, "running", event.sequence);
  channel.state.actionRequested = true;
  const result = event.result as {
    kind?: unknown; toolName?: unknown; callId?: unknown;
    output?: { parked?: unknown; ok?: unknown; failed?: unknown; accessWait?: { version?: unknown; kind?: unknown; callId?: unknown } };
  };
  const failure = failedAutomationRunAction(event.result);
  const operation = (result.output as { operation?: { version?: unknown; kind?: unknown; operationKey?: unknown } } | undefined)?.operation;
  if (failure === null && result.kind === "tool-result" && result.toolName === "run"
    && operation?.version === 1 && operation.kind === "provider_operation"
    && typeof operation.operationKey === "string" && /^[a-f0-9]{64}$/u.test(operation.operationKey)) {
    await projectAutomationDefinitionLifecycle(channel.state, { type: "action.recovered", operationKey: operation.operationKey }, undefined, turnDeliveredRunId(ctx) ?? null);
  }
  if (failure === null && result.kind === "tool-result"
      && (result.output?.ok === false || result.output?.failed === true
        || channel.state.onlyOwnerActionFailures === true && ["run", "browser", "computer"].includes(String(result.toolName)))) {
    await projectAutomationDefinitionLifecycle(channel.state, { type: "action.other_result" }, undefined, turnDeliveredRunId(ctx) ?? null);
  }
  if (result.kind === "tool-result" && result.toolName === "run" && result.output?.parked === true
      && result.output.accessWait?.version === 1 && result.output.accessWait.kind === "provider_permission"
      && typeof result.callId === "string" && result.output.accessWait.callId === result.callId) {
    await projectAutomationDefinitionLifecycle(channel.state, { type: "access.waiting", callId: result.callId }, undefined, turnDeliveredRunId(ctx) ?? null);
    reportChatRunTransition(ctx, "waiting", event.sequence);
    return;
  }
  const browserFailure = browserSignInFailure(event.result);
  if (browserFailure !== null) {
    const callId = automationActionResultCallId(event.result);
    const orgId = typeof channel.state.tenantId === "string" ? channel.state.tenantId : null;
    const automationId = typeof channel.state.automationId === "string" ? channel.state.automationId : null;
    const failureToken = turnDeliveredRunId(ctx) ?? null;
    let problem: { problemId: string } | null = null;
    let alreadyResolved = false;
    let removedAccess = false;
    let persistedOwner: string | null = null;
    if (orgId && automationId && failureToken && browserFailure.origin) {
      try {
        const definition = await getDirectAutomationDefinition(orgId, automationId);
        const principalId = definition?.owner.principalId;
        if (principalId?.startsWith("clerk:")) {
          persistedOwner = principalId;
          const marker = await browserLoginAccessProblem(orgId, principalId, browserFailure.origin);
          if (marker?.removalStatus === "pending") removedAccess = true;
          else if (marker && marker.currentRemovalEpoch === marker.removalEpoch
              && (marker.resolvedAt === null || (marker.hasSavedCopy && marker.currentConfirmedVersion > marker.confirmedVersion))) {
            problem = { problemId: marker.problemId };
            alreadyResolved = marker.resolvedAt !== null;
          }
          else removedAccess = !await browserLoginSiteAdmission(orgId, principalId, new URL(browserFailure.origin).hostname);
        }
      } catch { /* Failure reporting still settles if the private marker store is unavailable. */ }
    }
    await projectAutomationDefinitionLifecycle(channel.state, { type: "browser.sign_in_required",
      ...(callId === null ? {} : { callId }), ...browserFailure }, undefined, turnDeliveredRunId(ctx) ?? null);
    if (orgId && automationId && failureToken && browserFailure.origin && problem) {
      try {
        const definition = await getDirectAutomationDefinition(orgId, automationId);
        const principalId = definition?.owner.principalId;
        if (principalId?.startsWith("clerk:")) {
          const bound = await bindAutomationBrowserAccessProblem({ orgId, automationId,
            principalId, failureToken, origin: browserFailure.origin, problemId: problem.problemId }).catch(() => false);
          if (bound && alreadyResolved) await confirmAutomationBrowserAccessProblem({ orgId, principalId,
            problemId: problem.problemId, origin: browserFailure.origin, verifiedAt: new Date() }).catch(() => []);
        }
      } catch { /* The owner-visible problem can be bound on a later projection retry. */ }
    }
    if (orgId && persistedOwner && browserFailure.origin && removedAccess) {
      await markAutomationBrowserAccessRemoved({ orgId, principalId: persistedOwner,
        site: new URL(browserFailure.origin).hostname }).catch(() => []);
    }
    if (orgId && persistedOwner && browserFailure.origin) {
      await reconcileBrowserLoginUnsupportedAttention(orgId, persistedOwner,
        new URL(browserFailure.origin).hostname).catch(() => []);
    }
    return;
  }
  const removed = browserLoginRemovedFailure(event.result);
  if (removed !== null) {
    const callId = automationActionResultCallId(event.result);
    await projectAutomationDefinitionLifecycle(channel.state, { type: "browser.login_removed",
      ...(callId === null ? {} : { callId }), ...removed }, undefined, turnDeliveredRunId(ctx) ?? null);
    return;
  }
  const unsupported = browserReuseUnsupportedFailure(event.result);
  if (unsupported !== null) {
    const callId = automationActionResultCallId(event.result);
    await projectAutomationDefinitionLifecycle(channel.state, { type: "browser.reuse_unsupported",
      ...(callId === null ? {} : { callId }), ...unsupported }, undefined, turnDeliveredRunId(ctx) ?? null);
    return;
  }
  const deadEgress = browserEgressToolFailure(event.result);
  if (deadEgress !== null) {
    const callId = automationActionResultCallId(event.result);
    await projectAutomationDefinitionLifecycle(channel.state, { type: "browser.egress_unavailable",
      ...(callId === null ? {} : { callId }), ...deadEgress }, undefined, turnDeliveredRunId(ctx) ?? null);
    return;
  }
  if (failure !== null) await projectAutomationDefinitionLifecycle(channel.state,
    { type: "action.failed", ...failure, connector: true }, undefined, turnDeliveredRunId(ctx) ?? null);
}
