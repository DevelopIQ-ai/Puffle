import type { AutomationDefinitionRun } from "@puffle/memory";
import type { ChannelFrom, ChannelResolveSession } from "eve/channels";
import type { Delivery, Session } from "eve/sessions";
import { AutomationEmailAuthorizationUnavailableError, authorizeAutomationMemberOrganization } from "../lib/automation-run-auth.ts";
import { captureAutomationTelemetry, automationRunStartedTelemetry, type AutomationTelemetryInput } from "../lib/automation-telemetry.ts";
import { automationDestinationsNeedingApproval } from "../lib/automation-definition-delivery.ts";
import { automationRunUsesHistoryWindow } from "../lib/automation-history-window.ts";
import {
  automationDefinitionTelemetryPrincipal,
  automationDefinitionRecoveryState,
  automationDefinitionSessionAddress,
  composeAutomationDefinitionMessage,
  recoveryStateFromChannel,
  type AutomationDefinitionChannelState
} from "./session.ts";
import {
  activeAutomationHasEarlierFinishedRun,
  attachActiveAutomationDefinitionSession,
  continueActiveAutomationDefinitionSession,
  exposeActiveAutomationDefinitionSession,
  failActiveAutomationDefinitionRunForUnavailableOwner,
  markActiveAutomationDefinitionRunRunning,
  renewActiveAutomationDefinitionRunLease,
  saveActiveAutomationDefinitionResultRepairState,
  setActiveAutomationConsoleStatus,
  settleActiveAutomationDefinitionRun
} from "./ledger.ts";

type DirectRun = Pick<AutomationDefinitionRun,
  "orgId" | "runId" | "automationId" | "definition" | "occurrence" | "leaseToken" | "createdAt"
  | "resultRepairAttempts" | "resultRepairReason" | "resultRepairMessage" | "resultRepairState">;

export interface AutomationDefinitionStartDependencies {
  settle?: typeof settleActiveAutomationDefinitionRun;
  from: ChannelFrom<AutomationDefinitionChannelState>;
  resolveSession: ChannelResolveSession;
  markRunning(input: { orgId: string; runId: string; leaseToken: string }): Promise<boolean>;
  attach(input: { orgId: string; runId: string; leaseToken: string; sessionId: string }): Promise<boolean>;
  exposeSession(input: { orgId: string; sessionId: string; ownerPrincipalId: string; title: string }): Promise<void>;
  continueSession?(input: { orgId: string; from: string; to: string }): Promise<boolean>;
  settleConsoleChat?(input: { orgId: string; sessionId: string; status: "done" | "failed"; sequence: number }): Promise<void>;
  heartbeat?: (state: AutomationDefinitionChannelState) => void;
  stopHeartbeat?: (state: AutomationDefinitionChannelState) => void;
  authorizeInferenceOwner(orgId: string, owner: { clerkUserId: string; clerkOrganizationId: string }): Promise<void>;
  failUnavailableOwner(input: { orgId: string; automationId: string; runId: string; owner: { principalId: string; clerkOrganizationId: string } }): Promise<boolean>;
  observe?(input: AutomationTelemetryInput): void;
  prepareBrowserRecovery?(run: DirectRun): Promise<string | void>;
  approvalSends?: typeof automationDestinationsNeedingApproval;
  earlierFinishedRun?: typeof activeAutomationHasEarlierFinishedRun;
  checkpoint?: typeof saveActiveAutomationDefinitionResultRepairState;
}

export async function startAutomationDefinitionRun(run: DirectRun, dependencies: AutomationDefinitionStartDependencies): Promise<Session> {
  return (await admitAutomationDefinitionRun(run, dependencies)).session;
}

export async function deliverAutomationDefinitionRun(run: DirectRun, dependencies: AutomationDefinitionStartDependencies): Promise<Delivery> {
  return (await admitAutomationDefinitionRun(run, dependencies)).delivery;
}

async function admitAutomationDefinitionRun(run: DirectRun, dependencies: AutomationDefinitionStartDependencies): Promise<{ session: Session; delivery: Delivery }> {
  if (!run.leaseToken) throw new Error("claimed agent definition run is missing its lease token");
  try {
    await dependencies.authorizeInferenceOwner(run.orgId, {
      clerkUserId: run.definition.owner.principalId,
      clerkOrganizationId: run.definition.owner.clerkOrganizationId
    });
  } catch (cause) {
    if (cause instanceof AutomationEmailAuthorizationUnavailableError) throw cause;
    const failed = await dependencies.failUnavailableOwner({
      orgId: run.orgId,
      automationId: run.automationId,
      runId: run.runId,
      owner: run.definition.owner
    });
    if (failed) (dependencies.observe ?? captureAutomationTelemetry)({
      event: "automation_run_finished",
      orgId: run.orgId,
      automationId: run.automationId,
      runId: run.runId,
      status: "failed",
      triggerType: run.definition.trigger?.type,
      triggerVersion: run.definition.trigger?.version,
      triggerSource: run.occurrence.source,
      triggerEvent: run.occurrence.event,
      errorCode: "automation_owner_membership_revoked",
      occurredAt: new Date()
    });
    throw cause;
  }
  const { version: _recoveryVersion, writeAttempted, ...savedRecovery } = automationDefinitionRecoveryState(
    run.resultRepairState,
    run.resultRepairAttempts > 0
  );
  const channelRecovery = { ...savedRecovery, ...(writeAttempted ? { writeAttempted: true } : {}) };
  const state: AutomationDefinitionChannelState = {
    tenantId: run.orgId,
    automationId: run.automationId,
    runId: run.runId,
    leaseToken: run.leaseToken,
    displayName: run.definition.titleGuidance || run.definition.name,
    seenRepairAttempts: run.resultRepairAttempts ?? 0,
    ...(run.occurrence.source === "agent-mention" ? { conversationalMention: true } : {}),
    ...(run.occurrence.source === "browser-recovery" && run.occurrence.event === "verify" ? { browserTaskRecovery: true,
      browserTaskRecoveryAccount: (run.occurrence.payload as { expectedAccount?: string }).expectedAccount } : {}),
    ...channelRecovery
  };
  dependencies.heartbeat?.(state);
  if (!await dependencies.markRunning({ orgId: run.orgId, runId: run.runId, leaseToken: run.leaseToken })) {
    dependencies.stopHeartbeat?.(state);
    throw new Error("agent definition run was no longer eligible for session startup");
  }
  let session: Session | undefined;
  let accountTargetId: string | void = undefined;
  try {
    if (run.occurrence.source === "browser-recovery") {
      const prepare = dependencies.prepareBrowserRecovery ?? (await import("../lib/automation-browser-task.ts")).prepareAutomationBrowserTask;
      accountTargetId = await prepare(run);
    }
    // A saved trigger uses the same conversation and ordinary tool loop.
    const address = automationDefinitionSessionAddress(run.automationId);
    const source = dependencies.from(address);
    // Send into the idle session first so Eve can hand it to this deployment.
    // A queued compact command makes that delivery busy and pins it to the old
    // owner. Eve's normal context-window compaction handles history in the turn.
    const auth = await automationDefinitionTelemetryPrincipal(run);
    // The verified run identity survives model steps and approval resumes.
    // A failed history lookup means missing history, never a new baseline.
    state.hasEarlierFinishedRun ??= automationRunUsesHistoryWindow(run.occurrence.source)
      ? await (dependencies.earlierFinishedRun ?? activeAutomationHasEarlierFinishedRun)(run.orgId, run.automationId, run.runId).catch(() => true)
      : true;
    if (!await (dependencies.checkpoint ?? saveActiveAutomationDefinitionResultRepairState)({
      orgId: run.orgId, runId: run.runId, leaseToken: run.leaseToken,
      recoveryState: recoveryStateFromChannel(state, false)
    })) throw new Error("agent first-run checkpoint could not be saved before startup");
    // An email destination whose send asks first is sent by the run itself,
    // where the owner can answer its approval card. Bounded: a slow catalog
    // only means delivery reports the destination as needing the owner.
    const approvalSends = run.occurrence.source === "agent-mention" ? [] : await Promise.race([
      (dependencies.approvalSends ?? automationDestinationsNeedingApproval)({ orgId: run.orgId, owner: run.definition.owner, runId: run.runId,
        automationName: run.definition.name, destinations: run.definition.destinations }).catch(() => []),
      new Promise<[]>(resolve => setTimeout(() => resolve([]), 10_000).unref?.())
    ]);
    const delivery = await source.send(
      composeAutomationDefinitionMessage(run),
      {
        auth: { ...auth, attributes: { ...auth.attributes,
          automationHasEarlierFinishedRun: String(state.hasEarlierFinishedRun),
          ...(approvalSends.length > 0 ? { automationApprovalSends: JSON.stringify(approvalSends.map(({ arguments: _arguments, ...send }) => send)) } : {}),
          ...(accountTargetId ? { automationBrowserAccountTarget: accountTargetId } : {}) } },
        state,
        // A trigger never implicitly answers a person's pending question.
        turnPolicy: "queue",
        title: state.displayName ?? undefined
      }
    );
    const owner = await dependencies.resolveSession(address);
    if (owner?.id !== delivery.sessionId) throw new Error("accepted automation session no longer owns its address");
    session = owner;
    if (!await dependencies.attach({
      orgId: run.orgId,
      runId: run.runId,
      leaseToken: run.leaseToken,
      sessionId: session.id
    })) {
      await session.cancel();
      throw new Error("agent definition run was no longer eligible for session attachment");
    }
    try {
      await dependencies.exposeSession({
        orgId: run.orgId,
        sessionId: session.id,
        ownerPrincipalId: run.definition.owner.principalId,
        title: state.displayName ?? run.definition.name
      });
      if (state.priorSessionId !== undefined && state.priorSessionId !== session.id) {
        await dependencies.continueSession?.({ orgId: run.orgId, from: state.priorSessionId, to: session.id });
      }
    } catch (cause) {
      await session.cancel();
      throw cause;
    }
    (dependencies.observe ?? captureAutomationTelemetry)(automationRunStartedTelemetry(run, session.id));
    return { session, delivery };
  } catch (cause) {
    dependencies.stopHeartbeat?.(state);
    const accountRequired = run.occurrence.source === "browser-recovery" && cause instanceof Error
      && "code" in cause && cause.code === "browser_account_verification_required";
    const errorCode = accountRequired ? "browser_sign_in_required" : "automation_session_start_failed";
    const message = cause instanceof Error ? cause.message.slice(0, 500) : "Agent session could not start.";
    const failed = await (dependencies.settle ?? settleActiveAutomationDefinitionRun)({
      orgId: run.orgId,
      runId: run.runId,
      leaseToken: run.leaseToken,
      status: "failed",
      errorCode,
      errorMessage: message
    });
    if (failed) {
      // A turn that began before startup lost eligibility already marked the
      // console chat running; settle it with the turn it belongs to.
      if (session !== undefined && state.turnSequence !== undefined) {
        await dependencies.settleConsoleChat?.({
          orgId: run.orgId, sessionId: session.id, status: "failed", sequence: state.turnSequence
        });
      }
      (dependencies.observe ?? captureAutomationTelemetry)({
        event: "automation_run_finished",
        orgId: run.orgId,
        automationId: run.automationId,
        runId: run.runId,
        status: "failed",
        triggerType: run.definition.trigger?.type,
        triggerVersion: run.definition.trigger?.version,
        triggerSource: run.occurrence.source,
        triggerEvent: run.occurrence.event,
        errorCode,
        occurredAt: new Date()
      });
    }
    throw cause;
  }
}

interface DirectAutomationHeartbeatTimer { unref?: () => void }
const directHeartbeatStops = new Map<string, () => void>();
const directHeartbeatKey = (state: AutomationDefinitionChannelState) => JSON.stringify([state.tenantId, state.runId]);

export function startAutomationDefinitionLeaseHeartbeat(
  state: AutomationDefinitionChannelState,
  dependencies: {
    renew: (input: { orgId: string; runId: string; leaseToken: string }) => Promise<boolean>;
    schedule?: (tick: () => void, intervalMs: number) => DirectAutomationHeartbeatTimer;
    cancel?: (timer: DirectAutomationHeartbeatTimer) => void;
  } = { renew: renewActiveAutomationDefinitionRunLease }
): void {
  const { tenantId: orgId, runId, leaseToken } = state;
  if (!orgId || !runId || !leaseToken) return;
  const key = directHeartbeatKey(state);
  directHeartbeatStops.get(key)?.();
  const cancel = dependencies.cancel ?? (timer => clearInterval(timer as ReturnType<typeof setInterval>));
  let timer: DirectAutomationHeartbeatTimer;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (directHeartbeatStops.get(key) === stop) directHeartbeatStops.delete(key);
    cancel(timer);
  };
  const tick = () => { void dependencies.renew({ orgId, runId, leaseToken }).then(owned => { if (!owned) stop(); }).catch(() => {}); };
  timer = (dependencies.schedule ?? ((callback, intervalMs) => setInterval(callback, intervalMs)))(tick, 30_000);
  timer.unref?.();
  directHeartbeatStops.set(key, stop);
  tick();
}

export function stopAutomationDefinitionLeaseHeartbeat(state: AutomationDefinitionChannelState): void {
  directHeartbeatStops.get(directHeartbeatKey(state))?.();
}

export const automationDefinitionStartDependencies = {
  markRunning: markActiveAutomationDefinitionRunRunning,
  attach: attachActiveAutomationDefinitionSession,
  exposeSession: exposeActiveAutomationDefinitionSession,
  continueSession: continueActiveAutomationDefinitionSession,
  settleConsoleChat: setActiveAutomationConsoleStatus,
  heartbeat: startAutomationDefinitionLeaseHeartbeat,
  stopHeartbeat: stopAutomationDefinitionLeaseHeartbeat,
  authorizeInferenceOwner: authorizeAutomationMemberOrganization,
  failUnavailableOwner: failActiveAutomationDefinitionRunForUnavailableOwner
} as const;
