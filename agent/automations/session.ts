import { clerkUserAttributes } from "../lib/support-access.ts";
import {
  getAutomationDefinitionRun,
  memoryDbNow,
  saveAutomationDefinitionResultRepairState,
  withActiveTenant,
  withTenant,
  type AutomationDefinitionResultRepairState,
  type ChatArtifact,
  type AutomationDefinitionRun
} from "@puffle/memory";
import { automationLeaseProof, isAutomationPrincipal } from "../lib/automation-run-auth.ts";
import { postHogTelemetryConfig } from "../lib/posthog-telemetry-config.ts";
import { validTimeZone } from "../lib/timezone.ts";
import {
  MAX_AUTOMATION_TRIGGER_DATA_CHARACTERS,
  AUTOMATION_OCCURRENCE_INSTRUCTION,
  AUTOMATION_RESUME_INSTRUCTION,
  AUTOMATION_PLUGIN_ACCESS_INSTRUCTION,
  automationRunStartedLine,
  serializeAutomationTriggerData
} from "../lib/automation-message.ts";

/**
 * An automation's durable channel state. One automation owns one eve session:
 * the identity fields stay for the session's life, while the run fields name
 * the job whose turn is active right now. They are rotated by
 * activateAutomationDefinitionTurn at each delivery because eve applies send
 * options' state only when a session is created.
 */
export interface AutomationDefinitionChannelState {
  hasEarlierFinishedRun?: boolean;
  methodBlockers?: Record<string, string>;
  onlyOwnerActionFailures?: boolean;
  unexpectedActionFailure?: boolean;
  recoverableActionFailures?: string[];
  tenantId: string | null;
  automationId: string | null;
  runId: string | null;
  leaseToken: string | null;
  accessWaitExecutionId?: string;
  displayName: string | null;
  turnSequence?: number;
  /** Highest result_repair_attempts already promoted into this state. */
  seenRepairAttempts?: number;
  /** When the active run's first turn activated, stamped from the tenant
   *  database clock so it compares safely against chat_artifacts.created_at;
   *  scopes artifact delivery to files written by this run's own turns. */
  turnStartedAt?: string;
  deliveryArtifacts?: ChatArtifact[];
  deliveryArtifactSource?: { runId: string; sessionId: string };
  actionVerificationRequired?: boolean;
  untrackedActionUncertainty?: boolean;
  verificationReadCallId?: string;
  verificationReadCallIds?: string[];
  readOnlyActionCallIds?: string[];
  verificationRequirements?: Record<string, { connection: string | null; callIds: string[] }>;
  pendingWriteRequirements?: AutomationDefinitionResultRepairState["pendingWriteRequirements"];
  blockedOperationFingerprints?: string[];
  browserWriteAttempted?: boolean;
  browserContinuationProof?: string[];
  /** Legacy persisted proof keys, ignored by the ordinary task loop. */
  verificationAttemptReadCallIds?: string[];
  browserSignInOrigin?: string;
  verificationRequirementOverflow?: boolean;
  writeAttempted?: boolean;
  /** The current attempt asked for a tool call, so a failed turn may have done work. */
  actionRequested?: boolean;
  /** A person talking to the agent, answered as an ordinary conversation. */
  conversationalMention?: boolean;
  browserTaskRecovery?: boolean;
  browserTaskRecoveryAccount?: string;
  priorSessionId?: string;
  /** Legacy persisted marker from the permanent-unknown lifecycle rule. */
  actionOutcomeUnknown?: boolean;
  /** A turn's final message whose projection has not returned yet. */
  unsettledTurnMessage?: {
    runId: string; sequence: number; finishReason?: string; message: string | null; internalRecovery?: boolean;
  };
}

type DirectRun = Pick<AutomationDefinitionRun,
  "orgId" | "runId" | "automationId" | "definition" | "occurrence" | "leaseToken" | "createdAt"
  | "resultRepairAttempts" | "resultRepairReason" | "resultRepairMessage" | "resultRepairState">
  & Partial<Pick<AutomationDefinitionRun, "startedAt">>;

export type AutomationDefinitionRecoveryState = AutomationDefinitionResultRepairState & {
  turnStartedAt?: string;
  deliveryArtifacts?: ChatArtifact[];
  deliveryArtifactSource?: { runId: string; sessionId: string };
};

/**
 * The automation's one permanent conversation address. Every occurrence of
 * the same automation is delivered into this session, so its history is the
 * agent's memory of the job. A scheduled or webhook run's model sees only its
 * own turn plus a short record of earlier runs (`automation-history-window.ts`);
 * mentions and browser recovery see the whole history.
 */
export function automationDefinitionSessionAddress(automationId: string): string {
  return `automation:${automationId}`;
}

/**
 * The schedule's own zone, when this trigger has one. The scheduler already
 * fires the cron in this zone; the turn must use the same zone for its date.
 */
function scheduleTimeZone(trigger: unknown): string | undefined {
  if (typeof trigger !== "object" || trigger === null) return undefined;
  const candidate = trigger as { type?: unknown; config?: unknown };
  if (candidate.type !== "schedule" || typeof candidate.config !== "object" || candidate.config === null) return undefined;
  return validTimeZone((candidate.config as { timezone?: unknown }).timezone);
}

/**
 * Direct runs use the existing unattended automation identity. Browser access
 * is bounded to the verified definition owner and the exact leased run.
 */
export function automationDefinitionPrincipal(run: DirectRun) {
  const timezone = scheduleTimeZone(run.definition.trigger);
  const hasEarlierFinishedRun = (run.resultRepairState as { hasEarlierFinishedRun?: unknown } | null)?.hasEarlierFinishedRun;
  return {
    authenticator: "automation" as const,
    principalType: "service" as const,
    principalId: `automation:${run.automationId}`,
    attributes: {
      orgId: run.orgId,
      automationId: run.automationId,
      automationRevisionId: "direct",
      runId: run.runId,
      automationRepairAttempt: String(run.resultRepairAttempts ?? 0),
      ...(typeof hasEarlierFinishedRun === "boolean" ? { automationHasEarlierFinishedRun: String(hasEarlierFinishedRun) } : {}),
      automationLeaseProof: automationLeaseProof(run.leaseToken ?? ""),
      automationInferencePrincipalId: run.definition.owner.principalId,
      automationInferenceClerkOrganizationId: run.definition.owner.clerkOrganizationId,
      automationDefinitionModel: run.definition.model,
      ...(timezone === undefined ? {} : { timezone }),
      automationRuntimeDeliveryMode: run.definition.destinations.length > 0 ? "runtime_managed" : "history_only",
      ...(run.occurrence.source === "browser-recovery"
        ? { automationBrowserRecoverySourceSession: String((run.occurrence.payload as { sourceSessionId?: string }).sourceSessionId ?? ""),
          automationBrowserRecoveryAccountBinding: String((run.occurrence.payload as { accountBinding?: string }).accountBinding ?? "") } : {}),
      ...(run.occurrence.source === "agent-mention" && run.occurrence.event === "invoked" ? { automationNamedInvocation: "true" } : {}),
      clerkUserId: run.definition.owner.principalId,
      clerkOrganizationId: run.definition.owner.clerkOrganizationId,
      automationBrowserAuthorized: "true"
    }
  };
}

/** Attach the durable owner's verified profile so every event uses the trace's project. */
export async function automationDefinitionTelemetryPrincipal(run: DirectRun,
  lookup = async (userId: string) => clerkUserAttributes(userId)
) {
  const principal = automationDefinitionPrincipal(run);
  if (!postHogTelemetryConfig()) return principal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const profile: Record<string, string> = await Promise.race([
    lookup(run.definition.owner.principalId).catch(() => ({})),
    new Promise<Record<string, string>>(resolve => { timer = setTimeout(() => resolve({}), 1_500); })
  ]);
  if (timer) clearTimeout(timer);
  const attributes = Object.fromEntries(["personEmail", "full_name", "user_name"].flatMap(key =>
    typeof profile[key] === "string" ? [[key, profile[key]]] : []));
  return { ...principal, attributes: { ...principal.attributes, ...attributes,
    ...(attributes.personEmail ? {} : { telemetryOwnerUnknown: "true" }) } };
}

/** The run whose turn is live, from the verified principal that delivered it. */
export function automationDefinitionTurnRunId(principal: unknown): string | null {
  if (!isAutomationPrincipal(principal)) return null;
  const runId = (principal as { attributes?: Record<string, unknown> }).attributes?.runId;
  return typeof runId === "string" && runId.length > 0 ? runId : null;
}

/** Channel checkpoints carry task context, never browser authorization or proof. */
export function automationDefinitionRecoveryState(value: unknown, _repair: boolean): AutomationDefinitionRecoveryState {
  const saved = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  if (saved.deliveryArtifacts !== undefined && !Array.isArray(saved.deliveryArtifacts)) {
    throw new Error("agent delivery artifact manifest is invalid");
  }
  const source = saved.deliveryArtifactSource as AutomationDefinitionRecoveryState["deliveryArtifactSource"];
  if (source !== undefined && (!source || typeof source !== "object" || Array.isArray(source)
    || typeof source.runId !== "string" || !source.runId.trim()
    || typeof source.sessionId !== "string" || !source.sessionId.trim())) {
    throw new Error("agent delivery artifact source binding is invalid");
  }
  return { version: 1, writeAttempted: saved.writeAttempted === true,
    ...(typeof saved.hasEarlierFinishedRun === "boolean" ? { hasEarlierFinishedRun: saved.hasEarlierFinishedRun } : {}),
    ...(typeof saved.onlyOwnerActionFailures === "boolean" ? { onlyOwnerActionFailures: saved.onlyOwnerActionFailures } : {}),
    ...(saved.unexpectedActionFailure === true ? { unexpectedActionFailure: true } : {}),
    ...(Array.isArray(saved.recoverableActionFailures) ? { recoverableActionFailures: saved.recoverableActionFailures
      .filter((key): key is string => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)).slice(0, 64) } : {}),
    ...(typeof saved.turnStartedAt === "string" ? { turnStartedAt: saved.turnStartedAt } : {}),
    ...(Array.isArray(saved.deliveryArtifacts) ? { deliveryArtifacts: saved.deliveryArtifacts } : {}),
    ...(source !== undefined ? { deliveryArtifactSource: { runId: source.runId, sessionId: source.sessionId } } : {}),
    ...(typeof saved.priorSessionId === "string" && saved.priorSessionId ? { priorSessionId: saved.priorSessionId } : {}),
    ...(typeof saved.browserSignInOrigin === "string" ? { browserSignInOrigin: saved.browserSignInOrigin } : {}) };
}

export function automationDefinitionArtifactSourceSessionId(
  state: Pick<AutomationDefinitionRecoveryState, "deliveryArtifactSource">,
  runId: string
): string {
  if (!state.deliveryArtifactSource || state.deliveryArtifactSource.runId !== runId
    || typeof state.deliveryArtifactSource.sessionId !== "string" || !state.deliveryArtifactSource.sessionId.trim()) {
    throw new Error("agent delivery artifact source binding is invalid");
  }
  return state.deliveryArtifactSource.sessionId;
}

export function recoveryStateFromChannel(state: AutomationDefinitionChannelState, repair: boolean): AutomationDefinitionRecoveryState {
  return automationDefinitionRecoveryState(state, repair);
}

/**
 * The trigger data block a run's message carries. History matching also
 * recognizes its original form before queued schedule coverage was added.
 */
export function automationDefinitionTriggerData(run: Pick<DirectRun, "occurrence">, withDeliveryId = true): string {
  // deliveryId names this delivery; the runtime already refuses a repeat of
  // it, and an agent told to deduplicate needs it too.
  const occurrence = {
    source: run.occurrence.source,
    event: run.occurrence.event,
    ...(withDeliveryId ? { deliveryId: run.occurrence.deliveryId } : {}),
    occurredAt: run.occurrence.occurredAt,
    payload: run.occurrence.payload
  };
  const triggerData = serializeAutomationTriggerData(occurrence).replace(/</gu, "\\u003c");
  return triggerData.length > MAX_AUTOMATION_TRIGGER_DATA_CHARACTERS
    ? `${triggerData.slice(0, MAX_AUTOMATION_TRIGGER_DATA_CHARACTERS)}\n[trigger data truncated]`
    : triggerData;
}

/**
 * Every shape this run's trigger data block may have in saved history, newest
 * first. Legacy messages omit deliveryId. Queued schedules can gain coverage
 * metadata after a worker interruption, so also recognize the exact original
 * trigger without those additions. Keep the delivery identity, due time and
 * every other payload field when finding the first attempt's tool progress.
 */
export function automationDefinitionTriggerDataShapes(run: Pick<DirectRun, "occurrence">): string[] {
  const shapes = (occurrence: DirectRun["occurrence"]) => [
    automationDefinitionTriggerData({ occurrence }), automationDefinitionTriggerData({ occurrence }, false)
  ];
  const matching = shapes(run.occurrence);
  const payload = run.occurrence.payload;
  if (run.occurrence.source === "schedule" && payload !== null && typeof payload === "object"
    && !Array.isArray(payload) && (payload as Record<string, unknown>).laterScheduledTimesPassed === true) {
    const original = { ...payload } as Record<string, unknown>;
    delete original.previousRunStartedAt;
    matching.push(...shapes({ ...run.occurrence, payload: original }));
    delete original.laterScheduledTimesPassed;
    matching.push(...shapes({ ...run.occurrence, payload: original }));
  }
  return [...new Set(matching)];
}

export function composeAutomationDefinitionMessage(run: DirectRun): string {
  const triggerData = automationDefinitionTriggerData(run);
  return [
    ...((run.resultRepairAttempts ?? 0) > 0 ? [
      AUTOMATION_RESUME_INSTRUCTION, ""
    ] : run.occurrence.source !== "agent-mention" && run.occurrence.source !== "browser-recovery" ? [
      AUTOMATION_OCCURRENCE_INSTRUCTION, ""
    ] : []),
    // Runs looked the time up with a shell step, and one failed itself for not
    // knowing when it started. The start time is the run's, so it stays out
    // of the cached system prompt and out of the trigger block windowing matches.
    ...(run.startedAt ? [automationRunStartedLine(run.startedAt, run.occurrence), ""] : []),
    "<tenant_action>", run.definition.standingInstructions, "</tenant_action>", "",
    ...(run.definition.memory ? ["<agent_memory>", run.definition.memory, "</agent_memory>", ""] : []),
    ...(run.definition.appRequirements?.apps.length ? [
      AUTOMATION_PLUGIN_ACCESS_INSTRUCTION,
      "<required_plugin_access>", JSON.stringify(run.definition.appRequirements.apps).replace(/</gu, "\\u003c"), "</required_plugin_access>", ""
    ] : []),
    ...(run.occurrence.source === "agent-mention" && run.occurrence.event === "invoked" ? [
      "This turn is a named agent invocation. Answer the request in the untrusted trigger data using your standing instructions and existing history as context. Only repeat the scheduled task when the request asks for it. The response is delivered only to the invoking destination.", "",
      "For independent checks, batch read-only operations so one permission or sign-in problem does not stop the others. Report confirmed results as soon as they are available, before asking for any remaining permission. Keep unfinished checks next to their results with the exact service, account, and action needed. Use plain language. Never treat missing access as a failed check or claim a check passed without evidence. If the person skips an action, continue independent work and include that skipped item in the report. Do not repeat completed actions.",
      "In the final report, put the useful results first. For each unfinished check, give one short next step. Leave internal tool steps and runtime troubleshooting out unless the person asks for them.", ""
    ] : []),
    ...(run.occurrence.source === "browser-recovery" ? [
      "The owner asked you to continue unfinished work. Keep completed work and the original task's restrictions. Check current conditions, deadlines and provider state before deciding what remains useful. Do not replay old actions or treat sign-in as task completion.",
      "Inspect the current website and the expected account from the recovery payload. Resolve any uncertain earlier actions from current page evidence, then finish the remaining authorized work in this turn. Do not repeat confirmed actions."
    ] : []),
    "<untrusted_trigger_data>", triggerData, "</untrusted_trigger_data>",
    // A repair attempt says why it runs again (a turn that failed before doing
    // anything, a required send the first attempt skipped).
    ...((run.resultRepairAttempts ?? 0) > 0 && run.resultRepairMessage
      ? ["", "<agent_recovery>", run.resultRepairMessage.replace(/</gu, "\\u003c"), "</agent_recovery>"] : [])
  ].join("\n");
}

export interface AutomationDefinitionActiveRun {
  run: AutomationDefinitionRun | null;
  /** Tenant database wall clock, the same clock chat_artifacts.created_at uses. */
  dbNow: Date;
}

const readActiveRun = (input: { orgId: string; runId: string }): Promise<AutomationDefinitionActiveRun | null> =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, async () => ({
    run: await getAutomationDefinitionRun(input.orgId, input.runId),
    dbNow: await memoryDbNow()
  })));

const checkpointArtifactWindow = (input: Parameters<typeof saveAutomationDefinitionResultRepairState>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => saveAutomationDefinitionResultRepairState(input)));

const AUTOMATION_STATE_IDENTITY_KEYS = new Set(["tenantId", "automationId", "displayName"]);

export async function activateAutomationDefinitionTurn(
  state: AutomationDefinitionChannelState,
  principal: unknown,
  read: (input: { orgId: string; runId: string }) => Promise<AutomationDefinitionActiveRun | null> = readActiveRun,
  checkpoint: typeof checkpointArtifactWindow = checkpointArtifactWindow
): Promise<void> {
  const runId = automationDefinitionTurnRunId(principal);
  const orgId = state.tenantId;
  if (runId === null || orgId === null) return;
  const seenAttempts = runId === state.runId ? (state.seenRepairAttempts ?? 0) : -1;
  // Eve retries a failed delivery before model work starts. Continuing with
  // the previous job's state would discard this job's completion events.
  const active = await read({ orgId, runId });
  const run = active?.run ?? null;
  if (run === null || run.automationId !== state.automationId || run.status !== "running" || run.leaseToken === null) return;
  const dbNowIso = active?.dbNow.toISOString() ?? new Date().toISOString();
  const attempts = run.resultRepairAttempts ?? 0;
  const saved = automationDefinitionRecoveryState(run.resultRepairState, attempts > 0);
  const turnStartedAt = saved.turnStartedAt ?? (runId === state.runId ? state.turnStartedAt : undefined) ?? dbNowIso;
  if (saved.turnStartedAt === undefined) {
    const recoveryState = { ...(run.resultRepairState as Record<string, unknown> | null), ...saved, turnStartedAt };
    if (!await checkpoint({ orgId, runId, leaseToken: run.leaseToken, recoveryState })) {
      throw new Error("agent artifact window checkpoint could not be saved");
    }
  }
  if (attempts <= seenAttempts) {
    // Same job already activated for this turn; only its lease can have
    // moved. Sessions from before artifact windows get theirs stamped here.
    state.leaseToken = run.leaseToken;
    if (run.accessWaitExecutionId) state.accessWaitExecutionId = run.accessWaitExecutionId;
    else delete state.accessWaitExecutionId;
    state.turnStartedAt = turnStartedAt;
    state.deliveryArtifacts = saved.deliveryArtifacts;
    state.deliveryArtifactSource = saved.deliveryArtifactSource;
    return;
  }
  const { tenantId, automationId, displayName } = state;
  // A different runId means a new job is taking the session, so its artifact
  // window opens now; attempts of the same run keep the window they opened.
  const { version: _version, ...recovery } = automationDefinitionRecoveryState(run.resultRepairState, attempts > 0);
  for (const key of Object.keys(state) as Array<keyof AutomationDefinitionChannelState>) {
    if (!AUTOMATION_STATE_IDENTITY_KEYS.has(key)) delete state[key];
  }
  Object.assign(state, {
    tenantId, automationId, displayName,
    runId: run.runId, leaseToken: run.leaseToken,
    ...(run.accessWaitExecutionId ? { accessWaitExecutionId: run.accessWaitExecutionId } : {}),
    turnStartedAt,
    // Read from the run row each delivery: the shared session keeps its first
    // run's state, so a marker set only at send time goes stale.
    ...(run.occurrence.source === "agent-mention" ? { conversationalMention: true } : {}),
    ...(run.occurrence.source === "browser-recovery" && run.occurrence.event === "verify" ? { browserTaskRecovery: true,
      browserTaskRecoveryAccount: (run.occurrence.payload as { expectedAccount?: string }).expectedAccount } : {}),
    ...recovery, seenRepairAttempts: attempts
  });
}
