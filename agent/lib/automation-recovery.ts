import { wrapLanguageModel, type LanguageModel } from "ai";
import type { LanguageModelV4StreamPart, LanguageModelV4Usage, SharedV4ProviderMetadata } from "@ai-sdk/provider";
import type { AutomationDefinitionRun } from "@puffle/memory";
import { getActiveAutomationDefinitionRun, renewActiveAutomationDefinitionRunLease } from "../automations/ledger.ts";
import { startAutomationDefinitionLeaseHeartbeat } from "../automations/run.ts";
import { automationDefinitionTriggerDataShapes } from "../automations/session.ts";
import { automationRunUsesHistoryWindow, earlierAutomationToolUse, estimatePromptTokens, windowAutomationPrompt } from "./automation-history-window.ts";
import { automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { unattendedRunPrompt, unattendedRunTools, unusedOptionalTools } from "./automation-run-tools.ts";
import { withOrgScope, type OrgScopedContext } from "./org.ts";
import { ModelRouterError } from "./model-routing.ts";
import { resolveStepModel } from "./model-resolver.ts";

const AUTOMATION_LEASE_VERIFY_ATTEMPTS = 3;
const AUTOMATION_LEASE_VERIFY_RETRY_MS = 250;
const OWNER_BLOCKER_CODES = ["billing_paused", "tenant_suspended", "codex_unavailable", "claude_unavailable", "byok_unavailable"];

/** Shown as a turn's answer when the run it belonged to has already ended. */
export const AUTOMATION_RUN_ENDED_MESSAGE = "This run already ended, so nothing more was done in it.";

export async function resolveAutomationStepModel(event: unknown, ctx: OrgScopedContext & { abortSignal?: AbortSignal },
  onFailure: (run: AutomationDefinitionRun, code: string, message: string) => Promise<void>) {
  // Attachment readiness and member usage need the verified session identity
  // and original draft lineage as well as the current caller.
  try {
    return await resolveStepModel(event, { abortSignal: ctx.abortSignal, session: {
      ...ctx.session,
      auth: { ...ctx.session.auth, current: ctx.session.auth.current ?? null }
    } });
  }
  catch (cause) {
    if (isAutomationPrincipal(ctx.session.auth.current) && cause instanceof ModelRouterError
      && OWNER_BLOCKER_CODES.includes(cause.code)) {
      await withOrgScope(ctx, async caller => {
        const attributes = ctx.session.auth.current!.attributes!;
        const run = await getActiveAutomationDefinitionRun(caller.orgId, String(attributes.runId));
        if (run?.leaseToken && run.status === "running" && run.automationId === attributes.automationId
          && automationLeaseProof(run.leaseToken) === attributes.automationLeaseProof) await onFailure(run, cause.code, cause.message);
      });
    }
    throw cause;
  }
}

export function automationFailureStream(stream: ReadableStream<LanguageModelV4StreamPart>,
  onFailure: (cause: unknown) => Promise<void>): ReadableStream<LanguageModelV4StreamPart> {
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) { controller.close(); reader.releaseLock(); return; }
        if (chunk.value.type === "error") await onFailure(chunk.value.error);
        controller.enqueue(chunk.value);
      } catch (cause) {
        await onFailure(cause);
        controller.error(cause);
        reader.releaseLock();
      }
    },
    async cancel(reason) { await reader.cancel(reason); reader.releaseLock(); }
  });
}

/**
 * A windowed run's provider usage counts only what the model was sent, and eve
 * decides when to compact from that usage. Reported alone it would never see
 * the session's real history, which then grows forever. The patched eve reads
 * this total, the reported usage plus the omitted history, in its place.
 */
export function withAutomationHistoryInputTokens<T extends { usage: LanguageModelV4Usage; providerMetadata?: SharedV4ProviderMetadata }>(
  value: T, omittedTokens: number
): T {
  const reported = value.usage.inputTokens.total;
  if (omittedTokens <= 0 || reported === undefined) return value;
  return { ...value, providerMetadata: { ...value.providerMetadata,
    puffle: { ...value.providerMetadata?.puffle, historyInputTokens: reported + omittedTokens } } };
}

export function automationStepModel(model: LanguageModel, event: unknown, ctx: OrgScopedContext,
  onFailure: (run: AutomationDefinitionRun, code: string, message: string) => Promise<void>): LanguageModel {
  if (!isAutomationPrincipal(ctx.session.auth.current) || typeof model === "string") return model;
  const data = (event as { data?: { turnId?: string; stepIndex?: number } })?.data;
  if (!data?.turnId || !Number.isSafeInteger(data.stepIndex)) return model;
  let activeRun: AutomationDefinitionRun | undefined;
  let omittedTokens = 0;
  const preserveBlocker = async (cause: unknown) => {
    if (activeRun && cause instanceof ModelRouterError && OWNER_BLOCKER_CODES.includes(cause.code)) {
      await onFailure(activeRun, cause.code, cause.message);
    }
  };
  return wrapLanguageModel({ model, middleware: { specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate }) => {
      try { return withAutomationHistoryInputTokens(await doGenerate(), omittedTokens); }
      catch (cause) { await preserveBlocker(cause); throw cause; }
    },
    wrapStream: async ({ doStream }) => {
      try {
        const result = await doStream();
        const omitted = omittedTokens;
        const stream = result.stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          transform(part, controller) {
            controller.enqueue(part.type === "finish" ? withAutomationHistoryInputTokens(part, omitted) : part);
          }
        }));
        return { ...result, stream: automationFailureStream(stream, preserveBlocker) };
      }
      catch (cause) { await preserveBlocker(cause); throw cause; }
    },
    transformParams: async ({ params }) =>
    withOrgScope(ctx, async caller => {
      // A settled or cancelled run cannot make another provider call.
      const attributes = ctx.session.auth.current!.attributes!;
      const runId = String(attributes.runId);
      // Since eve 0.69 a delegated task runs in its own child session under the
      // run's identity, so the run's session is that child's root, not its id.
      const runSessionId = ctx.session.parent?.rootSessionId ?? ctx.session.id;
      const ownsRun = (run: AutomationDefinitionRun | null): run is AutomationDefinitionRun =>
        !!run?.leaseToken && run.status === "running" && run.automationId === attributes.automationId
        && (run.sessionId === null || run.sessionId === runSessionId)
        && automationLeaseProof(run.leaseToken) === attributes.automationLeaseProof;
      let run: AutomationDefinitionRun | null = null;
      /* The heartbeat that renews this lease lives with the dispatcher, not the
         turn, so a turn that outlasts the lease is an ordinary case rather
         than a lost run. A stale read, a brief outage, or a lease that merely
         lapsed cannot prove ownership is gone: retry the read and revive a
         still-owned lapsed lease inline. The fatal case is only a row that
         disproves ownership (different status, token, session, or agent),
         which cannot reappear, so it fails immediately. */
      for (let attempt = 0; ; attempt += 1) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, AUTOMATION_LEASE_VERIFY_RETRY_MS));
        try {
          run = await getActiveAutomationDefinitionRun(caller.orgId, runId);
        }
        catch (cause) {
          if (attempt + 1 < AUTOMATION_LEASE_VERIFY_ATTEMPTS) continue;
          throw cause;
        }
        const read: AutomationDefinitionRun | null = run;
        if (!ownsRun(run)) {
          // This turn's own run already finished, for example after its owner
          // declined an approval card. The turn's answer is what the owner
          // reads, so it says that in plain words; a run that belongs to
          // another lease, session or agent keeps the internal reason.
          const ended = read !== null && read.status !== "running" && read.automationId === attributes.automationId
            && (read.sessionId === null || read.sessionId === runSessionId)
            && (read.leaseToken === null || automationLeaseProof(read.leaseToken) === attributes.automationLeaseProof);
          // A retry for this same run preserves the model blocker its owner must fix.
          if (ended && read.status === "failed" && read.errorCode !== null && OWNER_BLOCKER_CODES.includes(read.errorCode)) {
            throw new ModelRouterError(read.errorCode, read.errorMessage ?? "This agent stopped until its owner fixes its model in Models.");
          }
          throw new Error(ended ? AUTOMATION_RUN_ENDED_MESSAGE : "agent recovery requires the active leased run");
        }
        if (run.leaseUntil !== null && run.leaseUntil.getTime() > Date.now()) break;
        const renewed = await renewActiveAutomationDefinitionRunLease({
          orgId: caller.orgId, runId, leaseToken: run.leaseToken!, resumeWaiting: true
        }).catch(() => false);
        if (renewed && (run.errorCode === "input_requested" || run.errorCode === "authorization_required")) {
          startAutomationDefinitionLeaseHeartbeat({ tenantId: caller.orgId, automationId: run.automationId,
            runId, leaseToken: run.leaseToken, displayName: run.definition.name });
        }
        if (!renewed && attempt + 1 >= AUTOMATION_LEASE_VERIFY_ATTEMPTS) {
          throw new Error("agent recovery requires the active leased run");
        }
      }
      activeRun = run;
      // Each scheduled run sees its own turn and a short record of earlier
      // runs instead of re-sending every earlier run until compaction.
      omittedTokens = 0;
      const hasEarlierFinishedRun = attributes.automationHasEarlierFinishedRun === undefined
        ? (run.resultRepairState as { hasEarlierFinishedRun?: unknown } | null)?.hasEarlierFinishedRun !== false
        : attributes.automationHasEarlierFinishedRun !== "false";
      const windowed = automationRunUsesHistoryWindow(run.occurrence.source)
        ? { ...params, prompt: windowAutomationPrompt(params.prompt, automationDefinitionTriggerDataShapes(run),
          hasEarlierFinishedRun) }
        : params;
      omittedTokens = Math.max(0, Math.round(estimatePromptTokens(params.prompt) - estimatePromptTokens(windowed.prompt)));
      // A person addressing the agent by name may still ask it to change itself.
      if (attributes.automationNamedInvocation === "true") return windowed;
      let hidden = new Set<string>();
      if (automationRunUsesHistoryWindow(run.occurrence.source)) {
        const earlier = earlierAutomationToolUse(params.prompt, automationDefinitionTriggerDataShapes(run));
        const skills = params.prompt.some(message => message.role === "system" && message.content.includes("# Workspace skills"));
        hidden = unusedOptionalTools(earlier, run.definition.standingInstructions, { skills, toolsRequested: earlier.toolsRequested });
      }
      const unattended = unattendedRunPrompt(unattendedRunTools(windowed, hidden));
      logUnattendedPromptSize(runId, run.automationId, unattended);
      return unattended;
    }) } });
}

const measuredRuns = new Set<string>();

/**
 * Sizes only, once per run in this process: how many characters each part of
 * an unattended run's model request takes (system prompt, conversation, each
 * tool definition), so the standing context can be cut where it is largest.
 * Never the text itself.
 */
function logUnattendedPromptSize(runId: string, automationId: string, params: { prompt: unknown; tools?: unknown }): void {
  if (measuredRuns.has(runId)) return;
  measuredRuns.add(runId);
  if (measuredRuns.size > 500) measuredRuns.delete(measuredRuns.values().next().value!);
  try {
    const roles: Record<string, number> = {};
    for (const message of Array.isArray(params.prompt) ? params.prompt as Array<{ role?: string; content?: unknown }> : []) {
      const role = typeof message.role === "string" ? message.role : "other";
      roles[role] = (roles[role] ?? 0) + (typeof message.content === "string" ? message.content.length : JSON.stringify(message.content ?? "").length);
    }
    const tools = (Array.isArray(params.tools) ? params.tools as Array<{ name?: string }> : [])
      .map(tool => [typeof tool.name === "string" ? tool.name : "?", JSON.stringify(tool).length] as const)
      .sort((a, b) => b[1] - a[1]);
    console.info(JSON.stringify({ puffle_unattended_prompt_size: true, runId, automationId, roles,
      toolChars: tools.reduce((sum, [, size]) => sum + size, 0), toolCount: tools.length, tools: tools.slice(0, 40) }));
  } catch {
    // A size log never affects the run.
  }
}
