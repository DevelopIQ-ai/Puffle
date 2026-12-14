import { runtimeTimingScope, timeRuntimeStage, type RuntimeTimingScope } from "./chat-runtime-timing.ts";
import { controlPlaneModelSecretStoreFor } from "./codex-secret-store.ts";
import { buildLocalCodexModel, buildPersonalCodexModel, codexRefusalReason, isCodexRequestRefusal, isCodexModelRefusal, isCodexSubscriptionExpired, LocalCodexAuthenticationError, PersonalCodexSubscriptionError, type CodexRefusalReason } from "./codex-model.ts";
import { buildByokModel, ByokAuthenticationError } from "./byok-model.ts";
import { modelPromptCache } from "./model-prompt-cache.ts";
import { buildClaudeSubscriptionModel, ClaudeSubscriptionError } from "./claude-subscription-model.ts";
import { claudeToolObserver } from "./claude-tool-telemetry.ts";
import { GatewayError } from "@ai-sdk/gateway";
import { createOpenAI } from "@ai-sdk/openai";
import { withOpenAIRequestCompression } from "./openai-request-compression.ts";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError } from "@ai-sdk/provider";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { transientReadFailureCode } from "./connection-errors.ts";
import {
  APPROVED_PUFFLE_MODELS,
  CODEX_MODEL_CHOICE,
  DEFAULT_PUFFLE_MODEL,
  PERSONAL_CODEX_MODELS,
  PUFFLE_MODEL_CATALOG,
  getTenant,
  getFileAttachmentCopy,
  getFileUpload,
  sessionComputerOwner,
  puffleModelCatalogEntry,
  attachmentCapabilitiesForModel,
  verifiedEmailInternalAccess,
  isByokModelChoice,
  isPersonalClaudeModelChoice,
  personalClaudeModelEntry,
  personalClaudeModelReasons,
  isPersonalCodexModelChoice,
  byokModelEntry,
  byokModelId,
  byokModelProvider,
  normalizePuffleModel,
  normalizePuffleModelChoice,
  personalCodexContextWindow,
  personalCodexModelId,
  recordConsoleModelUsage,
  recordModelUsage,
  withTenantDatabase,
  type ApprovedPuffleModel,
  type BilledModel,
  type ByokProvider,
  type PuffleModelChoice,
  type ReasoningEffort,
  type Tenant,
  turnReadScope,
  withReadScope
} from "@puffle/memory";
import * as memory from "@puffle/memory";
import { wrapLanguageModel } from "ai";
import type { LanguageModel } from "ai";
import type { AgentModelOptionsDefinition } from "eve";
import { codexConnectionIsActive, localCodexDevEnabled } from "./codex-link.ts";
import {
  BillingPolicyUnavailableError,
  type BillingPolicyDecision
} from "./billing-policy.ts";
import {
  SavedModelChoiceUnavailableError,
  automationModelChoice,
  memberModelChoice,
  memberModelSelection
} from "./model-choice.ts";
import { AutomationEmailAuthorizationUnavailableError, authorizeAutomationMemberOrganization } from "./automation-run-auth.ts";
import { harnessMockModel } from "./mock-model.ts";
import { memberId, requireOrgCaller, type OrgScopedContext } from "./org.ts";
import type { TurnModelSelection } from "./turn-model-selection.ts";
import { goalModelExecutionIsCurrent, goalStartModelExecutionIsCurrent } from "./runtime-auth.ts";
import { drainShutdownTasks, registerShutdownTask } from "./shutdown.ts";
import { retainManagedBillingWrite } from "./managed-billing-recovery.ts";
import { managedModelCallBudget, type ManagedModelCallBudget } from "./managed-model-budget.ts";
import { fetchWithMemberStop, isMemberStop, memberStopOf, sharedMemberStopCheck, turnSequenceOf } from "./turn-stop.ts";
import { chatStopRequested } from "./console-store.ts";
import { withWebSearchRouting } from "./web-search-routing.ts";
import { withModelFirstTextTiming } from "./model-first-text-timing.ts";
import { withGenerationTelemetry } from "./generation-telemetry.ts";
import { withModelToolSchemas } from "./model-tool-schema.ts";
import { logGoalOperationalFailure } from "./goal-observability.ts";
import { attachmentErrorForMessage } from "./model-attachment-admission.ts";
import { attachDriveFileReferences, attachFileAttachmentPaths, attachStoredChatFiles, omitUnreadableAttachments, promoteChatMediaToolResults } from "./chat-attachment-model-prompt.ts";
import { finalizeUploadedChatFileChunks, loadUploadedChatFile, uploadedChatFileVersion, UPLOADED_CHAT_FILE_ID } from "./chat-files.ts";
import { pdfTurnInputs } from "./pdf-turn-inputs.ts";
import { getChatFileCopy } from "./chat-file-copies.ts";
import { chatImageFailure } from "./chat-images.ts";
import { sessionComputerIdentity } from "./sandbox-scope.ts";
import {
  consoleEnvironment, getConsoleChatDraftSession, getConsoleChatSummary,
  getTrustedConsoleChatLineage, registerConsoleChatDraft
} from "./console-store.ts";

const PUFFLE_TENANT_HEADER = "x-puffle-tenant";
const PUFFLE_TENANT_ID_HEADER = "x-puffle-tenant-id";
const PUFFLE_PRINCIPAL_ID_HEADER = "x-puffle-principal-id";
/** Who a model call made outside a turn belongs to: the runtime, not a person. */
const BACKGROUND_PRINCIPAL_ID = "puffle-background";
const MANAGED_ROUTE = "managed_gateway";
const LINKED_ROUTE = "linked_codex";
const CLAUDE_ROUTE = "linked_claude";
const BYOK_ROUTE = "byok";
const MANAGED_MODEL: ApprovedPuffleModel = DEFAULT_PUFFLE_MODEL;
/**
 * Effort for a linked Codex model when the member has not picked one. The
 * provider's own default thinks longer on every step, including the ones that
 * only choose a tool or hand back a tool result, so the runtime asks for low
 * and lets a saved member choice override it.
 */
export const DEFAULT_CODEX_REASONING_EFFORT: ReasoningEffort = "low";
const DEFAULT_MANAGED_RESPONSE_TIMEOUT_MS = 120_000;
const DEFAULT_CODEX_ACCOUNT_RESPONSE_TIMEOUT_MS = 120_000;
const { getModelConnection, getUserModelConnection, recordUserModelUsage, resolveUserModelAccount, updateUserModelConnectionHealth } = memory;

/** The attachment policy follows the member's selected model, not the billing route. */
export function attachmentModelForAdmission(input: {
  route: typeof MANAGED_ROUTE | typeof LINKED_ROUTE | typeof CLAUDE_ROUTE | typeof BYOK_ROUTE;
  managedModel: ApprovedPuffleModel;
  personalModel: PuffleModelChoice | null;
}): PuffleModelChoice {
  return input.route === MANAGED_ROUTE
    ? input.managedModel
    : input.personalModel ?? CODEX_MODEL_CHOICE;
}

/** The context Puffle asks a turn to fit in, whatever the model would allow. */
const DEFAULT_CONTEXT_WINDOW_TOKENS = 272_000;

/** The customer-facing default for each new Puffle-managed session. */
export const DEFAULT_MANAGED_MODEL: ApprovedPuffleModel = MANAGED_MODEL;

/** The default model for managed scheduled and webhook automations. */
export const AUTOMATION_MODEL: ApprovedPuffleModel = DEFAULT_PUFFLE_MODEL;

/**
 * What background work runs on: naming a chat and similar housekeeping, each
 * one short answer about text already written. It follows the managed default
 * and shares its provider quota and the deployment's OpenAI credential.
 */
export const BACKGROUND_MODEL: ApprovedPuffleModel = MANAGED_MODEL;

/**
 * What reads each finished turn back and writes the memory notes it earned.
 * It uses the same direct OpenAI credential as the managed conversation.
 */
export const MEMORY_EXTRACTOR_MODEL: ApprovedPuffleModel = DEFAULT_PUFFLE_MODEL;

/**
 * Resolves the only customer-visible model choice. Provider identity, service
 * tier, and prices deliberately stay outside this boundary.
 */
export function selectManagedModel(requestedModel: unknown): ApprovedPuffleModel {
  if (requestedModel === undefined || requestedModel === null || requestedModel === "" || requestedModel === MANAGED_MODEL) return MANAGED_MODEL;
  const normalized = normalizePuffleModel(requestedModel);
  if (normalized !== undefined) return normalized;
  throw new ModelRouterError("unsupported_model", "the selected managed model is not available");
}

export function automationHighModel(): ApprovedPuffleModel {
  const high = PUFFLE_MODEL_CATALOG.find(entry => "tier" in entry && entry.tier === "high" && !("internal" in entry && entry.internal));
  if (!high) throw new ModelRouterError("model_unavailable", "High is not available");
  return selectManagedModel(high.id);
}

const legacyAutomationModelByLabel = new Map<string, PuffleModelChoice>([
  ...PERSONAL_CODEX_MODELS.map(({ id, label }) => [label, id] as const),
  ...PUFFLE_MODEL_CATALOG.map(({ id, label }) => [label, id] as const)
]);

function normalizeAutomationModelChoice(value: unknown): PuffleModelChoice | undefined {
  return normalizePuffleModelChoice(value) ??
    (typeof value === "string" ? legacyAutomationModelByLabel.get(value) : undefined);
}

/** A model under the name its own lab uses, without the lab's prefix. */
export function unqualifiedModelId(model: string): string {
  const separator = model.indexOf("/");
  return separator < 0 ? model : model.slice(separator + 1);
}

export interface ManagedModelMetering {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

/** Attribution is present only for a Clerk-authenticated Console chat. */
export interface ConsoleUsageAttribution {
  clerkUserId: string;
  sessionId: string;
}

/** Verified Console context written with a managed billing settlement. */
export interface ConsoleUsageForBilling extends ConsoleUsageAttribution {
  model: string;
  metering: ManagedModelMetering | undefined;
  outcome: string;
  startedAt: Date;
}

export interface ManagedModelBillingBoundary {
  /** Atomically authorize this action before the provider sees a request. */
  authorize(input: { orgId: string; actionId: string; requestedModel: BilledModel; contextTokens?: bigint; maxOutputTokens?: bigint }): Promise<{ authorized: boolean; decision: BillingPolicyDecision }>;
  /** Settle successful or customer-caused work against the captured price version. */
  settle(input: {
    orgId: string;
    actionId: string;
    requestedModel: BilledModel;
    servedModel: string;
    metering: ManagedModelMetering | undefined;
    outcome: string;
    decision: BillingPolicyDecision;
    contextTokens?: bigint;
    maxOutputTokens?: bigint;
    consoleUsage?: ConsoleUsageForBilling;
  }): Promise<void>;
  /** Release/refund an action when Puffle or its managed provider caused failure. */
  refund(input: { orgId: string; actionId: string; outcome: string; decision: BillingPolicyDecision }): Promise<void>;
  /** Missing usage or catalog data must be visible and must never become a zero charge. */
  markUnpriced(input: { orgId: string; actionId: string; requestedModel: BilledModel; reason: string; decision: BillingPolicyDecision; contextTokens?: bigint; maxOutputTokens?: bigint; consoleUsage?: ConsoleUsageForBilling }): Promise<void>;
}

let managedModelBilling: ManagedModelBillingBoundary | undefined;

/** Installs the organization billing boundary used by managed inference. */
export function configureManagedModelBilling(boundary: ManagedModelBillingBoundary | undefined): void {
  managedModelBilling = boundary;
}

export function requireManagedModelBilling(): ManagedModelBillingBoundary {
  if (!managedModelBilling) {
    throw new ModelRouterError("billing_unavailable", "managed model billing is not configured", { statusCode: 503 });
  }
  return managedModelBilling;
}

const inflightUsageWrites = new Set<Promise<unknown>>();
let activeInferenceCount = 0;
let activeInferenceWaiters: Array<() => void> = [];
let isShuttingDown = false;

function trackUsageWrite(promise: Promise<unknown>): void {
  inflightUsageWrites.add(promise);
  promise.catch(logUsageFailure).finally(() => {
    inflightUsageWrites.delete(promise);
    wakeDrainWaiters();
  });
}

function inferenceStarted(): void {
  if (isShuttingDown) {
    throw new ModelRouterError("shutting_down", "inference refused: server is shutting down");
  }
  activeInferenceCount++;
}

function inferenceFinished(): void {
  activeInferenceCount--;
  if (activeInferenceCount === 0) wakeDrainWaiters();
}

function wakeDrainWaiters(): void {
  const waiters = activeInferenceWaiters;
  activeInferenceWaiters = [];
  for (const resolve of waiters) resolve();
}

async function drainUsageWrites(): Promise<void> {
  while (activeInferenceCount > 0 || inflightUsageWrites.size > 0) {
    const pending = [...inflightUsageWrites];
    if (pending.length === 0) {
      await new Promise<void>((resolve) => activeInferenceWaiters.push(resolve));
      continue;
    }
    await Promise.allSettled(pending);
  }
}

registerShutdownTask(drainUsageWrites);

if (typeof process !== "undefined" && process.once) {
  process.once("beforeExit", async () => {
    isShuttingDown = true;
    await drainShutdownTasks();
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, async () => {
      isShuttingDown = true;
      // Drain with a bounded timeout so graceful shutdown terminates
      // predictably. Bounded shutdown tasks (e.g. releaseWorkingClaim) try to
      // place a durable reap deadline inside this window; if they cannot, the
      // rolling `reap_at` on the claim bounds how long an obsolete task stays
      // protected.
      await drainShutdownTasks();
      process.exit(0);
    });
  }
}

export class ModelRouterError extends APICallError {
  public readonly code: string;

  constructor(
    code: string,
    message: string,
    options?: { isRetryable?: boolean; statusCode?: number; readPhase?: string; causeCode?: string }
  ) {
    super({
      message,
      url: "",
      requestBodyValues: {},
      statusCode: options?.statusCode,
      responseHeaders: undefined,
      responseBody: undefined,
      isRetryable: options?.isRetryable ?? false,
      data: { code, ...(options?.readPhase === undefined ? {} : { readPhase: options.readPhase, causeCode: options.causeCode }) }
    });
    this.name = "ModelRouterError";
    this.code = code;
  }
}

export interface ManagedOpenAIEnv {
  apiKey: string;
  baseUrl: string | undefined;
}

/**
 * Resolves the deployment's own OpenAI credential for catalog models whose
 * entry is tagged `serve: "openai"`. Those still take the managed billing
 * route; only the transport leaves the gateway.
 */
export function resolveManagedOpenAIEnv(env: NodeJS.ProcessEnv = process.env): ManagedOpenAIEnv | undefined {
  if (env.PUFFLE_MOCK_MODEL === "1") return undefined;

  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return undefined;

  const baseUrl = env.OPENAI_BASE_URL?.trim();
  return { apiKey, baseUrl: baseUrl || "https://api.openai.com/v1" };
}

export interface ManagedVeniceEnv {
  apiKey: string;
  baseUrl: string;
}

const DEFAULT_VENICE_BASE_URL = "https://api.venice.ai/api/v1";

/**
 * Resolves the deployment's Venice credential for catalog models tagged
 * `serve: "venice"`. Venice speaks the OpenAI chat-completions contract, so
 * the managed billing route stays; only the transport leaves the gateway.
 */
export function resolveManagedVeniceEnv(env: NodeJS.ProcessEnv = process.env): ManagedVeniceEnv | undefined {
  if (env.PUFFLE_MOCK_MODEL === "1") return undefined;

  const apiKey = env.VENICE_INFERENCE_KEY?.trim();
  if (!apiKey) return undefined;

  const baseUrl = env.VENICE_BASE_URL?.trim();
  return { apiKey, baseUrl: baseUrl || DEFAULT_VENICE_BASE_URL };
}

function responseTimeoutMs(value: string | undefined, fallback: number): number {
  const configured = Number(value);
  if (Number.isFinite(configured) && configured >= 0) return configured;
  return fallback;
}

function codexAccountResponseTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return responseTimeoutMs(env.PUFFLE_CODEX_RESPONSE_TIMEOUT_MS, DEFAULT_CODEX_ACCOUNT_RESPONSE_TIMEOUT_MS);
}

function managedResponseTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return responseTimeoutMs(env.PUFFLE_MANAGED_RESPONSE_TIMEOUT_MS, DEFAULT_MANAGED_RESPONSE_TIMEOUT_MS);
}

function withManagedStreamStartTimeout(model: LanguageModelV4, timeoutMs: number): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() { return model.supportedUrls; },
    doGenerate: call => model.doGenerate(call),
    async doStream(call) {
      if (timeoutMs === 0) return model.doStream(call);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          model.doStream({ ...call, abortSignal: AbortSignal.any([
            controller.signal, ...(call.abortSignal === undefined ? [] : [call.abortSignal])
          ]) }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const error = new ModelRouterError("timeout", "OpenAI stream did not start. Try again shortly.", { isRetryable: true });
              controller.abort(error);
              reject(error);
            }, timeoutMs);
          })
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  };
}

function managedProviderFetch(timeoutMs: number): typeof fetch {
  const providerFetch = withOpenAIRequestCompression(fetch);
  return async (input, init) => {
    if (timeoutMs === 0) return providerFetch(input, init);

    const controller = new AbortController();
    const abortWithCaller = () => controller.abort(init?.signal?.reason);
    if (init?.signal?.aborted) abortWithCaller();
    else init?.signal?.addEventListener("abort", abortWithCaller, { once: true });
    // The caller's signal must keep aborting this request for as long as the body
    // is still streaming, not only until the response headers arrive.
    const release = () => init?.signal?.removeEventListener("abort", abortWithCaller);

    const timeoutError = () => new ModelRouterError("timeout", "Puffle's inference timed out. Try again shortly.", { isRetryable: true });
    const waitFor = async <T>(promise: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const error = timeoutError();
              controller.abort(error);
              reject(error);
            }, timeoutMs);
          })
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    try {
      const response = await waitFor(providerFetch(input, { ...init, signal: controller.signal }));
      if (response.body === null) {
        release();
        return response;
      }

      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(streamController) {
          try {
            const result = await waitFor(reader.read());
            if (result.done) {
              release();
              streamController.close();
            } else {
              streamController.enqueue(result.value);
            }
          } catch (error) {
            release();
            const reason = controller.signal.aborted && isMemberStop(controller.signal.reason)
              ? controller.signal.reason
              : error;
            void reader.cancel(reason).catch(() => undefined);
            streamController.error(reason);
          }
        },
        cancel(reason) {
          release();
          controller.abort(reason);
          return reader.cancel(reason);
        }
      });
      return new Response(body, response);
    } catch (error) {
      release();
      throw error;
    }
  };
}

/**
 * A provider answer can die mid-stream: the upstream connection drops, or the
 * response ends before the finish part. Nothing distinguishes a dropped stream
 * from a slow answer until it ends, so it is treated like any other transient
 * provider failure: the caller's retry policy decides whether the call runs
 * again. The signal lives in the error's message or in a transport error on
 * its cause chain; over the wire the gateway serializes the same failure as a
 * bare message or an `error` payload instead of an Error instance. Deliberate
 * cancels surface under their own error names before this check, so an
 * AbortError in the chain is anonymous transport teardown: a drop.
 */
const DROPPED_STREAM_MARKERS = [
  "stream ended",
  "terminal chunk",
  "finish chunk",
  "stream closed",
  "premature close",
  "socket hang up",
  "econnreset",
  "terminated"
];

function isDroppedStreamError(err: unknown): boolean {
  if (memberStopOf(err) !== undefined) return false;
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (typeof current === "string") {
      const text = current.toLowerCase();
      return DROPPED_STREAM_MARKERS.some((marker) => text.includes(marker));
    }
    if (typeof current !== "object") return false;
    seen.add(current);
    const name = (current as { name?: unknown }).name;
    if (name === "AbortError") return true;
    const message = (current as { message?: unknown }).message;
    if (typeof message === "string") {
      const text = message.toLowerCase();
      if (DROPPED_STREAM_MARKERS.some((marker) => text.includes(marker))) return true;
    }
    const cause = (current as { cause?: unknown }).cause;
    const nested = (current as { error?: unknown }).error;
    current = cause !== undefined ? cause : nested;
  }
  return false;
}

function hasAbortError(err: unknown): boolean {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (typeof current !== "object") return false;
    seen.add(current);
    if ((current as { name?: unknown }).name === "AbortError") return true;
    const cause = (current as { cause?: unknown }).cause;
    const nested = (current as { error?: unknown }).error;
    current = cause !== undefined ? cause : nested;
  }
  return false;
}

export function mapInferenceError(err: unknown, provider = "Puffle's inference", callerAborted = false): unknown {
  if (err instanceof ModelRouterError) return err;
  if (err instanceof ClaudeSubscriptionError) {
    if (err.toolRejection !== undefined) return new ModelRouterError("claude_unavailable", `Claude rejected a tool call before Puffle could execute it (${err.toolRejection}). No tool outage has been established. Try again.`, { statusCode: 503 });
    if (err.code === "claude_authentication_required") return new ModelRouterError("auth", "Reconnect your Claude subscription in Models.", { statusCode: 401 });
    if (err.code === "claude_account_blocked") return new ModelRouterError("auth", "Your Claude subscription cannot be used right now: check billing, verification or your organization's settings in your Anthropic account, then reconnect it in Models.", { statusCode: 403 });
    if (err.code === "claude_rate_limited") return new ModelRouterError("rate_limit", "Your Claude subscription has reached its usage limit. Try again after it resets.", { statusCode: 429 });
    if (err.code === "claude_model_unavailable") return new ModelRouterError("unsupported_model", "This Claude model is not available on your subscription. Choose another Claude model in Models.", { statusCode: 400 });
    return new ModelRouterError("claude_unavailable", "Claude could not complete this response. Try again or reconnect your subscription in Models.", { statusCode: 503 });
  }
  // The member stopped the run. Eve records the name of the error it is given,
  // so the stop must reach it unwrapped for the console to read it back.
  const memberStop = memberStopOf(err);
  if (memberStop !== undefined) return memberStop;
  // The provider SDK reports a body that fails mid-stream as its own call error
  // and carries what actually went wrong as the cause, so a failure this router
  // already classified keeps its classification instead of collapsing to
  // "inference".
  if (err instanceof Error && err.cause instanceof ModelRouterError) return err.cause;
  if (err instanceof Error && err.cause instanceof PersonalCodexSubscriptionError) return mapInferenceError(err.cause, provider, callerAborted);
  // A caller that fired its own abort signal cancelled this call. The abort
  // can arrive wrapped inside a provider stream failure, so it is detected on
  // the whole cause chain before the error-shape branches below.
  if (callerAborted && hasAbortError(err)) {
    return new ModelRouterError("cancelled", "inference was cancelled.");
  }
  if (err instanceof BillingPolicyUnavailableError) {
    return new ModelRouterError("billing_policy_unavailable", "Puffle is temporarily unavailable. Try again shortly.", {
      isRetryable: true,
      statusCode: 503
    });
  }
  if (err instanceof PersonalCodexSubscriptionError) {
    return new ModelRouterError("subscription_expired", "The member's Codex account subscription is no longer active.", {
      statusCode: err.statusCode
    });
  }
  if (err instanceof LocalCodexAuthenticationError || err instanceof ByokAuthenticationError) {
    return new ModelRouterError("auth", `${provider} authentication failed.`, { statusCode: 401 });
  }
  const subscriptionStatus = typeof err === "object" && err !== null && "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : undefined;
  if (!APICallError.isInstance(err) && !GatewayError.isInstance(err) && provider.includes("Codex account")
    && isCodexSubscriptionExpired(subscriptionStatus, err instanceof Error ? err.message : err)) {
    return new ModelRouterError("subscription_expired", `${provider} subscription is no longer active.`, { statusCode: subscriptionStatus });
  }
  if (GatewayError.isInstance(err)) {
    const status = err.statusCode;
    if (status === 401 || status === 403) {
      return new ModelRouterError("auth", `${provider} authentication failed.`, { statusCode: status });
    }
    if (gatewayCreditsExhausted(status, err.message)) {
      return new ModelRouterError("quota_exhausted", `${provider} quota exhausted.`, {
        statusCode: status
      });
    }
    if (status === 429) {
      return new ModelRouterError("rate_limited", `${provider} rate limited. Try again shortly.`, {
        isRetryable: true,
        statusCode: status
      });
    }
    if (status === 408) {
      return new ModelRouterError("timeout", `${provider} timed out. Try again shortly.`, {
        isRetryable: true,
        statusCode: status
      });
    }
    if (status !== undefined && status >= 500) {
      return new ModelRouterError("model_unavailable", `${provider} is unavailable. Try again shortly.`, {
        isRetryable: true,
        statusCode: status
      });
    }
    return new ModelRouterError("inference", `${provider} inference failed.`, {
      isRetryable: err.isRetryable || isDroppedStreamError(err),
      statusCode: status
    });
  }
  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    const body = errorText(err.responseBody);
    const message = err.message.toLowerCase();
    const providerError = providerErrorFields(err.data) ?? providerErrorFields(err.responseBody);
    if (status === 400 && providerError?.code === "invalid_json_schema") {
      return new ModelRouterError("invalid_model_request", "Puffle sent an invalid structured-output schema. This is an internal configuration error.", { statusCode: status });
    }

    if (provider.includes("Codex account") && isCodexSubscriptionExpired(status, body, message, err.data)) {
      return new ModelRouterError("subscription_expired", `${provider} subscription is no longer active.`, { statusCode: status });
    }

    if (provider.includes("Codex account") && isCodexRequestRefusal(codexRefusalReason(status, body, message, err.data))) {
      return new ModelRouterError("invalid_model_request", "Puffle sent an unsupported option to Codex. This is an internal configuration error.", { statusCode: status });
    }

    // Checked before authentication: the Codex backend can refuse a model the
    // account's plan leaves out with a 403, and that is not a broken login.
    if (codexModelNotInPlan(provider, status, body, message)) {
      return new ModelRouterError("model_not_in_plan", `${provider} plan does not include this model.`, {
        statusCode: status
      });
    }

    if (status === 401 || status === 403) {
      return new ModelRouterError("auth", `${provider} authentication failed.`, {
        statusCode: status
      });
    }

    if (gatewayCreditsExhausted(status, body, message)) {
      return new ModelRouterError("quota_exhausted", `${provider} quota exhausted.`, {
        statusCode: status
      });
    }

    if (status === 429) {
      return new ModelRouterError("rate_limited", `${provider} rate limited. Try again shortly.`, {
        isRetryable: true,
        statusCode: status
      });
    }

    if (status === 408 || message.includes("timeout")) {
      return new ModelRouterError("timeout", `${provider} timed out. Try again shortly.`, {
        isRetryable: true,
        statusCode: status
      });
    }

    if (status !== undefined && status >= 500) {
      return new ModelRouterError("model_unavailable", `${provider} is unavailable. Try again shortly.`, {
        isRetryable: true,
        statusCode: status
      });
    }

    if (
      message.includes("fetch failed") ||
      message.includes("econnrefused") ||
      message.includes("enotfound") ||
      message.includes("cannot reach")
    ) {
      return new ModelRouterError("model_unavailable", `${provider} is unreachable.`, { isRetryable: true });
    }

    if (status !== undefined && status >= 200 && status < 300 && !err.responseBody?.trim()) {
      return new ModelRouterError("inference", `${provider} returned an empty response. Try again shortly.`, {
        isRetryable: true,
        statusCode: status
      });
    }

    // Never echo the provider's response body or message; it may contain secrets.
    return new ModelRouterError(
      "inference",
      `${provider} inference failed.`,
      { isRetryable: err.isRetryable || isDroppedStreamError(err), statusCode: err.statusCode }
    );
  }

  if (err instanceof Error) {
    if (err.name === "AbortError") {
      const isTimeout = err.message.toLowerCase().includes("timeout") || err.message.toLowerCase().includes("timed out");
      // Caller-fired aborts already returned above, so an AbortError reaching
      // this branch is the transport dropping the request mid-flight:
      // transient, same as a dropped stream.
      return new ModelRouterError(
        isTimeout ? "timeout" : "inference",
        isTimeout ? `${provider} timed out. Try again shortly.` : `${provider} inference failed.`,
        { isRetryable: true }
      );
    }
    if (
      err.message.toLowerCase().includes("fetch failed") ||
      err.message.toLowerCase().includes("econnrefused") ||
      err.message.toLowerCase().includes("enotfound") ||
      err.message.toLowerCase().includes("cannot reach")
    ) {
      return new ModelRouterError("model_unavailable", `${provider} is unreachable.`, { isRetryable: true });
    }
    if (err.message.toLowerCase().includes("timeout") || err.message.toLowerCase().includes("timed out")) {
      return new ModelRouterError("timeout", `${provider} timed out. Try again shortly.`, { isRetryable: true });
    }
  }

  // The dropped-stream payload is often not an Error at all: the gateway
  // serializes a mid-stream failure as plain JSON, so retryability must be
  // assigned here before the raw value can reach eve unflagged.
  if (isDroppedStreamError(err)) {
    return new ModelRouterError("inference", `${provider} inference failed.`, { isRetryable: true });
  }

  return err;
}

/** Keep only provider metadata that is safe to put in production logs. */
function safeLinkedErrorName(value: unknown): "gateway" | "router" | "api_call" | "abort" | "timeout" | "type" | "error" | "other" | "none" {
  if (GatewayError.isInstance(value)) return "gateway";
  if (value instanceof ModelRouterError) return "router";
  if (APICallError.isInstance(value)) return "api_call";
  if (typeof value !== "object" || value === null || !("name" in value)) return "none";
  return value.name === "AbortError" ? "abort"
    : value.name === "TimeoutError" ? "timeout"
      : value.name === "TypeError" ? "type"
        : value.name === "Error" ? "error" : "other";
}

export function linkedInferenceDiagnostic(err: unknown, mapped: ModelRouterError, callerAborted = false, responseStatus?: number | null): {
  source: "gateway" | "api_call" | "router" | "transport_abort" | "dropped_stream" | "unknown";
  statusCode: number | null;
  code: string;
  retryable: boolean;
  errorName: ReturnType<typeof safeLinkedErrorName>;
  causeName: ReturnType<typeof safeLinkedErrorName>;
  callerAborted: boolean;
  providerError: Record<string, unknown> | undefined;
  codexRefusalReason?: CodexRefusalReason;
  providerBodyBytes: number | null;
  providerBodyKind: "empty" | "json" | "html" | "text" | null;
  providerBodyShape: "error-envelope" | "detail" | "array-detail" | "other-json" | null;
  providerDetailSha256: string | null;
  providerDetailEntries: number | null;
  providerHeaders: Record<string, string> | undefined;
  requestBodyBytes: number | null;
} {
  const source = GatewayError.isInstance(err) ? "gateway"
    : err instanceof ModelRouterError ? "router"
      : APICallError.isInstance(err) ? "api_call"
        : hasAbortError(err) ? "transport_abort"
          : isDroppedStreamError(err) ? "dropped_stream"
            : "unknown";
  const statusCode = mapped.statusCode ?? responseStatus;
  const refusalReason = APICallError.isInstance(err)
    ? codexRefusalReason(err.statusCode, err.data, err.responseBody, err.message)
    : undefined;
  return {
    source,
    statusCode: typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
      ? statusCode
      : null,
    code: mapped.code,
    retryable: mapped.isRetryable,
    errorName: safeLinkedErrorName(err),
    causeName: safeLinkedErrorName(typeof err === "object" && err !== null && "cause" in err ? err.cause : undefined),
    callerAborted,
    ...(refusalReason === undefined ? {} : { codexRefusalReason: refusalReason }),
    providerError: APICallError.isInstance(err)
      ? providerErrorFields(err.data) ?? providerErrorFields(err.responseBody)
      : undefined,
    ...providerRejectionShape(err)
  };
}

/**
 * When a provider answers a rejection without the usual error envelope, the
 * body itself carries the reason only in its shape: a WAF page, a FastAPI
 * {detail} body, or an empty body each means a different failure class. The
 * diagnostic keeps the byte count, the body's kind and envelope shape, a small
 * allowlist of response headers that never carry request content, and the
 * outgoing request's byte size so an oversized payload shows up as a number
 * rather than a guess. No provider-authored string is recorded: a {detail}
 * payload leaves only a sha256 fingerprint and its entry count, so repeated
 * identical rejections correlate without text that could echo the request.
 */
function providerRejectionShape(err: unknown): {
  providerBodyBytes: number | null;
  providerBodyKind: "empty" | "json" | "html" | "text" | null;
  providerBodyShape: "error-envelope" | "detail" | "array-detail" | "other-json" | null;
  providerDetailSha256: string | null;
  providerDetailEntries: number | null;
  providerHeaders: Record<string, string> | undefined;
  requestBodyBytes: number | null;
} {
  const empty: {
    providerBodyBytes: number | null;
    providerBodyKind: "empty" | "json" | "html" | "text" | null;
    providerBodyShape: "error-envelope" | "detail" | "array-detail" | "other-json" | null;
    providerDetailSha256: string | null;
    providerDetailEntries: number | null;
    providerHeaders: Record<string, string> | undefined;
    requestBodyBytes: number | null;
  } = {
    providerBodyBytes: null,
    providerBodyKind: null,
    providerBodyShape: null,
    providerDetailSha256: null,
    providerDetailEntries: null,
    providerHeaders: undefined,
    requestBodyBytes: null
  };
  if (!APICallError.isInstance(err)) return empty;
  const body = err.responseBody;
  const shape = { ...empty, providerBodyBytes: typeof body === "string" ? Buffer.byteLength(body) : null };
  const trimmed = typeof body === "string" ? body.trimStart() : "";
  if (trimmed.length === 0) {
    shape.providerBodyKind = "empty";
  } else if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    shape.providerBodyKind = "json";
    const parsed = parseJsonObject(err.data) ?? parseJsonObject(body);
    if (parsed !== undefined) {
      const detail = (parsed as { detail?: unknown }).detail;
      if (typeof parsed.error === "object" && parsed.error !== null) {
        shape.providerBodyShape = "error-envelope";
      } else if (detail !== undefined) {
        shape.providerBodyShape = Array.isArray(detail) ? "array-detail" : "detail";
        try {
          shape.providerDetailSha256 = createHash("sha256").update(JSON.stringify(detail)).digest("hex").slice(0, 12);
        } catch {
          // Fingerprint stays absent when the detail cannot be serialized.
        }
        if (Array.isArray(detail)) shape.providerDetailEntries = detail.length;
      } else {
        shape.providerBodyShape = "other-json";
      }
    } else {
      shape.providerBodyShape = "other-json";
    }
  } else if (trimmed.startsWith("<")) {
    shape.providerBodyKind = "html";
  } else {
    shape.providerBodyKind = "text";
  }
  const headers = err.responseHeaders;
  if (headers && typeof headers === "object") {
    const picked: Record<string, string> = {};
    for (const key of ["content-type", "server", "cf-ray", "x-request-id", "retry-after", "via"]) {
      const value = (headers as Record<string, string>)[key];
      if (typeof value === "string" && value.length > 0) picked[key] = value.slice(0, 120);
    }
    if (Object.keys(picked).length > 0) shape.providerHeaders = picked;
  }
  try {
    shape.requestBodyBytes = Buffer.byteLength(JSON.stringify(err.requestBodyValues ?? {}));
  } catch {
    // Request shape stays absent when the values cannot be serialized.
  }
  return shape;
}

function parseJsonObject(body: unknown): Record<string, unknown> | undefined {
  try {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ChatGPT Codex backend refuses a model the member's plan does not include
 * with a 4xx that calls that model unsupported or unavailable. Only the
 * member's own Codex account is judged this way: a managed or key-backed
 * route has no plan to be outside of.
 */
function codexModelNotInPlan(provider: string, status: number | undefined, ...details: unknown[]): boolean {
  return provider.includes("Codex account") && isCodexModelRefusal(status, ...details);
}

/** AI Gateway reports an empty account as either 402 or a quota-shaped 429. */
function gatewayCreditsExhausted(status: number | undefined, ...details: unknown[]): boolean {
  if (status === 402) return true;
  if (status !== 429) return false;
  const detail = details.map(errorText).join(" ");
  return detail.includes("quota")
    || detail.includes("insufficient")
    || detail.includes("exhausted")
    || detail.includes("credit")
    || detail.includes("balance")
    || detail.includes("spend limit");
}

/** Error bodies are only used to classify a failure and are never returned to a caller. */
function errorText(value: unknown): string {
  if (typeof value === "string") return value.toLowerCase();
  if (typeof value !== "object" || value === null) return "";
  try {
    return JSON.stringify(value).toLowerCase();
  } catch {
    return "";
  }
}

interface UsageRecordInput {
  tenantId: string;
  model: string;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  outcome: string;
  latencyMs: number;
  startedAt: Date;
}

interface ConsoleUsageRecordInput {
  actionId: string;
  model: string;
  metering: ManagedModelMetering | undefined;
  outcome: string;
  startedAt: Date;
}

function buildUsageRecorder(tenant: Tenant, route: { current: string }) {
  return (input: UsageRecordInput): Promise<void> => {
    return recordModelUsage(
      {
        tenantId: input.tenantId,
        route: route.current,
        model: input.model,
        inputTokens: input.inputTokens ?? null,
        outputTokens: input.outputTokens ?? null,
        outcome: input.outcome,
        latencyMs: input.latencyMs,
        startedAt: input.startedAt
      },
      tenant.postgresUrl
    );
  };
}

function buildConsoleUsageRecorder(tenant: Tenant, attribution: ConsoleUsageAttribution | undefined) {
  if (attribution === undefined) return undefined;
  return (input: ConsoleUsageRecordInput): Promise<void> => recordConsoleModelUsage({
    orgId: tenant.tenantId,
    actionId: input.actionId,
    clerkUserId: attribution.clerkUserId,
    sessionId: attribution.sessionId,
    model: input.model,
    inputTokens: input.metering?.inputTokens,
    cachedInputTokens: input.metering?.cachedInputTokens,
    outputTokens: input.metering?.outputTokens,
    costStatus: "not_billed",
    outcome: input.outcome,
    startedAt: input.startedAt
  }, tenant.postgresUrl);
}

function redactErrorText(m: string): string {
  // Strip Postgres URLs and password-like query parameters that can appear in pg errors.
  return m
    .replace(/\b(postgres(?:ql)?):\/\/[^:]+:[^@]+@/gi, "$1://***:***@")
    .replace(/\b(password=[^;&\s]+)/gi, "password=***");
}

function redactErrorMessage(cause: unknown): string {
  if (!(cause instanceof Error)) return "unknown";
  return redactErrorText(cause.message);
}

/**
 * Only fields the provider owns reach the log: a provider's free-text can echo
 * the request, so the body's message and raw text are never recorded.
 */
function providerErrorFields(body: unknown): Record<string, unknown> | undefined {
  try {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const error = (parsed as { error?: unknown }).error;
    if (typeof error !== "object" || error === null) return undefined;
    const fields: Record<string, unknown> = {};
    for (const key of ["type", "code", "param"]) {
      const value = (error as Record<string, unknown>)[key];
      if (value === undefined || value === null) continue;
      fields[key] = String(value).slice(0, 120);
    }
    return Object.keys(fields).length === 0 ? undefined : fields;
  } catch {
    return undefined;
  }
}

/**
 * Callers receive a classified error with the provider's detail stripped; the
 * raw error still carries what a postmortem needs. Server logs keep the parts
 * that cannot echo request content: status codes, the provider's structured
 * error type/code/param, and local transport messages.
 */
export function logProviderInferenceError(
  err: unknown,
  mapped: unknown,
  context: { phase: "generate" | "stream"; actionId?: string; model?: string }
): void {
  if (!(mapped instanceof ModelRouterError) || mapped.code === "cancelled") return;
  if (err instanceof ModelRouterError) return;
  const detail: Record<string, unknown> = {
    phase: context.phase,
    model: context.model,
    actionId: context.actionId,
    mappedCode: mapped.code
  };
  if (APICallError.isInstance(err)) {
    detail.name = err.name;
    detail.statusCode = err.statusCode;
    const provider = providerErrorFields(err.responseBody);
    if (provider !== undefined) detail.provider = provider;
  } else if (GatewayError.isInstance(err)) {
    detail.name = err.name;
    detail.statusCode = err.statusCode;
    detail.providerType = err.type;
  } else if (err instanceof Error && !(err instanceof ModelRouterError)) {
    // Local transport and SDK failures are not provider echoes; the message is safe to keep.
    detail.name = err.name;
    detail.message = redactErrorMessage(err).slice(0, 400);
  } else {
    // The gateway serializes some mid-stream failures as bare strings or plain
    // objects. Their text can echo the request, so the log keeps only the
    // provider's own fields when present, otherwise a content-free fingerprint
    // that still correlates repeated identical failures.
    const provider = providerErrorFields(err);
    if (provider !== undefined) {
      detail.provider = provider;
    } else {
      let raw: string | undefined;
      try {
        raw = typeof err === "string" ? err : JSON.stringify(err);
      } catch {
        raw = undefined;
      }
      detail.rawType = typeof err;
      if (raw !== undefined) {
        detail.rawSha256 = createHash("sha256").update(raw).digest("hex").slice(0, 16);
        detail.rawBytes = raw.length;
      }
    }
  }
  console.error("provider inference error", detail);
}

function logUsageFailure(cause: unknown): void {
  console.error("model usage recording failed:", {
    name: cause instanceof Error ? cause.name : "Unknown",
    message: redactErrorMessage(cause)
  });
}

function tokenCounts(usage: {
  inputTokens?: { total?: number; cacheRead?: number } | number | undefined;
  outputTokens?: { total?: number; reasoning?: number } | number | undefined;
} | undefined): ManagedModelMetering {
  const input =
    typeof usage?.inputTokens === "number"
      ? usage.inputTokens
      : usage?.inputTokens?.total;
  const output =
    typeof usage?.outputTokens === "number"
      ? usage.outputTokens
      : usage?.outputTokens?.total;
  return {
    inputTokens: input,
    cachedInputTokens: typeof usage?.inputTokens === "object" ? usage.inputTokens?.cacheRead : undefined,
    outputTokens: output,
    reasoningTokens: typeof usage?.outputTokens === "object" ? usage.outputTokens?.reasoning : undefined
  };
}

function extractFinishReason(finishReason: unknown): string {
  if (finishReason == null) return "unknown";
  if (typeof finishReason === "object" && "unified" in finishReason && typeof (finishReason as { unified?: unknown }).unified === "string") {
    return (finishReason as { unified: string }).unified;
  }
  if (typeof finishReason === "string") return finishReason;
  return String(finishReason);
}

/**
 * The usage and billing outcome of a mapped inference error. A member's stop is
 * a cancellation for the ledger even though it leaves `mapInferenceError`
 * unwrapped so eve records its name.
 */
export function usageOutcomeOf(mapped: unknown): string {
  if (mapped instanceof ModelRouterError) return mapped.code;
  return isMemberStop(mapped) ? "cancelled" : "error";
}

function providerFailureIsRefundable(outcome: string): boolean {
  // The provider response is never safely billable when Puffle cannot classify
  // it. Cancellation is customer-directed; every provider or Puffle failure
  // releases the attempted charge in full.
  return outcome !== "cancelled";
}

/** Allows every model call and records nothing. Used where no one is charged. */
export const noopManagedModelBilling: ManagedModelBillingBoundary = {
  async authorize(input) {
    return { authorized: true, decision: { orgId: input.orgId, actionId: input.actionId, mode: "billable" } };
  },
  async settle(_input) {
    // Linked Codex accounts use the member's subscription, not Puffle's balance.
  },
  async refund(_input) {
    // Linked Codex accounts are not managed by Puffle's ledger.
  },
  async markUnpriced(_input) {
    // Linked Codex accounts do not hit Puffle's ledger.
  }
};

interface BuildInferenceModelOptions {
  timingScope?: RuntimeTimingScope;
  tenant: Tenant;
  credentialPrincipalId: string;
  route?: typeof MANAGED_ROUTE | typeof LINKED_ROUTE | typeof CLAUDE_ROUTE | typeof BYOK_ROUTE;
  providerModel: string;
  requestedModel: ApprovedPuffleModel;
  attachmentModel?: PuffleModelChoice;
  billing: ManagedModelBillingBoundary;
  personalCredentialGeneration?: number;
  personalCredentialLocator?: string;
  /** The connected account's key, when a person has more than one for the provider. */
  personalCredentialProvider?: string;
  /** Which member-owned provider key serves a `byok` route turn. */
  byokProvider?: ByokProvider;
  /** The member's saved effort for their personal Codex model; ignored on the managed route. */
  reasoningEffort?: ReasoningEffort | null;
  managedOpenAI?: ManagedOpenAIEnv;
  managedVenice?: ManagedVeniceEnv;
  consoleUsageAttribution?: ConsoleUsageAttribution;
  consoleAttachmentContext?: { orgId: string; sessionId: string; principalId: string; draftKey?: string };
  fileAttachmentContext?: { scope: import("@puffle/memory").FileUploadScope; sessionId: string };
  /** Background source text can quote chat markers without requesting their bytes. */
  hydrateChatReferences?: boolean;
  onProviderFailure?: (error: unknown) => void;
}

function buildInferenceModel({
  timingScope,
  tenant,
  credentialPrincipalId,
  route = MANAGED_ROUTE,
  providerModel,
  requestedModel,
  attachmentModel = requestedModel,
  billing,
  personalCredentialGeneration,
  personalCredentialLocator,
  personalCredentialProvider,
  byokProvider,
  reasoningEffort = null,
  managedOpenAI,
  managedVenice,
  consoleUsageAttribution,
  consoleAttachmentContext,
  fileAttachmentContext,
  hydrateChatReferences = true,
  onProviderFailure
}: BuildInferenceModelOptions): LanguageModel {
  // Keep asynchronous settlement asynchronous; only observe its existing promise.
  if (route === MANAGED_ROUTE) {
    const boundary = billing;
    const scope = timingScope ?? { orgId: tenant.tenantId };
    billing = {
      authorize: input => timeRuntimeStage({ ...scope, actionId: input.actionId }, "managed_billing_authorize", () => boundary.authorize(input)),
      settle: input => timeRuntimeStage({ ...scope, actionId: input.actionId }, "managed_billing_settle", () => boundary.settle(input)),
      refund: input => timeRuntimeStage({ ...scope, actionId: input.actionId }, "managed_billing_refund", () => boundary.refund(input)),
      markUnpriced: input => timeRuntimeStage({ ...scope, actionId: input.actionId }, "managed_billing_unpriced", () => boundary.markUnpriced(input))
    };
  }
  const memberAccountRoute = route === LINKED_ROUTE || route === CLAUDE_ROUTE || route === BYOK_ROUTE;
  const responseTimeoutMs = memberAccountRoute
    ? codexAccountResponseTimeoutMs()
    : managedResponseTimeoutMs();
  const servedModel = providerModel;
  const usageRoute: { current: string } = { current: route };
  const linkedResponseStatus = new AsyncLocalStorage<{ statusCode: number | null }>();
  // Only console chats have a Stop button, and only they have a row to stop in.
  // A stop answers only the turn it was read for: a flag read just before the
  // member sent again must not stop the next turn, so the shared read is keyed
  // by turn and a call without one reads on its own.
  const stopSessionId = consoleUsageAttribution?.sessionId;
  const stopTurnId = timingScope?.turnId;
  // The check names its own turn, so it cannot see the previous turn's stop
  // before the row's run status catches up with this turn.
  const stopTurnSequence = turnSequenceOf(stopTurnId);
  const readStop = stopSessionId === undefined ? undefined : () => withTenantDatabase(tenant.postgresUrl,
    () => chatStopRequested(tenant.tenantId, stopSessionId, stopTurnSequence));
  const stopRequested = readStop === undefined || stopTurnId === undefined ? readStop
    : sharedMemberStopCheck(`${tenant.tenantId}\0${stopSessionId}\0${stopTurnId}`, readStop);
  const stoppable = (transport: typeof fetch): typeof fetch =>
    stopRequested === undefined ? transport : fetchWithMemberStop(transport, stopRequested);

  // One cache key per conversation, for every channel. Automation runs used
  // to share the principal's key, so every agent in a workspace competed for
  // one cache slot and about half their steps re-read the whole prompt.
  const cacheSessionId = consoleUsageAttribution?.sessionId ?? timingScope?.sessionId;
  const memberKeyModel = memberAccountRoute && personalCredentialGeneration !== undefined && personalCredentialLocator !== undefined
    ? route === CLAUDE_ROUTE
      ? buildClaudeSubscriptionModel(
          { principalId: credentialPrincipalId, generation: personalCredentialGeneration, locator: personalCredentialLocator },
          providerModel,
          {
            responseTimeoutMs,
            ...(personalCredentialProvider === undefined ? {} : { store: controlPlaneModelSecretStoreFor(personalCredentialProvider) }),
            onToolDiagnostic: claudeToolObserver(timingScope ?? { orgId: tenant.tenantId }),
            ...(reasoningEffort === null ? {} : { effort: reasoningEffort }),
            onAccountFailure: async (code) => {
              await updateUserModelConnectionHealth({ principalId: credentialPrincipalId, provider: personalCredentialProvider ?? "claude",
                expectedGeneration: personalCredentialGeneration, status: "reauthentication_required", lastErrorCode: code });
            },
            onUsage: (usage) => {
              trackUsageWrite(recordUserModelUsage({ principalId: credentialPrincipalId, provider: personalCredentialProvider ?? "claude",
                expectedGeneration: personalCredentialGeneration, usage }));
            },
            ...(stopRequested === undefined ? {} : { stopRequested })
          }
        )
      : route === BYOK_ROUTE
      ? buildByokModel(
          { principalId: credentialPrincipalId, generation: personalCredentialGeneration, locator: personalCredentialLocator },
          byokProvider ?? "openai",
          providerModel,
          { responseTimeoutMs, modelFetch: stoppable(globalThis.fetch), reasoningEffort: reasoningEffort ?? undefined }
        )
      : buildPersonalCodexModel(
          { principalId: credentialPrincipalId, generation: personalCredentialGeneration, locator: personalCredentialLocator },
          providerModel,
          {
            responseTimeoutMs,
            ...(personalCredentialProvider === undefined ? {} : { store: controlPlaneModelSecretStoreFor(personalCredentialProvider) }),
            modelFetch: stoppable(globalThis.fetch),
            onTransportFailure: (diagnostic) => console.warn("linked Codex transport diagnostic", {
              sessionId: consoleUsageAttribution?.sessionId ?? null,
              model: providerModel,
              ...diagnostic
            }),
            onResponseStatus: (statusCode) => {
              const action = linkedResponseStatus.getStore();
              if (action !== undefined) action.statusCode = statusCode;
            },
            reasoningEffort: reasoningEffort ?? undefined,
            fastTier: true,
            promptCacheKey: `puffle-${cacheSessionId ?? credentialPrincipalId}`,
            ...(cacheSessionId === undefined ? {} : { sessionId: cacheSessionId })
          }
        )
    : undefined;

  let baseModel: LanguageModelV4 | undefined = memberKeyModel;
  // A catalog entry tagged `serve` bypasses the AI gateway: it keeps the
  // managed billing route and the picker's model id, but the request goes to
  // the lab's own API under the deployment's key.
  const managedServe = route === MANAGED_ROUTE ? puffleModelCatalogEntry(providerModel)?.serve : undefined;
  if (managedServe === "openai") {
    if (managedOpenAI?.apiKey === undefined) {
      throw new ModelRouterError("model_unavailable", `${requestedModel} is served through OpenAI, which is not configured`, {
        statusCode: 503
      });
    }
    baseModel = withManagedStreamStartTimeout(createOpenAI({
      apiKey: managedOpenAI.apiKey,
      baseURL: managedOpenAI.baseUrl,
      fetch: stoppable(managedProviderFetch(responseTimeoutMs))
    }).responses(unqualifiedModelId(providerModel)) as LanguageModelV4, responseTimeoutMs);
  } else if (managedServe === "venice") {
    if (managedVenice?.apiKey === undefined) {
      throw new ModelRouterError("model_unavailable", `${requestedModel} is served through Venice, which is not configured`, {
        statusCode: 503
      });
    }
    baseModel = createOpenAICompatible({
      name: "venice",
      apiKey: managedVenice.apiKey,
      baseURL: managedVenice.baseUrl,
      fetch: stoppable(managedProviderFetch(responseTimeoutMs))
    }).chatModel(unqualifiedModelId(providerModel)) as LanguageModelV4;
  }
  if (baseModel === undefined) {
    throw new ModelRouterError("model_unavailable", `${requestedModel} has no configured direct provider`, {
      statusCode: 503
    });
  }
  baseModel = withModelToolSchemas(baseModel);
  const actualServedModel = (responseModel: unknown): string => {
    if (typeof responseModel !== "string" || responseModel.length === 0) return servedModel;
    if (managedServe === undefined || responseModel.includes("/")) return responseModel;
    return `${managedServe}/${responseModel}`;
  };
  const webSearchBackend = route === LINKED_ROUTE
    ? "openai"
    : route === CLAUDE_ROUTE ? "anthropic"
    : route === BYOK_ROUTE
      ? (byokProvider === "anthropic" ? "anthropic" : byokProvider === "openrouter" ? "openrouter" : "openai")
      : managedServe === "openai" ? "openai" : "exa";
  baseModel = withWebSearchRouting(withGenerationTelemetry(withModelFirstTextTiming(baseModel), { webSearchBackend }), {
    backend: webSearchBackend,
    modelLabel: route === MANAGED_ROUTE
      ? providerModel
      : route === CLAUDE_ROUTE ? `claude-subscription/${providerModel}`
      : route === BYOK_ROUTE
        ? `byok-${byokProvider ?? "openai"}/${providerModel}`
        : `codex-account/${providerModel}`
  });
  const recordUsage = buildUsageRecorder(tenant, usageRoute);
  const recordConsoleUsage = buildConsoleUsageRecorder(tenant, consoleUsageAttribution);
  const consoleUsageForBilling = (input: ConsoleUsageRecordInput): ConsoleUsageForBilling | undefined => {
    if (consoleUsageAttribution === undefined) return undefined;
    return { ...consoleUsageAttribution, model: input.model, metering: input.metering, outcome: input.outcome, startedAt: input.startedAt };
  };
  const billingSessionId = timingScope?.sessionId ?? consoleUsageAttribution?.sessionId;
  const trackBillingWrite = (work: Promise<unknown>): Promise<unknown> | undefined => {
    trackUsageWrite(work);
    if (route !== MANAGED_ROUTE) return;
    // Background callers have no terminal hook to retain their final write.
    if (billingSessionId === undefined) return work.catch(() => undefined);
    retainManagedBillingWrite(tenant.tenantId, billingSessionId, work);
  };
  const trackSettlement = (
    work: Promise<void>,
    input: ConsoleUsageRecordInput
  ): Promise<unknown> | undefined => {
    // Managed usage is written inside the ledger transaction. A member's own
    // key or subscription has no Puffle charge, so it is recorded separately
    // rather than as a zero-dollar measured cost.
    return trackBillingWrite(memberAccountRoute && recordConsoleUsage !== undefined
      ? work.then(() => recordConsoleUsage(input))
      : work);
  };
  const persistLinkedAuthFailure = async (cause: unknown): Promise<void> => {
    // The Claude adapter records its own reason through onAccountFailure, and
    // a blocked account must keep that reason: "auth" would tell the member to
    // generate a new token when billing or verification is what needs fixing.
    if (
      !memberAccountRoute ||
      route === CLAUDE_ROUTE ||
      personalCredentialGeneration === undefined ||
      !(cause instanceof ModelRouterError) ||
      cause.code !== "auth"
    ) return;
    try {
      await updateUserModelConnectionHealth({
        principalId: credentialPrincipalId,
        provider: route === BYOK_ROUTE ? byokProvider ?? "openai" : personalCredentialProvider ?? "codex",
        expectedGeneration: personalCredentialGeneration,
        status: "reauthentication_required",
        lastErrorCode: "auth"
      });
    } catch (updateCause) {
      console.error("failed to persist linked Codex authentication failure", {
        name: updateCause instanceof Error ? updateCause.name : "Error",
        message: redactErrorMessage(updateCause)
      });
    }
  };
  const ownerAccountFailure = (cause: unknown): unknown =>
    route === LINKED_ROUTE && cause instanceof ModelRouterError && cause.code === "auth"
      ? new ModelRouterError("codex_unavailable", "The selected Codex account's authentication failed. Reconnect it or select another Codex account in Models.", { statusCode: cause.statusCode })
      : cause;
  const providerLabel = () => route === LINKED_ROUTE
      ? "the member's Codex account"
      : route === CLAUDE_ROUTE ? "the member's Claude subscription"
      : route === BYOK_ROUTE
        ? `the member's ${byokProvider === "anthropic" ? "Anthropic" : byokProvider === "openrouter" ? "OpenRouter" : "OpenAI"} key`
        : "Puffle's inference";
  const reportProviderFailure = (error: unknown): void => {
    try {
      onProviderFailure?.(error);
    } catch {
      // Diagnostics must not change inference outcome or delivery.
    }
  };
  const logLinkedInferenceFailure = (
    error: unknown,
    mapped: unknown,
    actionId: string,
    phase: "generate" | "stream_start" | "stream_read",
    callerAborted: boolean,
    responseStatus?: number | null
  ): void => {
    if (route !== LINKED_ROUTE || !(mapped instanceof ModelRouterError)
      || !["inference", "invalid_model_request", "model_not_in_plan"].includes(mapped.code)) return;
    console.warn("linked Codex inference diagnostic", {
      sessionId: consoleUsageAttribution?.sessionId ?? null,
      actionId,
      phase,
      model: providerModel,
      ...linkedInferenceDiagnostic(error, mapped, callerAborted, responseStatus)
    });
  };

  return wrapLanguageModel({
    model: baseModel,
    middleware: {
      specificationVersion: "v4" as const,
      transformParams: ({ params }) => timeRuntimeStage(timingScope ?? { orgId: tenant.tenantId }, "attachment_hydration", async () => {
        let hydratedPrompt: typeof params.prompt;
        // Every file the prompt names checked the chat's lineage, owner and
        // draft again. One check per model step now answers all of them; the
        // next step checks afresh.
        let fileLineage: Promise<string[]> | undefined;
        let storedFileAccess: Promise<{ environment: string; sourceSessionIds: string[] } | null> | undefined;
        try {
          const drivePrompt = hydrateChatReferences ? attachDriveFileReferences(params.prompt) : params.prompt;
          const filePathPrompt = hydrateChatReferences ? await attachFileAttachmentPaths(drivePrompt, async (attachmentId) => {
            if (fileAttachmentContext === undefined) return null;
            return withTenantDatabase(tenant.postgresUrl, async () => {
              const { scope, sessionId } = fileAttachmentContext;
              fileLineage ??= (async () => {
                const lineage = consoleAttachmentContext === undefined ? null : await getTrustedConsoleChatLineage(scope.orgId, sessionId);
                return [...new Set([...(lineage?.priorSessionIds ?? []), sessionId])];
              })();
              const sourceSessionIds = await fileLineage;
              const [file, copy, owner] = await Promise.all([
                getFileUpload(scope, attachmentId, sourceSessionIds),
                getFileAttachmentCopy(scope, attachmentId, sessionId),
                sessionComputerOwner(sessionId)
              ]);
              if (file?.state !== "uploaded" || copy?.state !== "ready" || owner?.tenantId !== scope.orgId) return null;
              const identity = sessionComputerIdentity(scope.orgId, sessionId, owner.generation);
              if (copy.ownerGeneration !== String(owner.generation) || copy.computerIdentity !== identity.machineKey) return null;
              return { filename: file.filename, mediaType: file.mediaType, bytes: file.bytes, path: copy.relativePath };
            });
          }) : drivePrompt;
          hydratedPrompt = hydrateChatReferences ? await attachStoredChatFiles(filePathPrompt, async (file) => {
            if (consoleAttachmentContext === undefined) return null;
            return withTenantDatabase(tenant.postgresUrl, async () => {
              const { orgId, sessionId, principalId, draftKey } = consoleAttachmentContext;
              storedFileAccess ??= (async () => {
                const chat = await getTrustedConsoleChatLineage(orgId, sessionId);
                if (chat === null && draftKey === undefined) return null;
                const summary = chat === null ? null : await getConsoleChatSummary(orgId, chat.sessionId);
                if (summary?.ownerId !== null && summary?.ownerId !== undefined && summary.ownerId !== principalId) return null;
                const registeredDraft = draftKey === undefined ? null : await registerConsoleChatDraft(orgId, principalId, draftKey);
                if (draftKey !== undefined && (registeredDraft === null || registeredDraft.state === "rejected" || registeredDraft.state === "expired")) return null;
                const savedDraftKey = summary?.draftKey;
                const draftSessionId = savedDraftKey === undefined ? null : await getConsoleChatDraftSession(orgId, savedDraftKey);
                const sourceSessionIds = chat === null
                  ? [sessionId, draftKey].filter((value): value is string => typeof value === "string")
                  : [...new Set([
                    chat.sessionId, ...[...chat.priorSessionIds].reverse(),
                    ...(draftKey === undefined ? [] : [draftKey]),
                    ...(savedDraftKey === undefined ? [] : [savedDraftKey]),
                    ...(draftSessionId === null ? [] : [draftSessionId])
                  ])];
                return { environment: chat?.environment ?? consoleEnvironment(), sourceSessionIds };
              })();
              const access = await storedFileAccess;
              if (access === null) return null;
              const { environment, sourceSessionIds } = access;
              const input = { orgId, environment, sourceSessionIds, file };
              const read = async () => {
                const stored = await loadUploadedChatFile(input);
                if (stored !== null || !UPLOADED_CHAT_FILE_ID.test(file.id)) return stored;
                await finalizeUploadedChatFileChunks({
                  orgId, environment, principalId, sourceSessionId: sessionId, files: [file]
                });
                return loadUploadedChatFile(input);
              };
              // Authorization above and accepted chunk metadata remain fresh on
              // every step. Missing turn identity or metadata disables reuse.
              if (timingScope?.turnId === undefined) return read();
              const version = await uploadedChatFileVersion(input);
              if (version === null) return read();
              return pdfTurnInputs.load({ orgId, environment, sourceSessionIds, principalId,
                sessionId, turnId: timingScope.turnId }, file, version, read);
            });
          }, async (file) => {
            if (fileAttachmentContext === undefined) return null;
            return withTenantDatabase(tenant.postgresUrl, async () => {
              const { scope, sessionId } = fileAttachmentContext;
              const [copy, owner] = await Promise.all([
                getChatFileCopy(scope, file.id, sessionId),
                sessionComputerOwner(sessionId)
              ]);
              if (copy === null || copy.state === "failed" || owner?.tenantId !== scope.orgId) return null;
              const identity = sessionComputerIdentity(scope.orgId, sessionId, owner.generation);
              if (copy.ownerGeneration !== String(owner.generation) || copy.computerIdentity !== identity.machineKey) return null;
              // Only a live-lease copy on this computer can still complete;
              // it gets a pending note instead of a staging-failure note.
              // Anything else is a proven absence for this turn.
              if (copy.state === "copying") return copy.leaseLive ? { pending: true as const, path: copy.relativePath } : null;
              // The marker's name wins so the manifest matches the file part the
              // model already sees; a ledger-discovered copy may carry a fallback.
              return { filename: file.filename ?? copy.filename, mediaType: file.mediaType, bytes: file.bytes, path: copy.relativePath };
            });
          }) : filePathPrompt;
        } catch (cause) {
          console.warn("chat file model input unavailable", {
            sessionId: consoleAttachmentContext?.sessionId,
            causeName: cause instanceof Error ? cause.name : typeof cause,
            causeMessage: cause instanceof Error ? cause.message : String(cause),
            ...chatImageFailure(cause)
          });
          throw new ModelRouterError("attachment_unavailable", "Your attachment could not be loaded for this response. Try sending it again.");
        }
        const acceptsImages = attachmentCapabilitiesForModel(attachmentModel).mediaTypes.some((mediaType) => mediaType.startsWith("image/"));
        const promoted = promoteChatMediaToolResults(hydratedPrompt, acceptsImages);
        // The latest send still refuses an attachment the model cannot read;
        // only parts left over from history and tool results get dropped.
        let lastUser = -1;
        promoted.forEach((message, index) => {
          if (message.role === "user") lastUser = index;
        });
        const attachmentError = lastUser < 0 ? null : attachmentErrorForMessage(attachmentModel, promoted[lastUser]!.content);
        if (attachmentError !== null) {
          throw new ModelRouterError("attachment_unsupported", attachmentError, { statusCode: 400 });
        }
        const prompt = omitUnreadableAttachments(attachmentModel, promoted);
        if (hydratedPrompt !== params.prompt || prompt !== hydratedPrompt) {
          console.info("chat attachment model input", {
            sessionId: consoleAttachmentContext?.sessionId,
            route,
            model: providerModel,
            storedPdf: hydratedPrompt !== params.prompt,
            toolImage: prompt !== hydratedPrompt
          });
        }
        if (route !== MANAGED_ROUTE) return { ...params, prompt };
        const openAIOptions = params.providerOptions?.openai;
        const enableReasoning = puffleModelCatalogEntry(providerModel)?.provider === "openai" && providerModel === DEFAULT_MANAGED_MODEL
          && openAIOptions?.reasoningEffort === undefined && params.reasoning === undefined;
        // Normal defaults to reasoning for multi-step work; OpenAI defaults to none.
        const budget = managedModelCallBudget(providerModel, params);
        return { ...params, prompt, ...(budget.maxOutputTokens === undefined ? {} : { maxOutputTokens: Number(budget.maxOutputTokens) }), ...(enableReasoning ? { providerOptions: {
          ...params.providerOptions,
          openai: {
            ...openAIOptions,
            reasoningEffort: "medium"
          }
        } } : {}) };
      }),
      wrapGenerate({ doGenerate, params }) {
        const budget: Partial<ManagedModelCallBudget> = route === MANAGED_ROUTE ? managedModelCallBudget(providerModel, params) : {};
        const actionId = randomUUID();
        const responseStatus = { statusCode: null as number | null };
        const startedAt = Date.now();
        const persistUsage = (outcome: string, usage?: ManagedModelMetering, modelForUsage: string = servedModel) => {
          const latencyMs = Date.now() - startedAt;
          trackUsageWrite(recordUsage({
            tenantId: tenant.tenantId,
            model: modelForUsage,
            inputTokens: usage?.inputTokens,
            outputTokens: usage?.outputTokens,
            outcome,
            latencyMs,
            startedAt: new Date(startedAt)
          }));
        };

        let inferenceBegan = false;
        let decision: BillingPolicyDecision | undefined;
        return Promise.resolve(billing.authorize({ orgId: tenant.tenantId, actionId, requestedModel, ...budget }))
          .then((authorization) => {
            if (!authorization.authorized) throw new ModelRouterError("billing_paused", "the organization balance cannot fund more model work");
            decision = authorization.decision;
            inferenceStarted();
            inferenceBegan = true;
            return linkedResponseStatus.run(responseStatus, doGenerate);
          })
          .then(async (result) => {
            const usage = tokenCounts(result.usage);
            const finishReason = extractFinishReason(result.finishReason);
            const responseModel = typeof result.response?.modelId === "string" ? result.response.modelId : undefined;
            const modelForUsage = actualServedModel(responseModel);
            persistUsage(finishReason, usage, modelForUsage);
            if (usage.inputTokens === undefined || usage.outputTokens === undefined) {
              await trackSettlement(
                billing.markUnpriced({ orgId: tenant.tenantId, actionId, requestedModel, ...budget, reason: "provider omitted required usage", decision: decision!, consoleUsage: consoleUsageForBilling({ actionId, model: modelForUsage, metering: usage, outcome: finishReason, startedAt: new Date(startedAt) }) }),
                { actionId, model: modelForUsage, metering: usage, outcome: finishReason, startedAt: new Date(startedAt) }
              );
            } else {
              await trackSettlement(
                billing.settle({ orgId: tenant.tenantId, actionId, requestedModel, ...budget, servedModel: modelForUsage, metering: usage, outcome: finishReason, decision: decision!, consoleUsage: consoleUsageForBilling({ actionId, model: modelForUsage, metering: usage, outcome: finishReason, startedAt: new Date(startedAt) }) }),
                { actionId, model: modelForUsage, metering: usage, outcome: finishReason, startedAt: new Date(startedAt) }
              );
            }
            return result;
          })
          .catch(async (err: unknown) => {
            reportProviderFailure(err);
            const mapped = mapInferenceError(err, providerLabel(), params.abortSignal?.aborted === true);
            logLinkedInferenceFailure(err, mapped, actionId, "generate", params.abortSignal?.aborted === true, responseStatus.statusCode);
            await persistLinkedAuthFailure(mapped);
            persistUsage(usageOutcomeOf(mapped));
            if (inferenceBegan) {
              const outcome = usageOutcomeOf(mapped);
              const work = providerFailureIsRefundable(outcome)
                ? billing.refund({ orgId: tenant.tenantId, actionId, outcome, decision: decision! })
                : billing.settle({ orgId: tenant.tenantId, actionId, requestedModel, ...budget, servedModel, metering: undefined, outcome, decision: decision!, consoleUsage: consoleUsageForBilling({ actionId, model: servedModel, metering: undefined, outcome, startedAt: new Date(startedAt) }) });
              if (providerFailureIsRefundable(outcome)) await trackBillingWrite(work);
              else await trackSettlement(
                work,
                { actionId, model: servedModel, metering: undefined, outcome, startedAt: new Date(startedAt) }
              );
            }
            throw ownerAccountFailure(mapped);
          })
          .finally(() => {
            // Authorization can fail before inferenceStarted().
            if (inferenceBegan) inferenceFinished();
          });
      },
      async wrapStream({ doStream, params }) {
        const budget: Partial<ManagedModelCallBudget> = route === MANAGED_ROUTE ? managedModelCallBudget(providerModel, params) : {};
        const actionId = randomUUID();
        const responseStatus = { statusCode: null as number | null };
        const startedAt = Date.now();
        const persistUsage = (outcome: string, usage?: ManagedModelMetering, modelForUsage: string = servedModel) => {
          const latencyMs = Date.now() - startedAt;
          trackUsageWrite(recordUsage({
            tenantId: tenant.tenantId,
            model: modelForUsage,
            inputTokens: usage?.inputTokens,
            outputTokens: usage?.outputTokens,
            outcome,
            latencyMs,
            startedAt: new Date(startedAt)
          }));
        };

        let finalized = false;
        let finalBilling: Promise<unknown> | undefined;
        let activeFinished = false;
        let inferenceBegan = false;
        let decision: BillingPolicyDecision | undefined;
        let stallTimer: ReturnType<typeof setTimeout> | undefined;
        let streamServedModel = servedModel;
        let consumerCancelled = false;
        const finalizeUsage = (outcome: string, usage?: ManagedModelMetering, settle = true) => {
          if (finalized) return finalBilling;
          finalized = true;
          persistUsage(outcome, usage, streamServedModel);
          if (settle) {
            if (usage?.inputTokens === undefined || usage.outputTokens === undefined) {
              finalBilling = trackSettlement(
                billing.markUnpriced({ orgId: tenant.tenantId, actionId, requestedModel, ...budget, reason: "provider omitted required streaming usage", decision: decision!, consoleUsage: consoleUsageForBilling({ actionId, model: streamServedModel, metering: usage, outcome, startedAt: new Date(startedAt) }) }),
                { actionId, model: streamServedModel, metering: usage, outcome, startedAt: new Date(startedAt) }
              );
            } else {
              finalBilling = trackSettlement(
                billing.settle({
                  orgId: tenant.tenantId,
                  actionId,
                  requestedModel,
                  ...budget,
                  servedModel: streamServedModel,
                  metering: usage,
                  outcome,
                  decision: decision!,
                  consoleUsage: consoleUsageForBilling({ actionId, model: streamServedModel, metering: usage, outcome, startedAt: new Date(startedAt) })
                }),
                { actionId, model: streamServedModel, metering: usage, outcome, startedAt: new Date(startedAt) }
              );
            }
          }
          if (!activeFinished) {
            activeFinished = true;
            if (inferenceBegan) inferenceFinished();
          }
          return finalBilling;
        };

        try {
          const authorization = await billing.authorize({ orgId: tenant.tenantId, actionId, requestedModel, ...budget });
          if (!authorization.authorized) throw new ModelRouterError("billing_paused", "the organization balance cannot fund more model work");
          decision = authorization.decision;
          inferenceStarted();
          inferenceBegan = true;
          const { stream } = await linkedResponseStatus.run(responseStatus, doStream);
          const reader = stream.getReader();

          const wrapped = new ReadableStream({
            async start(controller) {
              // A v4 stream always ends with a finish or error part. Ending
              // without one means the upstream answer was cut, and an error
              // part carrying a dropped connection reads the same way.
              let sawTerminal = false;
              // A stream can also stall: the socket stays open (or keep-alive
              // bytes keep flowing) but no next part ever arrives. Without a
              // bound on each read the step waits forever and the turn looks
              // alive while producing nothing.
              const readNext = (): Promise<ReadableStreamReadResult<unknown>> => {
                if (responseTimeoutMs === 0) return reader.read();
                return new Promise((resolve, reject) => {
                  stallTimer = setTimeout(() => {
                    const callerAborted = params.abortSignal?.aborted === true;
                    const reason = callerAborted && params.abortSignal !== undefined && params.abortSignal.reason !== undefined
                      ? params.abortSignal.reason
                      : new ModelRouterError("timeout", `${providerLabel()} stream stalled mid-answer and was cut off.`, { isRetryable: true });
                    void reader.cancel(reason).catch(() => undefined);
                    reject(reason);
                  }, responseTimeoutMs);
                  reader.read().then(resolve, reject);
                });
              };
              try {
                for (;;) {
                  let readResult: ReadableStreamReadResult<unknown>;
                  try {
                    readResult = await readNext();
                  } finally {
                    if (stallTimer !== undefined) {
                      clearTimeout(stallTimer);
                      stallTimer = undefined;
                    }
                  }
                  const { done, value } = readResult;
                  if (done) {
                    if (!sawTerminal) {
                      throw new ModelRouterError("inference", `${providerLabel()} stream ended before it finished.`, { isRetryable: true });
                    }
                    await finalizeUsage("unknown");
                    controller.close();
                    break;
                  }
                  const partType = (value as { type?: string } | undefined)?.type;
                  if (partType === "response-metadata") streamServedModel = actualServedModel((value as { modelId?: string }).modelId);
                  if (partType === "finish" || partType === "error") sawTerminal = true;
                  if (partType === "error" && isDroppedStreamError((value as { error?: unknown }).error)) {
                    throw (value as { error: unknown }).error;
                  }
                  if (partType === "finish") {
                    const finish = value as unknown as {
                      type: "finish";
                      usage: { inputTokens?: { total?: number }; outputTokens?: { total?: number } } | undefined;
                      finishReason: unknown;
                    };
                    if (managedServe === "openai" && (finish.finishReason as { unified?: string }).unified === "other"
                      && (finish.finishReason as { raw?: string }).raw === undefined) {
                      throw new ModelRouterError("inference", "OpenAI stream ended before its terminal response.", { isRetryable: true });
                    }
                    await finalizeUsage(extractFinishReason(finish.finishReason), tokenCounts(finish.usage));
                  }
                  controller.enqueue(value);
                }
              } catch (err) {
                reportProviderFailure(err);
                const mapped = mapInferenceError(err, providerLabel(), params.abortSignal?.aborted === true);
                logLinkedInferenceFailure(err, mapped, actionId, "stream_read", params.abortSignal?.aborted === true, responseStatus.statusCode);
                await persistLinkedAuthFailure(mapped);
                await finalizeUsage(usageOutcomeOf(mapped));
                if (!consumerCancelled) controller.error(ownerAccountFailure(mapped));
              }
            },
            cancel(reason) {
              consumerCancelled = true;
              if (stallTimer !== undefined) {
                clearTimeout(stallTimer);
                stallTimer = undefined;
              }
              const cancelPromise = Promise.resolve(reader.cancel(reason)).catch(() => undefined);
              return Promise.all([cancelPromise, finalizeUsage("cancelled")]).then(() => undefined);
            }
          });

          return { stream: wrapped };
        } catch (err) {
          reportProviderFailure(err);
          const mapped = mapInferenceError(err, providerLabel(), params.abortSignal?.aborted === true);
          logLinkedInferenceFailure(err, mapped, actionId, "stream_start", params.abortSignal?.aborted === true, responseStatus.statusCode);
          await persistLinkedAuthFailure(mapped);
          const outcome = usageOutcomeOf(mapped);
          const refundable = inferenceBegan && providerFailureIsRefundable(outcome);
          await finalizeUsage(outcome, undefined, !refundable && inferenceBegan);
          if (refundable) {
            await trackBillingWrite(billing.refund({ orgId: tenant.tenantId, actionId, outcome, decision: decision! }));
          }
          throw ownerAccountFailure(mapped);
        }
      }
    }
  });
}

export function noTenantFallbackModel(): LanguageModel {
  return {
    specificationVersion: "v4" as const,
    provider: "puffle",
    modelId: "no-tenant",
    supportedUrls: {},
    doGenerate() {
      throw new ModelRouterError("router", "no tenant resolved for model call");
    },
    doStream() {
      throw new ModelRouterError("router", "no tenant resolved for model call");
    }
  };
}

/**
 * A model for background work on one org's behalf, outside a turn. Such work
 * runs after the reply is already sent, so it has no resolver context to
 * route through, but it is still that tenant's inference:
 * same route, same usage accounting, same tenant header.
 *
 * It runs on the managed route like customer turns, on the managed default
 * model unless the caller names another approved one.
 */
export async function modelForOrg(orgId: string, options: { model?: ApprovedPuffleModel } = {}): Promise<LanguageModel> {
  const model = options.model ?? MANAGED_MODEL;
  if (process.env.PUFFLE_MOCK_MODEL === "1") return harnessMockModel();
  // Background work has no member behind it, so a staff-only model is never
  // served here; only turns and Goal evaluations carry a member's choice.
  if (puffleModelCatalogEntry(model)?.internal === true) {
    throw new ModelRouterError("model_unavailable", "the selected model is not available", { statusCode: 403 });
  }
  const billing = requireManagedModelBilling();
  const managedOpenAI = resolveManagedOpenAIEnv();
  const tenant = await getTenant(orgId);
  if (tenant === null) {
    throw new ModelRouterError("tenant_suspended", `no active tenant named ${orgId}`);
  }
  return buildInferenceModel({
    tenant,
    // No person is on this call, so usage is attributed to the runtime itself
    // rather than to whoever happened to send the session's last message.
    credentialPrincipalId: BACKGROUND_PRINCIPAL_ID,
    // These calls consume source text, not a live chat's attachments. Preserve
    // quoted markers without granting background work a member's file access.
    hydrateChatReferences: false,
    providerModel: model,
    requestedModel: model,
    billing,
    managedOpenAI
  });
}

/**
 * Completion checks use the Goal owner's current model and its existing
 * credential and billing path. Local Codex and mock inference are not fallbacks.
 */
export function goalEvaluatorModel(input: {
  orgId: string;
  ownerClerkUserId: string;
  ownerClerkOrganizationId?: string;
}, dependencies: { authorizeMember?: typeof authorizeAutomationMemberOrganization } = {}): Promise<LanguageModel> {
  return ownerSelectedModel(input, "Goal", error => logGoalOperationalFailure({
    phase: "evaluator.provider_request.failed",
    orgId: input.orgId,
    outcome: "stream"
  }, error), undefined, dependencies.authorizeMember);
}

/**
 * Agent readiness runs on the agent owner's current model, the one their chat
 * turns use, through that model's own credential and billing path. It sorts a
 * task into Plugins and tools, so it runs at low effort whatever the owner's
 * chat effort is.
 */
export async function agentReadinessModel(input: {
  orgId: string;
  ownerClerkUserId: string;
  ownerClerkOrganizationId?: string;
}): Promise<LanguageModel> {
  // Automated runs answer readiness from the mock model's fixtures. Goal
  // evaluation never does, so the shortcut lives here and not in the helper.
  if (process.env.PUFFLE_MOCK_MODEL === "1") return harnessMockModel();
  return ownerSelectedModel(input, "agent", undefined, "low");
}

/** One owner's saved model choice, served on its own route. */

/** The picked account was disconnected: its owner removed it, so agents stop rather than spend another account. */
function accountRemoved(connection: { status: string } | null): boolean {
  return connection?.status === "disconnected" || connection?.status === "revoking";
}

async function ownerSelectedModel(
  input: { orgId: string; ownerClerkUserId: string; ownerClerkOrganizationId?: string },
  subject: "Goal" | "agent",
  onProviderFailure?: (error: unknown) => void,
  reasoningEffort?: ReasoningEffort,
  authorizeMember: typeof authorizeAutomationMemberOrganization = authorizeAutomationMemberOrganization
): Promise<LanguageModel> {
  if (input.orgId.length === 0 || input.orgId.length > 256) throw new Error(`${subject} model orgId is invalid`);
  if (input.ownerClerkUserId.length === 0 || input.ownerClerkUserId.length > 256) throw new Error(`${subject} model owner is invalid`);
  const tenant = await getTenant(input.orgId);
  if (tenant === null) {
    throw new ModelRouterError("tenant_suspended", `no active tenant named ${input.orgId}`);
  }
  let selection: Awaited<ReturnType<typeof memberModelSelection>>;
  try {
    selection = await withTenantDatabase(
      tenant.postgresUrl,
      () => memberModelSelection(input.orgId, input.ownerClerkUserId)
    );
  } catch (cause) {
    if (cause instanceof SavedModelChoiceUnavailableError) {
      throw new ModelRouterError("model_changed", `the ${subject} owner's selected model is no longer available`);
    }
    throw new ModelRouterError("model_choice_unavailable", `Puffle could not read the ${subject} owner's saved model choice`, {
      isRetryable: true,
      statusCode: 503
    });
  }
  const credentialPrincipalId = isPersonalCodexModelChoice(selection.model) || selection.model === null
    ? selection.connectionPrincipalId ?? input.ownerClerkUserId
    : input.ownerClerkUserId;
  // A teammate's shared Codex serves only while they still belong to the
  // organization, as it does for the owner's own turns.
  if (credentialPrincipalId !== input.ownerClerkUserId) {
    if (input.ownerClerkOrganizationId === undefined) {
      throw new ModelRouterError("codex_unavailable", `the ${subject} owner's selected Codex connection cannot be verified`);
    }
    try {
      await authorizeMember(input.orgId, {
        clerkUserId: credentialPrincipalId,
        clerkOrganizationId: input.ownerClerkOrganizationId
      });
    } catch (cause) {
      if (cause instanceof AutomationEmailAuthorizationUnavailableError) throw cause;
      throw new ModelRouterError("codex_unavailable", `the ${subject} owner's selected Codex connection is unavailable`);
    }
  }
  if (isPersonalClaudeModelChoice(selection.model)) {
    const connection = await resolveUserModelAccount(input.ownerClerkUserId, "claude", selection.claudeAccount ?? null);
    if (connection?.status !== "active" || !connection.secretLocator) {
      throw new ModelRouterError("claude_unavailable", accountRemoved(connection)
        ? `the ${subject} owner's selected Claude account was disconnected. Reconnect it or pick another Claude account in Models`
        : `the ${subject} owner's Claude subscription is unavailable`);
    }
    return buildInferenceModel({ tenant, credentialPrincipalId: input.ownerClerkUserId, route: CLAUDE_ROUTE,
      providerModel: personalClaudeModelEntry(selection.model).modelId, requestedModel: DEFAULT_MANAGED_MODEL,
      attachmentModel: selection.model, billing: noopManagedModelBilling,
      personalCredentialGeneration: connection.generation, personalCredentialLocator: connection.secretLocator,
      personalCredentialProvider: connection.provider,
      reasoningEffort: personalClaudeModelReasons(selection.model) ? reasoningEffort ?? selection.reasoningEffort : null,
      onProviderFailure });
  }
  const byok = isByokModelChoice(selection.model) ? selection.model : null;
  let connection = byok !== null
    ? await getUserModelConnection(input.ownerClerkUserId, byokModelProvider(byok))
    : await resolveUserModelAccount(credentialPrincipalId, "codex", selection.codexAccount ?? null);
  // A pending link is a Connect click still in flight: the account has never
  // served this member, so it reads as absent rather than as a broken one.
  if (connection?.status === "pending") connection = null;
  const personal = isPersonalCodexModelChoice(selection.model)
    ? selection.model
    : selection.model === null && codexConnectionIsActive(connection) ? CODEX_MODEL_CHOICE : null;
  if (byok !== null && (connection === null || connection.status !== "active" || connection.secretLocator === null)) {
    throw new ModelRouterError("byok_unavailable", `the ${subject} owner's provider API key is unavailable`);
  }
  if ((personal !== null || selection.model === null && connection !== null)
    && (connection === null || !codexConnectionIsActive(connection) || connection.secretLocator === null)) {
    throw new ModelRouterError("codex_unavailable", accountRemoved(connection)
      ? `the ${subject} owner's selected Codex account was disconnected. Reconnect it or pick another Codex account in Models`
      : `the ${subject} owner's Personal Codex connection is unavailable`);
  }
  const route = byok !== null ? BYOK_ROUTE : personal !== null ? LINKED_ROUTE : MANAGED_ROUTE;
  const managedModel = normalizePuffleModel(selection.model) ?? MANAGED_MODEL;
  if (route === MANAGED_ROUTE && puffleModelCatalogEntry(managedModel)?.internal === true && !await verifiedEmailInternalAccess(input.ownerClerkUserId)) {
    throw new ModelRouterError("model_unavailable", `the ${subject} owner's selected model is not available`, { statusCode: 403 });
  }
  return buildInferenceModel({
    tenant,
    credentialPrincipalId: byok !== null ? input.ownerClerkUserId : credentialPrincipalId,
    route,
    providerModel: byok !== null ? byokModelId(byok) : personal !== null ? personalCodexModelId(personal) : managedModel,
    requestedModel: route === MANAGED_ROUTE ? managedModel : DEFAULT_MANAGED_MODEL,
    billing: route === MANAGED_ROUTE ? requireManagedModelBilling() : noopManagedModelBilling,
    personalCredentialGeneration: route === MANAGED_ROUTE ? undefined : connection!.generation,
    personalCredentialLocator: route === MANAGED_ROUTE ? undefined : connection!.secretLocator!,
    personalCredentialProvider: route === MANAGED_ROUTE ? undefined : connection!.provider,
    byokProvider: byok !== null ? byokModelProvider(byok) : undefined,
    reasoningEffort: route === MANAGED_ROUTE ? null : reasoningEffort ?? selection.reasoningEffort ?? DEFAULT_CODEX_REASONING_EFFORT,
    managedOpenAI: route === MANAGED_ROUTE ? resolveManagedOpenAIEnv() : undefined,
    managedVenice: route === MANAGED_ROUTE ? resolveManagedVeniceEnv() : undefined,
    onProviderFailure
  });
}

export async function managedGatewayModelResolver(
  _event: unknown,
  ctx: { abortSignal?: AbortSignal; session: { id?: string; auth: { current: { attributes?: Record<string, unknown>; authenticator?: string; principalId?: string } | null; initiator?: { attributes?: Record<string, unknown> } | null } } },
  dependencies: {
    authorizeAutomationCreator?: typeof authorizeAutomationMemberOrganization;
    goalExecutionIsCurrent?: typeof goalModelExecutionIsCurrent;
  } = {}
): Promise<LanguageModel | { model: LanguageModel; modelOptions?: AgentModelOptionsDefinition; modelContextWindowTokens: number; selection: TurnModelSelection }> {
  const read = async <T>(phase: string, operation: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      ctx.abortSignal?.throwIfAborted();
      try {
        const result = await operation();
        ctx.abortSignal?.throwIfAborted();
        return result;
      } catch (cause) {
        ctx.abortSignal?.throwIfAborted();
        const causeCode = transientReadFailureCode(cause);
        if (causeCode === undefined) throw cause;
        if (attempt === 1) throw new ModelRouterError("model_selection_unavailable", "Puffle could not read model access. Try again shortly.", {
          isRetryable: true, statusCode: 503, readPhase: phase, causeCode
        });
        await wait(250, undefined, { signal: ctx.abortSignal });
      }
    }
  };
  const caller = requireOrgCaller(ctx as unknown as OrgScopedContext);
  const useMockModel = process.env.PUFFLE_MOCK_MODEL === "1";
  // Every model step resolves the route again. The member's saved choice is
  // the same for the whole turn, so that read shares the turn's read scope:
  // one read per turn, renewed after a write to its table or once a minute
  // old. Model connections share it too: a disconnect in this process drops
  // the read at once, and one in another process applies from the next turn.
  const resolutionTurnId = typeof _event === "object" && _event !== null && "data" in _event
    ? (_event as { data?: { turnId?: unknown } }).data?.turnId : undefined;
  const turnScope = typeof ctx.session.id === "string" && ctx.session.id.length > 0
    && typeof resolutionTurnId === "string" && resolutionTurnId.length > 0
    ? turnReadScope(`${ctx.session.id}:${resolutionTurnId}`) : undefined;
  const inTurn = <T>(read: () => Promise<T>): Promise<T> => turnScope === undefined ? read() : withReadScope(read, turnScope);

  const isService = caller.principalType === "service";
  const isAutomation = isService && ctx.session.auth.current?.authenticator === "automation";
  const inferencePrincipal = ctx.session.auth.current?.attributes?.automationInferencePrincipalId;
  const inferenceClerkOrganizationId = ctx.session.auth.current?.attributes?.automationInferenceClerkOrganizationId;
  const isGoal = ctx.session.auth.current?.authenticator === "goal";
  const isGoalStart = ctx.session.auth.current?.authenticator === "clerk"
    && ctx.session.auth.current?.attributes?.goalStartVerified === "1";
  const goalOwner = ctx.session.auth.current?.attributes?.clerkUserId;
  const usesMemberInference = !isService || isAutomation || isGoal;
  if (isAutomation && (typeof inferencePrincipal !== "string" || inferencePrincipal.length === 0 || inferencePrincipal.length > 256)) {
    throw new ModelRouterError("router", "agent creator is unavailable");
  }
  if (isAutomation && (typeof inferenceClerkOrganizationId !== "string" || inferenceClerkOrganizationId.length === 0 || inferenceClerkOrganizationId.length > 256)) {
    throw new ModelRouterError("router", "agent creator organization is unavailable");
  }
  if (isGoal && (typeof goalOwner !== "string" || goalOwner.length === 0 || goalOwner.length > 256)) {
    throw new ModelRouterError("router", "goal inference owner is unavailable");
  }
  if (isGoal && !await (dependencies.goalExecutionIsCurrent ?? goalModelExecutionIsCurrent)(
    ctx.session.auth.current as unknown as Parameters<typeof goalModelExecutionIsCurrent>[0],
    ctx.session.id
  )) {
    throw new ModelRouterError("codex_unavailable", "the Goal dispatch is no longer authorized to run the selected model", { isRetryable: true });
  }
  if (isGoalStart && !await goalStartModelExecutionIsCurrent(
    ctx.session.auth.current as unknown as Parameters<typeof goalStartModelExecutionIsCurrent>[0]
  )) {
    throw new ModelRouterError("codex_unavailable", "the Goal start is no longer authorized to run the selected model", { isRetryable: true });
  }
  const principalId = isAutomation ? inferencePrincipal as string : isGoal ? goalOwner as string : isService ? "service" : memberId(caller);
  if (isAutomation) {
    await (dependencies.authorizeAutomationCreator ?? authorizeAutomationMemberOrganization)(caller.orgId, {
      clerkUserId: principalId,
      clerkOrganizationId: inferenceClerkOrganizationId as string
    });
  }
  // Only Eve's Clerk-protected Console channel carries a Clerk principal. This
  // intentionally leaves Slack, email, schedules, and other channels out of
  // member reporting until they have their own verified identity design.
  const consoleUsageAttribution =
    !isService &&
    caller.principalId.startsWith("clerk:") &&
    typeof ctx.session.id === "string" &&
    ctx.session.id.length > 0
      ? { clerkUserId: principalId, sessionId: ctx.session.id }
      : undefined;
  const rawDraftKey = ctx.session.auth.initiator?.attributes?.consoleDraftKey
    ?? ctx.session.auth.current?.attributes?.consoleDraftKey;
  const consoleAttachmentContext = consoleUsageAttribution === undefined ? undefined : {
    orgId: caller.orgId,
    sessionId: consoleUsageAttribution.sessionId,
    principalId,
    ...(typeof rawDraftKey === "string" && /^draft-[0-9a-f-]{36}$/i.test(rawDraftKey) ? { draftKey: rawDraftKey } : {})
  };
  const fileAttachmentContext = typeof ctx.session.id === "string" && ctx.session.id.length > 0
    ? {
      sessionId: ctx.session.id,
      scope: {
        orgId: caller.orgId,
        environment: consoleEnvironment(),
        owner: { kind: caller.principalType === "service" ? "service" as const : "member" as const, principalId: caller.principalId }
      }
    }
    : undefined;

  const tenant = await read("tenant", () => getTenant(caller.orgId));
  if (tenant === null) {
    if (!managedModelBilling) {
      throw new ModelRouterError("billing_unavailable", "managed model billing is not configured", { statusCode: 503 });
    }
    throw new ModelRouterError("tenant_suspended", `no active tenant named ${caller.orgId}`);
  }

  const requestedModelInput =
    typeof _event === "object" && _event !== null && "requestedModel" in _event
      ? (_event as { requestedModel?: unknown }).requestedModel
      : undefined;
  const directAutomationModel = isAutomation ? ctx.session.auth.current?.attributes?.automationDefinitionModel : undefined;
  if (directAutomationModel !== undefined && (typeof directAutomationModel !== "string" || directAutomationModel.length === 0 || directAutomationModel.length > 256)) {
    throw new ModelRouterError("unsupported_model", "the saved agent model is not available");
  }
  const directUsesOrganizationDefault = directAutomationModel === "organization-default";
  const directHasExplicitModel = isAutomation && typeof directAutomationModel === "string" && !directUsesOrganizationDefault;
  const directAutomationChoice = directHasExplicitModel ? normalizeAutomationModelChoice(directAutomationModel) : undefined;
  if (directHasExplicitModel && directAutomationChoice === undefined) {
    throw new ModelRouterError("unsupported_model", "the saved agent model is not available");
  }
  const directPersonalModel = isPersonalCodexModelChoice(directAutomationChoice) ? directAutomationChoice : undefined;
  const directByokModel = isByokModelChoice(directAutomationChoice) ? directAutomationChoice : undefined;
  const directClaudeModel = isPersonalClaudeModelChoice(directAutomationChoice) ? directAutomationChoice : undefined;
  const directManagedModel = directAutomationChoice !== undefined
    ? normalizePuffleModel(directAutomationChoice)
    : undefined;
  const explicitRequestedModel = (!isAutomation && requestedModelInput !== undefined && requestedModelInput !== null && requestedModelInput !== "") ||
    directHasExplicitModel;
  const requestedManagedModel = isAutomation
    ? directManagedModel
    : explicitRequestedModel
      ? selectManagedModel(requestedModelInput)
      : undefined;

  // An automation with no saved model of its own runs on its owner's member
  // choice, so that choice is read here as the member's own turns read it. An
  // organization-default automation never uses the owner's chat choice, so a
  // stale or Codex choice there must not decide its route.
  const automationUsesMemberChoice = isAutomation && !directUsesOrganizationDefault;
  let humanSelection: Awaited<ReturnType<typeof memberModelSelection>> | null = null;
  if (((!isService || isGoal || automationUsesMemberChoice) && !explicitRequestedModel) || directPersonalModel !== undefined || directByokModel !== undefined || directClaudeModel !== undefined) {
    try {
      humanSelection = await withTenantDatabase(
        tenant.postgresUrl,
        () => inTurn(() => memberModelSelection(caller.orgId, principalId))
      );
    } catch (cause) {
      // An agent that saved its own personal model reads the owner's choice
      // only for the Codex account and effort they selected, so a retired chat
      // model must not stop it.
      const directPersonalChoice = directPersonalModel !== undefined || directByokModel !== undefined || directClaudeModel !== undefined;
      if (cause instanceof SavedModelChoiceUnavailableError && directPersonalChoice) {
        humanSelection = { model: null, connectionPrincipalId: cause.connectionPrincipalId, codexAccount: cause.codexAccount, claudeAccount: cause.claudeAccount, reasoningEffort: null };
      } else if (cause instanceof SavedModelChoiceUnavailableError) {
        throw new ModelRouterError(
          "selected_model_unavailable",
          "Your saved model is no longer available. Choose another model.",
          { statusCode: 409 }
        );
      } else {
        throw new ModelRouterError(
          "model_choice_unavailable",
          "Puffle could not read your saved model choice. Try again shortly.",
          { isRetryable: true, statusCode: 503 }
        );
      }
    }
  }
  // An agent on Codex spends the Codex account its owner selected in Models,
  // the same one their chat turns use, which may be a teammate's connection.
  const automationRunsOnCodex = isAutomation && humanSelection !== null && (directPersonalModel !== undefined ||
    (!explicitRequestedModel && isPersonalCodexModelChoice(humanSelection.model)));
  // An explicit managed-model request never needs the saved Codex credential.
  // Resolve it against the caller directly so a departed connection owner
  // cannot prevent the member from switching away from that stale selection.
  const memberRunsOnCodex = !isAutomation && humanSelection !== null && isPersonalCodexModelChoice(humanSelection.model) &&
    !explicitRequestedModel;
  const credentialPrincipalId = automationRunsOnCodex || memberRunsOnCodex
    ? humanSelection!.connectionPrincipalId ?? principalId
    : principalId;
  let selectedConnectionUsable = true;
  if (credentialPrincipalId !== principalId) {
    const credentialClerkOrganizationId = isAutomation ? inferenceClerkOrganizationId as string : caller.clerkOrganizationId;
    if (credentialClerkOrganizationId === undefined) {
      throw new ModelRouterError("router", "selected Codex connection membership is unavailable");
    }
    try {
      await (dependencies.authorizeAutomationCreator ?? authorizeAutomationMemberOrganization)(caller.orgId, {
        clerkUserId: credentialPrincipalId,
        clerkOrganizationId: credentialClerkOrganizationId
      });
    } catch (cause) {
      // A departed teammate's credential must never serve another step.
      if (!isAutomation || cause instanceof AutomationEmailAuthorizationUnavailableError) throw cause;
      selectedConnectionUsable = false;
    }
  }

  // An explicit managed choice cannot use Codex, including the local login.
  // An agent saved on Codex needs it whatever its owner's own chat uses.
  const needsCodexConnection = usesMemberInference && requestedManagedModel === undefined && (directPersonalModel !== undefined || (
    !isPersonalClaudeModelChoice(humanSelection?.model) && directClaudeModel === undefined
    && normalizePuffleModel(humanSelection?.model) === undefined));
  let connection: Awaited<ReturnType<typeof getUserModelConnection>> = null;
  if (needsCodexConnection && selectedConnectionUsable) {
    connection = await read("codex_connection", () => inTurn(() => resolveUserModelAccount(credentialPrincipalId, "codex", humanSelection?.codexAccount ?? null)));
  }

  // A pending link is a Connect click still in flight: the account has never
  // served this member, so routing treats the row as absent and the turn keeps
  // its managed route. Every other inactive state means a link that worked
  // stopped working, which must stay loud until the member acts.
  if (connection?.status === "pending") connection = null;

  let localCodexAvailable = false;
  const localCodexDev = !isAutomation && localCodexDevEnabled();
  // Goal turns use the owner's saved model and durable credentials. Local
  // machine-login convenience is for interactive development only and must
  // never become an autonomous continuation fallback.
  if (needsCodexConnection && !isGoal && !isGoalStart && localCodexDev && credentialPrincipalId === principalId) {
    const localConnection = await read("local_codex_connection", () => inTurn(() => getModelConnection(caller.orgId, principalId, "codex")));
    const globalLinkAllowsLocalLogin =
      connection !== null &&
      connection.secretLocator !== null &&
      (connection.status === "active" || connection.status === "reauthentication_required");
    localCodexAvailable = Boolean(
      (codexConnectionIsActive(localConnection) && localConnection?.externalConnectionId) ||
      globalLinkAllowsLocalLogin
    );
  }

  // Local console testing can use the machine login without a stored
  // connection. It still reads the verified member's saved model choice.
  const localMachineCodexAvailable = !isService && !isGoal && !isGoalStart
    && connection === null && localCodexDev && credentialPrincipalId === principalId;

  // A member's Codex account is used only while it is active. If it is
  // interrupted or disconnected, the member must explicitly choose paid usage
  // before Puffle resumes on their behalf.
  const activeLinked = codexConnectionIsActive(connection) && (!isAutomation || Boolean(connection?.secretLocator));
  const linkedAvailable = activeLinked || localCodexAvailable || localMachineCodexAvailable;

  // A member's own provider key is independent of managed inference, the same
  // way a linked Codex account is: neither may be substituted by the mock or
  // stopped by a missing billing boundary.
  const memberChoseByok = isByokModelChoice(humanSelection?.model) || directByokModel !== undefined;
  const memberChoseClaude = isPersonalClaudeModelChoice(humanSelection?.model) || directClaudeModel !== undefined;
  if (connection === null && useMockModel && !localMachineCodexAvailable && !memberChoseByok && !memberChoseClaude && !isGoal && !isGoalStart) return harnessMockModel();

  // With no account of their own to serve the turn, this is paid inference
  // whatever they picked, so it fails closed before any state is read.
  if (connection === null && !localCodexAvailable && !localMachineCodexAvailable && !memberChoseByok && !memberChoseClaude && !managedModelBilling && !isGoal && !isGoalStart) {
    throw new ModelRouterError("billing_unavailable", "managed model billing is not configured", { statusCode: 503 });
  }

  /**
   * What the member picked in the console, which decides the turn when the
   * caller named no model itself. It is read from the org's own database rather
   * than taken from the request, so the only model name this trusts is one a
   * verified member already saved. A failed or retired preference must stop
   * the turn rather than silently substituting another model.
   */
  const readChoice = () => withTenantDatabase(tenant.postgresUrl, () => {
    if (isAutomation && directPersonalModel !== undefined) return Promise.resolve(directPersonalModel);
    if (isAutomation && directByokModel !== undefined) return Promise.resolve(directByokModel);
    if (isAutomation && directClaudeModel !== undefined) return Promise.resolve(directClaudeModel);
    if (isAutomation && directUsesOrganizationDefault) return automationModelChoice(caller.orgId);
    if (isAutomation) return memberModelChoice(caller.orgId, principalId);
    if (!isService || isGoal) return Promise.resolve(humanSelection?.model ?? null);
    return automationModelChoice(caller.orgId);
  });
  let choice: Awaited<ReturnType<typeof readChoice>> | null = null;
  if (!explicitRequestedModel || directPersonalModel !== undefined || directByokModel !== undefined || directClaudeModel !== undefined) {
    try {
      choice = await readChoice();
    } catch (cause) {
      if (cause instanceof SavedModelChoiceUnavailableError) {
        throw new ModelRouterError(
          "selected_model_unavailable",
          "Your saved model is no longer available. Choose another model.",
          { statusCode: 409 }
        );
      }
      throw new ModelRouterError(
        "model_choice_unavailable",
        "Puffle could not read your saved model choice. Try again shortly.",
        { isRetryable: true, statusCode: 503 }
      );
    }
  }

  /**
   * Picking a model Puffle serves is the member asking for paid inference on
   * this turn, so it takes the managed route even while their own Codex account
   * is linked. Their subscription stays connected, and picking `codex` again
   * goes straight back to it.
   */
  const chosenPersonalModel = isPersonalCodexModelChoice(choice) ? choice : null;
  const chosenByokModel = isByokModelChoice(choice) ? choice : null;
  const chosenClaudeModel = isPersonalClaudeModelChoice(choice) ? choice : null;
  const chosenModel = choice !== null && !isPersonalCodexModelChoice(choice) && !isByokModelChoice(choice) && !isPersonalClaudeModelChoice(choice) ? choice : null;
  const claudeConnection = chosenClaudeModel !== null && usesMemberInference ? await read("claude_connection", () => inTurn(() => resolveUserModelAccount(principalId, "claude", humanSelection?.claudeAccount ?? null))) : null;
  if (chosenClaudeModel !== null && (claudeConnection?.status !== "active" || !claudeConnection.secretLocator)) {
    throw new ModelRouterError("claude_unavailable", accountRemoved(claudeConnection)
      ? "The selected Claude account was disconnected. Reconnect it or pick another Claude account in Models."
      : "Your Claude subscription is unavailable. Reconnect it in Models or choose a Puffle model.");
  }

  // A stored API key serves only its owner: unlike a linked Codex account
  // there is no shared-owner selection, so the credential is always the
  // caller's own.
  const byokProvider = chosenByokModel !== null ? byokModelProvider(chosenByokModel) : null;
  const byokConnection = byokProvider !== null && usesMemberInference
    ? await read("byok_connection", () => inTurn(() => getUserModelConnection(principalId, byokProvider)))
    : null;
  const byokAvailable = byokConnection !== null
    && byokConnection.status === "active"
    && byokConnection.secretLocator !== null;
  if (chosenByokModel !== null && !byokAvailable) {
    throw new ModelRouterError(
      "byok_unavailable",
      "Your saved provider API key is unavailable. Update it in Models or explicitly choose a Puffle model."
    );
  }

  if (chosenPersonalModel !== null && !linkedAvailable) {
    const reason = !selectedConnectionUsable
      ? "The selected Codex account's owner is no longer a member of this organization."
      : connection?.status === "rate_limited"
        ? "The selected Codex account has reached its usage limit. Wait for the limit to reset or select another Codex account in Models."
        : accountRemoved(connection)
          ? "The selected Codex account was disconnected. Reconnect it or pick another Codex account in Models."
          : "The selected Codex account is unavailable. Reconnect it or select another Codex account in Models.";
    throw new ModelRouterError(
      "codex_unavailable",
      reason
    );
  }

  let route: typeof LINKED_ROUTE | typeof CLAUDE_ROUTE | typeof MANAGED_ROUTE | typeof BYOK_ROUTE;
  if (chosenClaudeModel !== null) {
    route = CLAUDE_ROUTE;
  } else if (chosenByokModel !== null) {
    route = BYOK_ROUTE;
  } else if (isAutomation) {
    route = requestedManagedModel === undefined && linkedAvailable && chosenModel === null
      ? LINKED_ROUTE
      : MANAGED_ROUTE;
  } else if (linkedAvailable && requestedManagedModel === undefined && chosenModel === null) {
    route = LINKED_ROUTE;
  } else if (connection !== null && !activeLinked) {
    throw new ModelRouterError(
      "codex_unavailable",
      `Codex connection for ${credentialPrincipalId} is ${connection.status}; reconnect Codex or pick a Puffle model in Settings -> Models`
    );
  } else {
    route = MANAGED_ROUTE;
  }

  // Local testing can reuse the already signed-in Codex account only when the
  // effective user choice takes the linked route. An explicit or saved managed
  // model choice must still use its configured managed provider.
  if (route === LINKED_ROUTE && (localCodexAvailable || localMachineCodexAvailable)) {
    const localModel = personalCodexModelId(chosenPersonalModel ?? CODEX_MODEL_CHOICE);
    return {
      model: withWebSearchRouting(withGenerationTelemetry(withModelFirstTextTiming(buildLocalCodexModel(localModel, {
        reasoningEffort: humanSelection?.reasoningEffort ?? DEFAULT_CODEX_REASONING_EFFORT,
        fastTier: true,
        promptCacheKey: `puffle-${credentialPrincipalId}`
      })), { webSearchBackend: "openai" }), {
        backend: "openai",
        modelLabel: `local-codex/${localModel}`
      }),
      modelContextWindowTokens: personalCodexContextWindow(chosenPersonalModel ?? CODEX_MODEL_CHOICE),
      selection: { route: "local_codex", model: localModel, reasoningEffort: humanSelection?.reasoningEffort ?? DEFAULT_CODEX_REASONING_EFFORT }
    };
  }

  if (route === MANAGED_ROUTE && useMockModel && !isGoal && !isGoalStart) return harnessMockModel();

  if (route === MANAGED_ROUTE && !managedModelBilling) {
    throw new ModelRouterError("billing_unavailable", "managed model billing is not configured", { statusCode: 503 });
  }

  const managedModel = isAutomation
    ? requestedManagedModel ?? chosenModel ?? AUTOMATION_MODEL
    : requestedManagedModel ?? chosenModel ?? MANAGED_MODEL;
  // A staff-only model resolves only for a member whose verified staff email
  // still carries the entitlement, wherever the choice came from: the picker,
  // an explicit request, or an automation that inherited their saved model.
  if (route === MANAGED_ROUTE && puffleModelCatalogEntry(managedModel)?.internal === true && !await verifiedEmailInternalAccess(principalId)) {
    throw new ModelRouterError("model_unavailable", "the selected model is not available", { statusCode: 403 });
  }
  const requestedModel = route === MANAGED_ROUTE ? managedModel : DEFAULT_MANAGED_MODEL;
  const providerModel = route === LINKED_ROUTE
    ? personalCodexModelId(chosenPersonalModel ?? CODEX_MODEL_CHOICE)
    : route === CLAUDE_ROUTE ? personalClaudeModelEntry(chosenClaudeModel!).modelId
    : route === BYOK_ROUTE
      ? byokModelId(chosenByokModel!)
      : managedModel;
  // Claude takes the saved effort where its model has one; unsaved keeps Claude's own default.
  const reasoningEffort = route === CLAUDE_ROUTE
    ? personalClaudeModelReasons(chosenClaudeModel!) ? humanSelection?.reasoningEffort ?? null : null
    : route !== MANAGED_ROUTE
      ? humanSelection?.reasoningEffort ?? DEFAULT_CODEX_REASONING_EFFORT
      : null;
  // Anthropic BYOK calls ignore the effort knob; OpenAI and OpenRouter take it.
  const selection: TurnModelSelection = { route, model: providerModel, reasoningEffort: route === BYOK_ROUTE && byokProvider === "anthropic" ? null : reasoningEffort };
  const model = buildInferenceModel({
    timingScope: ctx.session.id === undefined ? undefined : runtimeTimingScope({ session: { ...ctx.session, id: ctx.session.id } }, _event),
    tenant,
    credentialPrincipalId,
    route,
    providerModel,
    requestedModel,
    attachmentModel: attachmentModelForAdmission({ route, managedModel, personalModel: chosenClaudeModel ?? chosenPersonalModel ?? chosenByokModel }),
    billing: route === MANAGED_ROUTE ? managedModelBilling! : noopManagedModelBilling,
    personalCredentialGeneration: route === CLAUDE_ROUTE ? claudeConnection!.generation : route === LINKED_ROUTE ? connection!.generation : route === BYOK_ROUTE ? byokConnection!.generation : undefined,
    personalCredentialLocator: route === CLAUDE_ROUTE ? claudeConnection!.secretLocator! : route === LINKED_ROUTE ? connection!.secretLocator! : route === BYOK_ROUTE ? byokConnection!.secretLocator! : undefined,
    personalCredentialProvider: route === CLAUDE_ROUTE ? claudeConnection!.provider : route === LINKED_ROUTE ? connection!.provider : undefined,
    byokProvider: route === BYOK_ROUTE ? byokProvider ?? undefined : undefined,
    reasoningEffort,
    managedOpenAI: route === MANAGED_ROUTE ? resolveManagedOpenAIEnv() : undefined,
    managedVenice: route === MANAGED_ROUTE ? resolveManagedVeniceEnv() : undefined,
    consoleUsageAttribution,
    consoleAttachmentContext,
    fileAttachmentContext
  });
  // The catalog knows each model's own context window. Puffle never asks for more
  // than it did before the catalog grew, so authorization holds do not move. The
  // linked Codex route serves the window its chosen model declares instead,
  // which is smaller than the catalog's API figures for the same models.
  const catalogWindow = route === BYOK_ROUTE
    ? byokModelEntry(chosenByokModel!).contextWindow
    : route === CLAUDE_ROUTE ? personalClaudeModelEntry(chosenClaudeModel!).contextWindow
    : puffleModelCatalogEntry(requestedModel)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  return {
    model,
    modelOptions: { promptCache: modelPromptCache(model) },
    modelContextWindowTokens: route === LINKED_ROUTE
      ? personalCodexContextWindow(chosenPersonalModel ?? CODEX_MODEL_CHOICE)
      : Math.min(catalogWindow, DEFAULT_CONTEXT_WINDOW_TOKENS),
    // Anthropic BYOK calls ignore the effort knob, so the card reports what
    // was actually sent rather than what was saved.
    selection
  };
}
