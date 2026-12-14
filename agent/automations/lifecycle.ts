import { notifyAutomationOwner } from "../lib/automation-owner-notice.ts";
import { wakeAutomationQueue } from "../lib/automation-preview-dispatch.ts";
import { automationBlockerErrorCode, parseAutomationDefinitionResult } from "../lib/automation-message.ts";
import { automationRunArtifactManifest, automationRunArtifacts, directAutomationDestinationDeliveryRegistry, fanoutAutomationDefinitionDeliveries, unsentApprovalSend } from "../lib/automation-definition-delivery.ts";
import { captureAutomationTelemetry, automationRunFinishedTelemetry, type AutomationTelemetryInput } from "../lib/automation-telemetry.ts";
import { expectedOwnerDependencyFailure, type AutomationRunActionFailure } from "../lib/automation-run-guard.ts";
import { AUTOMATION_INPUT_WAIT_PREFIX, automationFailureClass, automationInputWaitId, automationInputWaitRequestIds, type AutomationDefinitionRun, type AutomationDefinitionResultRepairState } from "@puffle/memory";
import { automationDefinitionArtifactSourceSessionId, automationDefinitionRecoveryState, recoveryStateFromChannel, type AutomationDefinitionChannelState, type AutomationDefinitionRecoveryState } from "./session.ts";
import {
  claimActiveAutomationDefinitionDelivery,
  completeActiveAutomationDefinitionRun,
  getActiveAutomationDefinitionRun,
  recordActiveAutomationDefinitionPartialOutput,
  markActiveAutomationDefinitionRunWaiting,
  parkActiveAutomationDefinitionInputWait,
  resumeActiveAutomationDefinitionInputWait,
  requeueActiveAutomationDefinitionRun,
  requeueActiveAutomationDefinitionRunAfterTurnFailure,
  retryActiveAutomationDefinitionDelivery,
  saveActiveAutomationDefinitionResultRepairState,
  setActiveAutomationConsoleStatus,
  settleActiveAutomationDefinitionDelivery,
  settleActiveAutomationDefinitionRun
} from "./ledger.ts";
import { stopAutomationDefinitionLeaseHeartbeat } from "./run.ts";
import { observeWorkflowTask } from "../lib/workflow-task-outcome.ts";
import { automationLeaseProof } from "../lib/automation-run-auth.ts";

// Transport adapters arrive as destination work. Until then, a completed result
// is durable and any configured but unimplemented destination is terminally
// visible as unavailable rather than causing another model turn or retry.

export type LifecycleEvent =
  | { type: "method.updated"; method: string; code: string | null }
  | { type: "message.completed"; finishReason?: string; message?: string | null; backgroundTasksPending?: boolean; internalRecovery?: boolean }
  | { type: "result.completed"; result: unknown; backgroundTasksPending?: boolean }
  | { type: "action.requested"; callId: string; connection: string | null; operationFingerprint: string | null; browser: boolean }
  | { type: "action.failed"; message: string; outcome: AutomationRunActionFailure["outcome"]; connection?: string; actionCallId?: string; dependencyNeedsOwner?: boolean; dependencyFailureCode?: string; operationKey?: string; connector?: true }
  | { type: "action.recovered"; operationKey: string }
  | { type: "action.other_result" }
  | { type: "action.completed"; callId: string; effect: "read" | "write"; operationFingerprint: string | null; browser: boolean }
  | { type: "action.succeeded"; verificationReadCallId: string; connection?: string | null; browser?: true }
  | { type: "input.requested"; turnId?: string; requests?: readonly { requestId?: string; kind?: string; prompt?: string }[] }
  | { type: "authorization.required" }
  | { type: "access.waiting"; callId: string }
  | { type: "browser.sign_in_required"; callId?: string; origin?: string; outcomeUnknown?: boolean }
  | { type: "browser.login_removed"; callId?: string; outcomeUnknown?: boolean }
  | { type: "browser.reuse_unsupported"; callId?: string; outcomeUnknown?: boolean }
  | { type: "browser.egress_unavailable"; callId?: string; message?: string; outcomeUnknown?: boolean }
  | { type: "browser.outcome_unknown"; callId?: string }
  | { type: "turn.failed" | "session.failed"; code?: string; message?: string }
  | { type: "turn.completed"; sequence: number; leaseProof: string; backgroundTasksPending?: boolean }
  | { type: "turn.cancelled" | "session.completed" };

export interface AutomationDefinitionLifecycleDependencies {
  partialOutput?: typeof recordActiveAutomationDefinitionPartialOutput;
  complete: typeof completeActiveAutomationDefinitionRun;
  fanout: typeof fanoutAutomationDefinitionDeliveries;
  getRun: typeof getActiveAutomationDefinitionRun;
  checkpoint?(input: {
    orgId: string;
    runId: string;
    leaseToken: string;
    recoveryState: AutomationDefinitionRecoveryState;
  }): Promise<boolean>;
  wait?: typeof markActiveAutomationDefinitionRunWaiting;
  setConsoleStatus(input: { orgId: string; sessionId: string; status: "done" | "failed"; sequence: number }): Promise<void>;
  settle: typeof settleActiveAutomationDefinitionRun;
  /** Parks the run on a card with no connector record, instead of failing it. */
  parkInputWait?: typeof parkActiveAutomationDefinitionInputWait;
  resumeInputWait?: typeof resumeActiveAutomationDefinitionInputWait;
  stopHeartbeat: (state: AutomationDefinitionChannelState) => void;
  observe?(input: AutomationTelemetryInput): void;
  /** Tells the owner outside the console when a run waits on them or stops on something they must fix. */
  notifyOwner?: typeof notifyAutomationOwner;
  /** Puts a run whose turn failed before any tool call back in the queue once. */
  requeueAfterTurnFailure?: typeof requeueActiveAutomationDefinitionRunAfterTurnFailure;
  /** The approval-gated send this run was told to make and never attempted. */
  unsentApprovalSend?: typeof unsentApprovalSend;
  requeue?: typeof requeueActiveAutomationDefinitionRun;
  wakeQueue?: typeof wakeAutomationQueue;
}

const automationDefinitionLifecycleDependencies: AutomationDefinitionLifecycleDependencies = {
  partialOutput: recordActiveAutomationDefinitionPartialOutput,
  complete: completeActiveAutomationDefinitionRun,
  fanout: fanoutAutomationDefinitionDeliveries,
  getRun: getActiveAutomationDefinitionRun,
  checkpoint: saveActiveAutomationDefinitionResultRepairState,
  setConsoleStatus: setActiveAutomationConsoleStatus,
  settle: settleActiveAutomationDefinitionRun,
  parkInputWait: parkActiveAutomationDefinitionInputWait,
  resumeInputWait: resumeActiveAutomationDefinitionInputWait,
  stopHeartbeat: stopAutomationDefinitionLeaseHeartbeat,
  notifyOwner: notifyAutomationOwner,
  requeueAfterTurnFailure: requeueActiveAutomationDefinitionRunAfterTurnFailure,
  unsentApprovalSend,
  requeue: requeueActiveAutomationDefinitionRun
};

/**
 * A report bound for an email destination that asks the owner before each
 * send must be sent by the run itself. Measured on Preview: the 20:21 status
 * email returned a complete report as failed and never made the send, so the
 * owner got no card and the email destination failed. Such a run goes back to
 * the queue once, told exactly which send to make; a send the run attempted
 * (approved, declined or failed) is left to the ordinary rules.
 */
async function requeueForUnsentApprovalSend(state: AutomationDefinitionChannelState, dependencies: AutomationDefinitionLifecycleDependencies, report: string,
  taskOutcome: { status: "completed" | "failed"; errorCode: string | null; blocker?: Parameters<typeof automationBlockerErrorCode>[0] } = { status: "completed", errorCode: null }): Promise<boolean> {
  if (!dependencies.unsentApprovalSend || !dependencies.requeue) return false;
  const run = await dependencies.getRun(state.tenantId!, state.runId!);
  if (!run || run.status !== "running") return false;
  const saved = run.resultRepairState as { reportSend?: { destinationId: string; report: string; reportDeliveryKey: string };
    reportSendDestinations?: Record<string, unknown> } | null;
  const current = saved?.reportSend;
  if (current && current.reportDeliveryKey === `automation-definition:${run.runId}:${current.destinationId}`) report = current.report;
  const excluded = [...new Set([...Object.keys(saved?.reportSendDestinations ?? {}), ...(current ? [current.reportDeliveryKey] : [])])];
  const send = await dependencies.unsentApprovalSend(run, report, excluded).catch(() => null);
  if (send === null || send.arguments === undefined) return false;
  const deliveryKey = send.reportDeliveryKey;
  if (!deliveryKey) return false;
  const destination = run.definition.destinations.find(destination => deliveryKey === `automation-definition:${run.runId}:${destination.destinationId}`);
  if (!destination) return false;
  if (deliveryKey === current?.reportDeliveryKey || Object.hasOwn(saved?.reportSendDestinations ?? {}, deliveryKey)) return false;
  await checkpointAutomationDeliveryArtifacts(state, dependencies);
  await checkpointAutomationDefinitionRecoveryState(state, dependencies, true);
  const requeued = await dependencies.requeue({ orgId: state.tenantId!, runId: state.runId!, leaseToken: state.leaseToken!, reason: "delivery_incomplete",
    reportSend: { destinationId: destination.destinationId, connection: send.connection, tool: send.tool, target: send.target, subject: send.subject, report, arguments: send.arguments, taskOutcome },
    message: `The report was ready but the email to ${send.target} was not sent, and that destination asks the owner before each send. Send the same report now with \`run\`, connection ${JSON.stringify(send.connection)}, tool ${JSON.stringify(send.tool)}, to ${JSON.stringify(send.target)}, subject ${JSON.stringify(send.subject)}, wait for the owner's answer, then return the same result. Do not redo the rest of the task.` });
  if (requeued) dependencies.stopHeartbeat(state);
  return requeued;
}

function taskFailureCode(state: AutomationDefinitionChannelState, blocker: Parameters<typeof automationBlockerErrorCode>[0]): string {
  return (state.unexpectedActionFailure === true || state.recoverableActionFailures?.length ? null : automationBlockerErrorCode(blocker))
    ?? (state.onlyOwnerActionFailures === true ? "automation_dependency_failed" : "automation_action_failed");
}

/** Sending the report is a continuation of the task, not a new successful task. */
async function settleSavedTaskReport(state: AutomationDefinitionChannelState, dependencies: AutomationDefinitionLifecycleDependencies): Promise<boolean> {
  if ((state.seenRepairAttempts ?? 0) === 0) return false;
  const run = await dependencies.getRun(state.tenantId!, state.runId!);
  const send = (run?.resultRepairState as AutomationDefinitionResultRepairState | null)?.reportSend;
  if (!run || run.status !== "running" || run.leaseToken !== state.leaseToken || !send || send.reportDeliveryKey !== `automation-definition:${run.runId}:${send.destinationId}`
    || !send.taskOutcome) return false;
  if (send.taskOutcome.status === "failed") {
    await failAutomationDefinitionLifecycle(state, send.taskOutcome.errorCode ?? "automation_action_failed", send.report, dependencies,
      { finalOutput: send.report, deliver: true }, false);
  } else await completeAutomationDefinitionLifecycle(state, { canonicalResult: send.report, deliver: true }, dependencies, false);
  return true;
}

/** A closed recipient's card advances delivery without another model turn. */
export async function continueClosedAutomationReport(run: Pick<AutomationDefinitionRun,
  "orgId" | "automationId" | "runId" | "leaseToken" | "resultRepairState" | "resultRepairAttempts">,
  dependencies = automationDefinitionLifecycleDependencies): Promise<boolean> {
  const send = (run.resultRepairState as AutomationDefinitionResultRepairState | null)?.reportSend;
  if (!run.leaseToken || !send?.taskOutcome || !(send.waitExpired || send.waitDeclined)
    || send.reportDeliveryKey !== `automation-definition:${run.runId}:${send.destinationId}`) return false;
  const state: AutomationDefinitionChannelState = { ...automationDefinitionRecoveryState(run.resultRepairState, true),
    tenantId: run.orgId, automationId: run.automationId, runId: run.runId, leaseToken: run.leaseToken,
    displayName: null, seenRepairAttempts: run.resultRepairAttempts };
  const advanced = await requeueForUnsentApprovalSend(state, dependencies, send.report, send.taskOutcome)
    || await settleSavedTaskReport(state, dependencies);
  // No model turn ran here, so no terminal channel event will wake the next
  // recipient or a sibling released by settlement.
  if (advanced) await (dependencies.wakeQueue ?? wakeAutomationQueue)(run.orgId, run.runId);
  return advanced;
}

export async function failAutomationModelStep(run: AutomationDefinitionRun, code: string, message: string,
  dependencies = automationDefinitionLifecycleDependencies): Promise<void> {
  await projectAutomationDefinitionLifecycle({ ...automationDefinitionRecoveryState(run.resultRepairState, true),
    tenantId: run.orgId, automationId: run.automationId, runId: run.runId,
    leaseToken: run.leaseToken, displayName: run.definition.name, seenRepairAttempts: run.resultRepairAttempts ?? 0 }, { type: "turn.failed", code, message }, dependencies);
}

async function checkpointAutomationDefinitionRecoveryState(
  state: AutomationDefinitionChannelState,
  dependencies: AutomationDefinitionLifecycleDependencies,
  required: boolean
): Promise<void> {
  if (dependencies.checkpoint === undefined) return;
  const saved = await dependencies.checkpoint({
    orgId: state.tenantId!,
    runId: state.runId!,
    leaseToken: state.leaseToken!,
    recoveryState: recoveryStateFromChannel(state, false)
  });
  if (required && !saved) throw new Error("agent write safety checkpoint could not be saved");
}

async function completeAutomationDefinitionLifecycle(
  state: AutomationDefinitionChannelState,
  result: { canonicalResult: string; deliver: boolean },
  dependencies: AutomationDefinitionLifecycleDependencies,
  restoreTaskReport = true
): Promise<void> {
  if (restoreTaskReport && await settleSavedTaskReport(state, dependencies)) return;
  await checkpointAutomationDeliveryArtifacts(state, dependencies, result.deliver);
  const completed = await dependencies.complete({
    orgId: state.tenantId!,
    runId: state.runId!,
    leaseToken: state.leaseToken!,
    canonicalResult: result.canonicalResult,
    deliver: result.deliver
  });
  if (completed.completed) dependencies.stopHeartbeat(state);
  const run = await dependencies.getRun(state.tenantId!, state.runId!);
  if (run) observeWorkflowTask(run);
  if (!completed.completed) return;
  if (run?.finalOutput) {
    await dependencies.fanout({
      orgId: state.tenantId!,
      owner: run.definition.owner,
      automationId: run.automationId,
      automationName: run.definition.name,
      avatarTone: run.definition.avatarTone,
      avatarShape: run.definition.avatarShape,
      sessionId: run.sessionId,
      canonicalResult: run.finalOutput,
      files: run.sessionId === null ? undefined : await automationRunArtifacts(
        state.tenantId!,
        state.deliveryArtifacts === undefined ? run.sessionId : automationDefinitionArtifactSourceSessionId(state, run.runId),
        state.turnStartedAt === undefined ? undefined : new Date(state.turnStartedAt),
        state.deliveryArtifacts
      ),
      deliveries: completed.deliveries,
      registry: directAutomationDestinationDeliveryRegistry,
      dependencies: { claim: claimActiveAutomationDefinitionDelivery, retry: retryActiveAutomationDefinitionDelivery, settle: settleActiveAutomationDefinitionDelivery }
    });
  }
  const settledRun = await dependencies.getRun(state.tenantId!, state.runId!);
  const telemetry = settledRun ? automationRunFinishedTelemetry(settledRun) : undefined;
  if (telemetry) (dependencies.observe ?? captureAutomationTelemetry)(telemetry);
  if (state.turnSequence !== undefined && settledRun?.sessionId !== null && (settledRun?.status === "completed" || settledRun?.status === "failed")) {
    await dependencies.setConsoleStatus({
      orgId: state.tenantId!,
      sessionId: settledRun.sessionId,
      status: settledRun.status === "completed" ? "done" : "failed",
      sequence: state.turnSequence
    });
  }
}

async function checkpointAutomationDeliveryArtifacts(
  state: AutomationDefinitionChannelState,
  dependencies: AutomationDefinitionLifecycleDependencies,
  deliver = true
): Promise<void> {
  if (dependencies.checkpoint === undefined) return;
  const run = await dependencies.getRun(state.tenantId!, state.runId!);
  if (!run || run.status !== "running" || run.leaseToken !== state.leaseToken
    || run.sessionId === null || run.definition.destinations.length === 0) return;
  if (!deliver && !(run.occurrence.source === "agent-mention" && run.occurrence.event === "invoked")) return;
  const saved = automationDefinitionRecoveryState(run.resultRepairState, false);
  if (saved.deliveryArtifacts !== undefined) {
    automationDefinitionArtifactSourceSessionId(saved, run.runId);
    state.deliveryArtifacts = saved.deliveryArtifacts;
    state.deliveryArtifactSource = saved.deliveryArtifactSource;
  } else {
    if (saved.deliveryArtifactSource !== undefined) throw new Error("agent delivery artifact source has no manifest");
    const startedAt = saved.turnStartedAt ?? state.turnStartedAt;
    if (startedAt === undefined) throw new Error("agent delivery artifact window is unavailable");
    state.deliveryArtifacts = await automationRunArtifactManifest(run.orgId, run.sessionId, new Date(startedAt));
    state.deliveryArtifactSource = { runId: run.runId, sessionId: run.sessionId };
  }
  await checkpointAutomationDefinitionRecoveryState(state, dependencies, true);
}

/**
 * An unattended run that raises cards waits for the person instead of failing.
 * One wait covers every card the turn raised, and the person's answer, or the
 * deadline, ends it.
 */
async function parkAutomationDefinitionInputWait(
  state: AutomationDefinitionChannelState,
  requests: readonly { requestId?: string; kind?: string; prompt?: string }[] | undefined,
  dependencies: AutomationDefinitionLifecycleDependencies,
  turnId?: string
): Promise<boolean> {
  const named = (requests ?? []).flatMap(request => request.requestId ? [{ requestId: request.requestId, kind: request.kind?.trim() || "input",
    prompt: request.prompt?.replace(/\s+/gu, " ").trim() }] : []);
  if (named.length === 0 || named.length !== requests?.length || dependencies.parkInputWait === undefined || state.conversationalMention === true) return false;
  const run = await dependencies.getRun(state.tenantId!, state.runId!);
  if (run?.status !== "running" || run.leaseToken !== state.leaseToken || run.sessionId === null) return false;
  const parked = await dependencies.parkInputWait({
    orgId: state.tenantId!, runId: state.runId!, leaseToken: state.leaseToken!, sessionId: run.sessionId,
    ...(turnId ? { turnId } : {}),
    requests: named.map(request => ({ requestId: request.requestId, kind: request.kind, ...(request.prompt ? { prompt: request.prompt } : {}) }))
  });
  if (parked) {
    const parkedRun = await dependencies.getRun(state.tenantId!, state.runId!);
    state.accessWaitExecutionId = parkedRun?.accessWaitExecutionId ?? automationInputWaitId(named.map(request => request.requestId));
    const prompt = named.find(request => request.prompt)?.prompt;
    await dependencies.notifyOwner?.({ orgId: run.orgId, automationId: run.automationId, agentName: run.definition.name,
      owner: run.definition.owner, destinations: run.definition.destinations, runId: run.runId,
      key: `wait:${state.accessWaitExecutionId}`, kind: named.some(request => request.kind === "question") ? "question" : "approval",
      ...(prompt ? { detail: prompt } : {}) });
  }
  return parked;
}

/** The session raised real work again, so the person answered: end the wait. */
async function resumeAutomationDefinitionInputWaitOnActivity(
  state: AutomationDefinitionChannelState,
  dependencies: AutomationDefinitionLifecycleDependencies
): Promise<void> {
  const waitId = state.accessWaitExecutionId;
  if (!waitId?.startsWith(AUTOMATION_INPUT_WAIT_PREFIX) || dependencies.resumeInputWait === undefined) return;
  const run = await dependencies.getRun(state.tenantId!, state.runId!);
  if (run?.status !== "running" || run.leaseToken !== state.leaseToken || run.sessionId === null) return;
  if (run.accessWaitExecutionId === null) { delete state.accessWaitExecutionId; return; }
  if (run.accessWaitExecutionId !== waitId) return;
  const resumed = await dependencies.resumeInputWait({
    orgId: state.tenantId!, runId: state.runId!, leaseToken: state.leaseToken!, sessionId: run.sessionId,
    requestIds: automationInputWaitRequestIds(waitId)
  });
  if (resumed) delete state.accessWaitExecutionId;
}

async function failAutomationDefinitionLifecycle(
  state: AutomationDefinitionChannelState,
  errorCode: string,
  errorMessage: string | undefined,
  dependencies: AutomationDefinitionLifecycleDependencies,
  report: { finalOutput: string; deliver: boolean } | null = {
    finalOutput: "This run stopped before Puffle could produce a final report. Actions already taken may still have happened. Review the run in Puffle before retrying.",
    deliver: true
  },
  restoreTaskReport = true
): Promise<void> {
  // Every terminal delivery-phase error keeps the finished task's report.
  // An explicit cancellation still stops delivery as the owner requested.
  if (restoreTaskReport && errorCode !== "automation_cancelled" && await settleSavedTaskReport(state, dependencies)) return;
  if (report?.deliver) {
    try {
      await checkpointAutomationDeliveryArtifacts(state, dependencies);
    } catch {
      // Preserve the terminal failure without sending an unknown attachment selection.
      report = { ...report, deliver: false };
    }
  }
  const settled = await dependencies.settle({
    orgId: state.tenantId!,
    runId: state.runId!,
    leaseToken: state.leaseToken!,
    status: "failed",
    errorCode,
    errorMessage,
    ...(report === null ? {} : { finalOutput: report.finalOutput, deliver: report.deliver })
  });
  dependencies.stopHeartbeat(state);
  if (!settled) return;
  const run = await dependencies.getRun(state.tenantId!, state.runId!);
  const telemetry = run ? automationRunFinishedTelemetry(run) : undefined;
  if (telemetry) (dependencies.observe ?? captureAutomationTelemetry)(telemetry);
  if (state.turnSequence !== undefined && run?.status === "failed" && run.sessionId !== null) {
    await dependencies.setConsoleStatus({
      orgId: state.tenantId!, sessionId: run.sessionId, status: "failed", sequence: state.turnSequence
    });
  }
  if (run?.finalOutput && run.deliveries.length > 0) {
    await dependencies.fanout({
      orgId: state.tenantId!, owner: run.definition.owner,
      automationId: run.automationId, automationName: run.definition.name, avatarTone: run.definition.avatarTone,
      avatarShape: run.definition.avatarShape, sessionId: run.sessionId, canonicalResult: run.finalOutput,
      files: run.sessionId === null ? undefined : await automationRunArtifacts(
        state.tenantId!,
        state.deliveryArtifacts === undefined ? run.sessionId : automationDefinitionArtifactSourceSessionId(state, run.runId),
        state.turnStartedAt === undefined ? undefined : new Date(state.turnStartedAt),
        state.deliveryArtifacts
      ),
      deliveries: run.deliveries, registry: directAutomationDestinationDeliveryRegistry,
      dependencies: { claim: claimActiveAutomationDefinitionDelivery, retry: retryActiveAutomationDefinitionDelivery, settle: settleActiveAutomationDefinitionDelivery }
    });
  }
  // Only the owner can clear these, and the run history is easy to miss. A
  // person asking in a chat already sees the answer there.
  if (run?.status === "failed" && automationFailureClass(errorCode) === "needs_owner" && run.occurrence.source !== "agent-mention") {
    await dependencies.notifyOwner?.({ orgId: run.orgId, automationId: run.automationId, agentName: run.definition.name,
      owner: run.definition.owner, destinations: report?.deliver && run.deliveries.length > 0 ? [] : run.definition.destinations,
      runId: run.runId, key: "blocked", kind: "blocked", ...(errorMessage ? { detail: errorMessage } : {}) });
  }
}

/**
 * Projects turn events onto the run ledger for the job this agent is running.
 *
 * `turnRunId` is the run id carried by the verified principal of the turn the
 * event came from. Turn-scoped events (results, actions, input and
 * authorization requests, turn outcomes) only apply to the ledger when it
 * matches the run the state names: the agent's session is shared with the
 * owner's replies, and a person's turn must never settle someone else's job.
 * Session-scoped events stay gated on state alone because only one run of an
 * automation can be running, and every ledger write is lease- and
 * status-fenced regardless.
 */
export async function projectAutomationDefinitionLifecycle(
  state: AutomationDefinitionChannelState,
  event: LifecycleEvent,
  dependencies: AutomationDefinitionLifecycleDependencies = automationDefinitionLifecycleDependencies,
  turnRunId?: string | null
): Promise<void> {
  // Eve swallows a channel handler's error, so a database failure while a
  // final message is recorded would leave turn.completed to report a turn
  // that answered as one that did not. The message is kept until its
  // projection returns, and the turn's end records it again if it never did.
  const unsettled = state.unsettledTurnMessage;
  if (event.type === "turn.completed" && unsettled !== undefined
    && unsettled.runId === state.runId && unsettled.sequence === event.sequence) {
    await projectLifecycleEvent(state, { type: "message.completed", finishReason: unsettled.finishReason,
      message: unsettled.message, internalRecovery: unsettled.internalRecovery }, dependencies, turnRunId);
    delete state.unsettledTurnMessage;
  }
  const finalMessage = event.type === "message.completed" && event.finishReason !== "tool-calls"
    && !event.backgroundTasksPending && state.runId !== null && state.turnSequence !== undefined;
  if (finalMessage) state.unsettledTurnMessage = { runId: state.runId!, sequence: state.turnSequence!,
    ...(event.finishReason === undefined ? {} : { finishReason: event.finishReason }),
    message: event.message ?? null, ...(event.internalRecovery ? { internalRecovery: true } : {}) };
  await projectLifecycleEvent(state, event, dependencies, turnRunId);
  if (finalMessage) delete state.unsettledTurnMessage;
}

async function projectLifecycleEvent(
  state: AutomationDefinitionChannelState,
  event: LifecycleEvent,
  dependencies: AutomationDefinitionLifecycleDependencies,
  turnRunId?: string | null
): Promise<void> {
  if (!state.tenantId || !state.runId || !state.leaseToken) return;
  const sessionScoped = event.type === "session.failed" || event.type === "session.completed";
  if (!sessionScoped && turnRunId !== undefined && turnRunId !== state.runId) return;
  if (event.type === "message.completed" && !event.internalRecovery && turnRunId === state.runId
    && event.message?.trim() && !parseAutomationDefinitionResult(event.message)) {
    await dependencies.partialOutput?.({ orgId: state.tenantId, runId: state.runId,
      leaseToken: state.leaseToken, message: event.message });
  }
  // A background launch/report ends a turn, not the work owned by this run.
  // Eve will deliver the settled task results into the normal parent loop.
  if ((event.type === "message.completed" || event.type === "result.completed" || event.type === "turn.completed")
    && event.backgroundTasksPending) return;
  if (event.type === "message.completed" && event.finishReason !== "tool-calls") {
    const result = parseAutomationDefinitionResult(event.message);
    if (result) event = { type: "result.completed", result };
  }
  if (event.type === "turn.completed") {
    // Persistent sessions do not necessarily end when one turn does. A turn
    // without its required result must not leave an apparently live run behind.
    if (event.sequence !== state.turnSequence || event.leaseProof !== automationLeaseProof(state.leaseToken)) return;
    const run = await dependencies.getRun(state.tenantId, state.runId);
    if (run?.status !== "running" || run.leaseToken !== state.leaseToken || run.accessWaitExecutionId
      || run.errorCode === "input_requested" || run.errorCode === "authorization_required") return;
    await failAutomationDefinitionLifecycle(state, "automation_empty_delivery", "The agent turn ended without returning a result.", dependencies);
    return;
  }
  if (event.type === "action.requested") state.actionRequested = true;
  if (event.type === "action.requested" || event.type === "result.completed") {
    await resumeAutomationDefinitionInputWaitOnActivity(state, dependencies);
  }
  if (event.type === "access.waiting" || event.type === "input.requested" || event.type === "authorization.required" || event.type === "turn.cancelled" || (state.accessWaitExecutionId && (
      event.type === "result.completed" || event.type === "message.completed"
      || event.type === "turn.failed" || event.type === "session.failed" || event.type === "session.completed"))) {
    const run = await dependencies.getRun(state.tenantId, state.runId);
    if (run?.status === "running" && run.leaseToken === state.leaseToken && run.accessWaitExecutionId) {
      state.accessWaitExecutionId = run.accessWaitExecutionId;
      if (event.type === "input.requested" && run.accessWaitExecutionId.startsWith(AUTOMATION_INPUT_WAIT_PREFIX)) {
        await parkAutomationDefinitionInputWait(state, event.requests, dependencies, event.turnId);
        return;
      }
      const callId = event.type === "access.waiting" ? event.callId : run.accessWaitCallId;
      if (callId) {
        const { [callId]: _waiting, ...remaining } = state.pendingWriteRequirements ?? {};
        state.pendingWriteRequirements = remaining;
        await checkpointAutomationDefinitionRecoveryState(state, dependencies, true);
      }
      return;
    }
    delete state.accessWaitExecutionId;
    if ((run?.status === "failed" || run?.status === "completed")
      && (event.type !== "turn.cancelled" || run.errorCode === "automation_cancelled" && run.leaseToken === state.leaseToken)) {
      dependencies.stopHeartbeat(state);
      if (state.turnSequence !== undefined && run.sessionId !== null) await dependencies.setConsoleStatus({
        orgId: state.tenantId, sessionId: run.sessionId, status: run.status === "failed" ? "failed" : "done", sequence: state.turnSequence
      });
      return;
    }
    if (event.type === "access.waiting") return;
  }
  if (event.type === "result.completed") {
    const result = parseAutomationDefinitionResult(event.result);
    if (result === null) {
      if (await settleSavedTaskReport(state, dependencies)) return;
      await failAutomationDefinitionLifecycle(
        state,
        "automation_result_invalid",
        "The agent returned an invalid result.",
        dependencies
      );
      return;
    }
    if (result.deliver && (result.outcome === "completed" || result.outcome === "failed")
      && await requeueForUnsentApprovalSend(state, dependencies, result.finalOutput,
        { status: result.outcome, errorCode: result.outcome === "failed" ? taskFailureCode(state, result.blocker) : null,
          ...(result.blocker === undefined ? {} : { blocker: result.blocker }) })) return;
    if (result.outcome === "failed") {
      if (await settleSavedTaskReport(state, dependencies)) return;
      /* The model only explains a failure. Browser failure classes come from
         the browser tool's own results, projected above as browser.* events. */
      await failAutomationDefinitionLifecycle(
        state,
        // A blocker the owner can clear never hides a tool failure they cannot.
        taskFailureCode(state, result.blocker),
        result.finalOutput,
        dependencies,
        { finalOutput: result.finalOutput, deliver: result.deliver }
      );
      return;
    }
    // Retained workflows may still return the old verification-only result.
    // Ask them to finish the task, without opening another proof phase.
    if (result.outcome === "verified" || result.outcome === "account_verified") {
      await failAutomationDefinitionLifecycle(state, "automation_action_failed", "The checks finished but the original task remains incomplete.", dependencies);
      return;
    }
    await completeAutomationDefinitionLifecycle(state, { canonicalResult: result.finalOutput, deliver: result.deliver }, dependencies);
    return;
  }
  // Tool errors remain visible to the model in the same turn. They do not
  // transfer task ownership to a separate browser recovery state machine.
  if (event.type === "browser.outcome_unknown") {
    state.onlyOwnerActionFailures = false;
    state.unexpectedActionFailure = true;
    await checkpointAutomationDefinitionRecoveryState(state, dependencies, false);
    return;
  }
  if (event.type === "method.updated") return; // Historical workflow event.
  if (event.type === "browser.sign_in_required" || event.type === "browser.reuse_unsupported" || event.type === "browser.egress_unavailable") return;
  if (event.type === "browser.login_removed") {
    await failAutomationDefinitionLifecycle(state, "browser_login_removed",
      "Website access was removed by its owner. This run stopped without reopening the website. Update the task before its next scheduled occurrence.", dependencies);
    return;
  }
  if (event.type === "action.failed") {
    const ownerOnly = event.dependencyNeedsOwner === true && expectedOwnerDependencyFailure(event.dependencyFailureCode)
      && (event.outcome === "not_started" || event.outcome === "side_effect_free");
    state.onlyOwnerActionFailures = state.onlyOwnerActionFailures !== false && ownerOnly;
    if (!ownerOnly) {
      if (event.connector && event.outcome === "not_started" && event.operationKey && (state.recoverableActionFailures?.length ?? 0) < 64) {
        state.recoverableActionFailures = [...new Set([...(state.recoverableActionFailures ?? []), event.operationKey])];
      } else state.unexpectedActionFailure = true;
    }
    await checkpointAutomationDefinitionRecoveryState(state, dependencies, false);
    return;
  }
  if (event.type === "action.recovered") {
    state.recoverableActionFailures = state.recoverableActionFailures?.filter(key => key !== event.operationKey);
    await checkpointAutomationDefinitionRecoveryState(state, dependencies, false);
    return;
  }
  if ((event.type === "action.other_result" || event.type === "action.completed" || event.type === "action.succeeded") && state.onlyOwnerActionFailures !== false) {
    state.onlyOwnerActionFailures = false;
    await checkpointAutomationDefinitionRecoveryState(state, dependencies, false);
  }
  if (event.type === "action.other_result") return;
  // Compatibility for events already checkpointed by older workflows.
  if (event.type === "action.requested" || event.type === "action.completed" || event.type === "action.succeeded") return;
  if (event.type === "message.completed") {
    if (event.finishReason === "tool-calls") return;
    // Every trigger uses the ordinary chat completion path. Execution receipts
    // remain durable, but do not veto recording the model's final report.
    const answer = event.message?.trim();
    if (answer) {
      // A plain final report is delivered too, so it gets the same check.
      if (await requeueForUnsentApprovalSend(state, dependencies, answer)) return;
      await completeAutomationDefinitionLifecycle(state, { canonicalResult: answer, deliver: true }, dependencies);
      return;
    }
    if (await settleSavedTaskReport(state, dependencies)) return;
    await failAutomationDefinitionLifecycle(
      state,
      "automation_empty_delivery",
      "The agent ended without running its configured action.",
      dependencies
    );
    return;
  }
  if (event.type === "turn.failed" || event.type === "session.failed") {
    if (await settleSavedTaskReport(state, dependencies)) return;
    if (event.code && ["billing_paused", "tenant_suspended", "codex_unavailable", "claude_unavailable", "byok_unavailable"].includes(event.code)) {
      // The owner has to act, so the report names what they need to fix.
      await failAutomationDefinitionLifecycle(state, event.code, event.message, dependencies, event.message ? {
        finalOutput: `This run stopped: ${event.message.replace(/\.?$/, ".")} Actions already taken may still have happened. Review the run in Puffle before retrying.`,
        deliver: true
      } : undefined);
      return;
    }
    const errorCode = event.code === "model_unavailable" ? "model_unavailable"
      : event.type === "turn.failed" ? "automation_turn_failed" : "automation_session_failed";
    // Measured on Preview: "Puffle could not read your saved model choice"
    // failed a scheduled check before it did anything. A turn that asked for
    // no tool call did nothing, so it gets one more attempt from the queue.
    if (errorCode === "automation_turn_failed" && !state.actionRequested && !state.writeAttempted
      && await dependencies.requeueAfterTurnFailure?.({ orgId: state.tenantId, runId: state.runId, leaseToken: state.leaseToken,
        message: `The first attempt failed before doing anything: ${event.message?.slice(0, 400) ?? "the turn failed"}` })) {
      dependencies.stopHeartbeat(state);
      return;
    }
    await failAutomationDefinitionLifecycle(state, errorCode, event.message?.slice(0, 500), dependencies);
    return;
  }
  if (event.type === "input.requested" || event.type === "authorization.required") {
    // A card the person can answer parks the run under a wait that records the answer and
    // gives it to Eve as the agent. Anything else keeps the run leased and waiting by error
    // code, which the next agent step resumes.
    if (event.type === "input.requested" && await parkAutomationDefinitionInputWait(state, event.requests, dependencies, event.turnId)) return;
    if (await (dependencies.wait ?? markActiveAutomationDefinitionRunWaiting)({
      orgId: state.tenantId, runId: state.runId, leaseToken: state.leaseToken,
      errorCode: event.type === "input.requested" ? "input_requested" : "authorization_required"
    })) dependencies.stopHeartbeat(state);
    return;
  }
  await failAutomationDefinitionLifecycle(state, event.type === "turn.cancelled"
    ? "automation_cancelled" : "automation_session_completed_without_output", undefined, dependencies,
    event.type === "turn.cancelled" ? null : undefined);
}
