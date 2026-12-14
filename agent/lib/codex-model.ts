import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4Content,
  type LanguageModelV4FinishReason,
  type LanguageModelV4GenerateResult,
  type LanguageModelV4Reasoning,
  type LanguageModelV4ResponseMetadata,
  type LanguageModelV4StreamPart,
  type LanguageModelV4StreamResult,
  type LanguageModelV4Text,
  type LanguageModelV4Usage,
  type SharedV4ProviderMetadata,
  type SharedV4Warning
} from "@ai-sdk/provider";
import { chatgpt } from "eve/models/openai";
import { CODEX_MODEL_CHOICE, personalCodexModelId, type ReasoningEffort } from "@puffle/memory";
import { createControlPlaneCodexSecretStore, type CodexSecretStore } from "./codex-secret-store.ts";
import {
  createPersonalCodexTokenBroker,
  LocalCodexAuthenticationError,
  type PersonalCodexBrokerOptions
} from "./codex-token-broker.ts";

export { LocalCodexAuthenticationError } from "./codex-token-broker.ts";

/** The ChatGPT subscription model Codex serves when the caller names none. */
export const DEFAULT_CODEX_MODEL_ID = personalCodexModelId(CODEX_MODEL_CHOICE);

export interface PersonalCodexCredentialRef {
  principalId: string;
  generation: number;
  locator: string;
}

let personalSecretStore: CodexSecretStore | undefined;

function configuredPersonalSecretStore(): CodexSecretStore {
  personalSecretStore ??= createControlPlaneCodexSecretStore();
  return personalSecretStore;
}

/** Serving options the Codex subscription backend honors beyond the model id. */
export interface CodexServingOptions {
  /**
   * Ask for the subscription's "Fast" tier (`service_tier: "priority"`,
   * advertised as ~1.5x speed at increased usage). Accounts or models without
   * the entitlement complete on the default tier.
   */
  fastTier?: boolean;
  /**
   * Prompt-cache affinity key. The backend groups cache lookups on it, so a
   * stable value per conversation keeps cache hits sticky across steps.
   */
  promptCacheKey?: string;
  /**
   * The conversation this request belongs to, sent as the `session_id` and
   * `conversation_id` headers the Codex CLI sends. The backend uses them for
   * request affinity, so steps of one chat land where its cache lives.
   */
  sessionId?: string;
}

/** Adds the Codex conversation headers to every model request of one session. */
export function withCodexSessionHeaders(base: typeof fetch, sessionId: string | undefined): typeof fetch {
  if (sessionId === undefined || sessionId.length === 0) return base;
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("session_id", sessionId);
    headers.set("conversation_id", sessionId);
    return base(input, { ...init, headers });
  };
}

export interface PersonalCodexModelOptions extends PersonalCodexBrokerOptions, CodexServingOptions {
  store?: CodexSecretStore;
  /** How long the response head may take. Zero leaves the request unbounded. */
  responseTimeoutMs?: number;
  /** Transport for the model calls themselves; the token broker keeps `fetch`. */
  modelFetch?: typeof fetch;
  /** Safe transport context for diagnosing failures before an HTTP response. */
  onTransportFailure?: (diagnostic: CodexTransportFailureDiagnostic) => void;
  /** Status for the current HTTP attempt; null while it awaits a response. */
  onResponseStatus?: (statusCode: number | null) => void;
  /** How hard the model thinks; unset leaves it to the model's own default. */
  reasoningEffort?: ReasoningEffort;
}

export interface CodexTransportFailureDiagnostic {
  errorName: "abort" | "timeout" | "type" | "error" | "other" | "none";
  causeName: "abort" | "timeout" | "type" | "error" | "other" | "none";
  callerAborted: boolean;
  transportAborted: boolean;
  abortReasonName: "abort" | "timeout" | "type" | "error" | "other" | "none";
}

const DEFAULT_RESPONSE_TIMEOUT_MS = 120_000;

/**
 * Serves a member's linked ChatGPT subscription. Eve owns the Codex protocol;
 * the member's own tokens reach it through a broker over our credential store,
 * because eve's own broker reads the one `codex login` on the machine.
 */
export function buildPersonalCodexModel(
  ref: PersonalCodexCredentialRef,
  modelId = DEFAULT_CODEX_MODEL_ID,
  options: PersonalCodexModelOptions = {}
): LanguageModelV4 {
  const { store, responseTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS, modelFetch, onTransportFailure, onResponseStatus, reasoningEffort, fastTier, promptCacheKey, sessionId, ...brokerOptions } = options;
  const broker = createPersonalCodexTokenBroker(ref, store ?? configuredPersonalSecretStore(), brokerOptions);
  return codexModel(modelId, {
    broker,
    fetch: withCodexSessionHeaders(boundedFetch(modelFetch ?? options.fetch ?? globalThis.fetch, responseTimeoutMs, onTransportFailure, onResponseStatus), sessionId)
  }, { reasoningEffort, fastTier, promptCacheKey });
}

/**
 * Serves the Codex account already signed in on this machine, for local runs.
 * Eve reads that login itself, so there is nothing for us to store or refresh.
 */
export function buildLocalCodexModel(modelId = DEFAULT_CODEX_MODEL_ID, options: CodexServingOptions & { reasoningEffort?: ReasoningEffort } = {}): LanguageModelV4 {
  return codexModel(modelId, {}, options);
}

function codexModel(
  modelId: string,
  options: Parameters<typeof chatgpt>[1],
  serving: CodexServingOptions & { reasoningEffort?: ReasoningEffort }
): LanguageModelV4 {
  const model = chatgpt(modelId, options) as LanguageModelV4;
  return {
    specificationVersion: "v4",
    provider: "openai.codex-account",
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls;
    },
    // The Codex backend only answers streamed Responses calls: a bare generate
    // POST is refused outright, so non-streaming calls (compaction, structured
    // output) are served by streaming and folding the parts into one result.
    doGenerate: (call: LanguageModelV4CallOptions) =>
      withAuthenticationErrors(async () => {
        const result = await model.doStream(withCodexCallOptions(call, serving));
        return await generateFromStream(result, separateReasoningSummaries(result.stream));
      }),
    doStream: (call: LanguageModelV4CallOptions) =>
      withAuthenticationErrors(async () => {
        const result = await model.doStream(withCodexCallOptions(call, serving));
        return { ...result, stream: separateReasoningSummaries(result.stream) };
      })
  };
}

/**
 * Folds a completed Codex stream into the generate result a non-streaming
 * caller expects. Text and reasoning blocks keep their arrival order, deltas
 * without a matching start still land, and a stream that ends without a
 * completed answer fails the call rather than returning a partial one.
 */
async function generateFromStream(
  result: LanguageModelV4StreamResult,
  stream: ReadableStream<LanguageModelV4StreamPart>
): Promise<LanguageModelV4GenerateResult> {
  const content: LanguageModelV4Content[] = [];
  const openBlocks = new Map<string, LanguageModelV4Text | LanguageModelV4Reasoning>();
  let warnings: SharedV4Warning[] = [];
  let responseMetadata: LanguageModelV4ResponseMetadata | undefined;
  let finish: { usage: LanguageModelV4Usage; finishReason: LanguageModelV4FinishReason; providerMetadata?: SharedV4ProviderMetadata } | undefined;
  const blockAt = (id: string, type: "text" | "reasoning", providerMetadata?: SharedV4ProviderMetadata) => {
    let block = openBlocks.get(id);
    if (block === undefined || block.type !== type) {
      block = { type, text: "", ...(providerMetadata !== undefined ? { providerMetadata } : {}) } as LanguageModelV4Text | LanguageModelV4Reasoning;
      openBlocks.set(id, block);
      content.push(block);
    } else if (providerMetadata !== undefined) {
      block.providerMetadata = providerMetadata;
    }
    return block;
  };
  const reader = stream.getReader();
  const onPart = (part: LanguageModelV4StreamPart) => {
    switch (part.type) {
      case "stream-start":
        warnings = part.warnings;
        break;
      case "response-metadata":
        responseMetadata = { id: part.id, timestamp: part.timestamp, modelId: part.modelId };
        break;
      case "text-start":
        blockAt(part.id, "text", part.providerMetadata);
        break;
      case "reasoning-start":
        blockAt(part.id, "reasoning", part.providerMetadata);
        break;
      case "text-delta":
        blockAt(part.id, "text").text += part.delta;
        break;
      case "reasoning-delta":
        blockAt(part.id, "reasoning").text += part.delta;
        break;
      case "text-end":
      case "reasoning-end": {
        const block = openBlocks.get(part.id);
        if (block !== undefined) {
          if (part.providerMetadata !== undefined) block.providerMetadata = part.providerMetadata;
          openBlocks.delete(part.id);
        }
        break;
      }
      case "finish":
        finish = part;
        break;
      case "error":
        throw part.error;
      case "raw":
      case "tool-input-start":
      case "tool-input-delta":
      case "tool-input-end":
        break;
      default:
        content.push(part);
    }
  };
  let done = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      onPart(next.value);
    }
  } finally {
    if (done) reader.releaseLock();
    else {
      try {
        await reader.cancel();
      } catch {
        // Dropping a failed stream must not mask the original failure.
      }
    }
  }
  if (finish === undefined) throw new Error("the member's Codex stream ended without a finish part");
  if (finish.finishReason.unified === "error" || finish.finishReason.unified === "other") {
    throw new Error("the member's Codex response did not complete");
  }
  return {
    content,
    finishReason: finish.finishReason,
    usage: finish.usage,
    ...(finish.providerMetadata !== undefined ? { providerMetadata: finish.providerMetadata } : {}),
    ...(result.request !== undefined ? { request: result.request } : {}),
    ...(responseMetadata !== undefined || result.response?.headers !== undefined
      ? { response: { ...responseMetadata, ...(result.response?.headers !== undefined ? { headers: result.response.headers } : {}) } }
      : {}),
    warnings
  };
}

/** Eve projects one reasoning summary per model step. Preserve paragraph
 * boundaries between the provider's distinct summary IDs when it joins them;
 * token fragments within a summary must remain byte-for-byte unchanged. */
export function separateReasoningSummaries(stream: ReadableStream<LanguageModelV4StreamPart>) {
  const summaries = new Set<string>();
  return stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
    transform(part, controller) {
      if (part.type === "reasoning-delta" && part.delta.length > 0 && !summaries.has(part.id)) {
        const separator = summaries.size > 0 ? "\n\n" : "";
        summaries.add(part.id);
        controller.enqueue({ ...part, delta: separator + part.delta });
      } else controller.enqueue(part);
    }
  }));
}

/**
 * The member's saved effort rides on the OpenAI Responses request as
 * `reasoning.effort`. A call that already names one keeps its own.
 */
export function withReasoningEffort(
  call: LanguageModelV4CallOptions,
  reasoningEffort: ReasoningEffort | undefined
): LanguageModelV4CallOptions {
  if (reasoningEffort === undefined) return call;
  const openai = call.providerOptions?.openai ?? {};
  if (openai.reasoningEffort !== undefined) return call;
  return { ...call, providerOptions: { ...call.providerOptions, openai: { ...openai, reasoningEffort } } };
}

/**
 * The linked-account serving options ride on the OpenAI Responses request as
 * `service_tier` and `prompt_cache_key` alongside `reasoning.effort`. A call
 * that already names any of them keeps its own.
 */
export function withCodexCallOptions(
  call: LanguageModelV4CallOptions,
  options: CodexServingOptions & { reasoningEffort?: ReasoningEffort }
): LanguageModelV4CallOptions {
  const openai = { ...call.providerOptions?.openai };
  // Eve injects this for OpenAI profiles, but the Codex backend rejects it.
  delete openai.safetyIdentifier;
  if (options.reasoningEffort !== undefined && openai.reasoningEffort === undefined) openai.reasoningEffort = options.reasoningEffort;
  if (options.fastTier === true && openai.serviceTier === undefined) openai.serviceTier = "priority";
  if (options.promptCacheKey !== undefined && openai.promptCacheKey === undefined) openai.promptCacheKey = options.promptCacheKey;
  return { ...call, providerOptions: { ...call.providerOptions, openai } };
}

export class PersonalCodexSubscriptionError extends Error {
  readonly code = "subscription_expired";

  constructor(readonly statusCode: number) {
    super("The member's Codex account subscription is no longer active.");
    this.name = "PersonalCodexSubscriptionError";
  }
}

export function isCodexSubscriptionExpired(status: number | undefined, ...details: unknown[]): boolean {
  if (status !== undefined && ![400, 401, 402, 403].includes(status)) return false;
  const detail = details.map(refusalText).join(" ");
  return /\bsubscription_(?:expired|inactive|ended)\b/.test(detail)
    || /\bsubscription\s+(?:(?:has|have)\s+|is\s+|was\s+)?(?:expired|ended|inactive|no longer active)\b/.test(detail)
    || /\b(?:expired|inactive)\s+(?:chatgpt\s+)?subscription\b/.test(detail);
}

export type CodexRefusalReason =
  | "unsupported_parameter" | "unsupported_reasoning" | "unsupported_service_tier"
  | "unsupported_account_model" | "model_access_denied" | "model_not_found"
  | "model_unavailable" | "unsupported_model";

/** Only fixed labels may leave a provider refusal, which can echo private input. */
export function codexRefusalReason(status: number | undefined, ...details: unknown[]): CodexRefusalReason | undefined {
  if (status !== 400 && status !== 403 && status !== 404) return undefined;
  const detail = details.map(refusalText).join(" ");
  const unsupported = /\b(?:unsupported|not supported|not available|invalid)\b/.test(detail);
  if (/\b(?:unsupported|unknown|unrecognized|unexpected)[ _]+parameter\b/.test(detail)) return "unsupported_parameter";
  if (unsupported && /\bservice[_ ]tier\b|\b(?:priority|fast)[ _]tier\b/.test(detail)) return "unsupported_service_tier";
  if (unsupported && /\breasoning[_ .](?:effort|summary)\b/.test(detail)) return "unsupported_reasoning";
  if (!detail.includes("model")) return undefined;
  if (/\bmodel_not_found\b|\bdoes not exist\b/.test(detail)) return "model_not_found";
  if (/\bhave access to\b|\baccess denied\b/.test(detail)) return "model_access_denied";
  if (detail.includes("not supported") && /\b(?:chatgpt|codex) account\b/.test(detail)) return "unsupported_account_model";
  if (detail.includes("not available")) return "model_unavailable";
  if (detail.includes("not supported")) return "unsupported_model";
  return undefined;
}

export function isCodexRequestRefusal(reason: CodexRefusalReason | undefined): boolean {
  return reason === "unsupported_parameter" || reason === "unsupported_reasoning" || reason === "unsupported_service_tier";
}

/** A plan's model exclusion is separate from unsupported request options and sign-in. */
export function isCodexModelRefusal(status: number | undefined, ...details: unknown[]): boolean {
  if (status !== 400 && status !== 403 && status !== 404) return false;
  if (isCodexRequestRefusal(codexRefusalReason(status, ...details))) return false;
  const detail = details.map(refusalText).join(" ");
  return detail.includes("model") && (
    detail.includes("not supported")
    || detail.includes("not available")
    || detail.includes("have access to")
    || detail.includes("model_not_found")
    || detail.includes("does not exist")
  );
}

function refusalText(value: unknown): string {
  if (typeof value === "string") return value.toLowerCase();
  if (typeof value !== "object" || value === null) return "";
  try {
    return JSON.stringify(value).toLowerCase();
  } catch {
    return "";
  }
}

/**
 * A Codex account that has been signed out or revoked answers with a 401 that
 * survives eve's own refresh, and the router turns that into the reconnect
 * prompt the member sees. A refusal of the model itself is left for the router
 * to report as a model outside the plan, so it never asks for a reconnect.
 */
async function withAuthenticationErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof LocalCodexAuthenticationError) throw cause;
    if (
      APICallError.isInstance(cause)
      && (cause.statusCode === 401 || cause.statusCode === 403)
      && !isCodexSubscriptionExpired(cause.statusCode, cause.responseBody, cause.message, cause.data)
      && !isCodexRequestRefusal(codexRefusalReason(cause.statusCode, cause.responseBody, cause.message, cause.data))
      && !isCodexModelRefusal(cause.statusCode, cause.responseBody, cause.message)
    ) {
      throw new LocalCodexAuthenticationError();
    }
    if (cause instanceof Error && cause.cause instanceof LocalCodexAuthenticationError) throw cause.cause;
    throw cause;
  }
}

/**
 * Bounds each read of a response body. A provider connection can stall
 * mid-stream without closing the socket, and an unbounded reader then waits
 * on the next chunk forever. The bound covers the silence between chunks,
 * not the body's total runtime.
 */
export function stallBoundedResponseBody(
  response: Response,
  timeoutMs: number,
  timeoutError: () => Error,
  abort?: (reason: unknown) => void
): Response {
  if (timeoutMs === 0 || response.body === null) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const error = timeoutError();
              try {
                abort?.(error);
              } catch {
                // Tearing the socket down must not mask the stall itself.
              }
              void reader.cancel(error).catch(() => undefined);
              reject(error);
            }, timeoutMs);
          })
        ]);
        if (result.done) {
          streamController.close();
        } else {
          streamController.enqueue(result.value);
        }
      } catch (error) {
        streamController.error(error);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
  return new Response(body, response);
}

function safeErrorName(value: unknown): CodexTransportFailureDiagnostic["errorName"] {
  if (typeof value !== "object" || value === null || !("name" in value)) return "none";
  const name = value.name;
  return name === "AbortError" ? "abort"
    : name === "TimeoutError" ? "timeout"
      : name === "TypeError" ? "type"
        : name === "Error" ? "error" : "other";
}

async function hasCodexSubscriptionFailure(response: Response): Promise<boolean> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    reader = response.clone().body?.getReader();
    if (reader === undefined) return false;
    const bodyReader = reader;
    return await Promise.race([
      (async () => {
        const decoder = new TextDecoder();
        let detail = "";
        let bytes = 0;
        while (true) {
          const { done, value } = await bodyReader.read();
          if (done) return isCodexSubscriptionExpired(response.status, detail + decoder.decode());
          bytes += value.byteLength;
          if (bytes > 64 * 1024) return false;
          detail += decoder.decode(value, { stream: true });
        }
      })(),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1_000); })
    ]);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    void reader?.cancel().catch(() => undefined);
  }
}

function boundedFetch(
  base: typeof fetch,
  responseTimeoutMs: number,
  onTransportFailure?: (diagnostic: CodexTransportFailureDiagnostic) => void,
  onResponseStatus?: (statusCode: number | null) => void
): typeof fetch {
  return async (input, init) => {
    try {
      onResponseStatus?.(null);
    } catch {
      // Diagnostics must not change the model call's result.
    }
    const controller = responseTimeoutMs === 0 ? undefined : new AbortController();
    const abortFromCaller = () => controller?.abort(init?.signal?.reason);
    if (controller !== undefined) {
      if (init?.signal?.aborted) abortFromCaller();
      else init?.signal?.addEventListener("abort", abortFromCaller, { once: true });
    }
    const timer = controller === undefined ? undefined : setTimeout(
      () => controller.abort(new Error("The member's Codex response timed out")),
      responseTimeoutMs
    );
    try {
      const response = await base(input, controller === undefined ? init : { ...init, signal: controller.signal });
      try {
        onResponseStatus?.(response.status);
      } catch {
        // Diagnostics must not change the model call's result.
      }
      // The head bound alone leaves a stalled body free to hang a step
      // forever, so each read gets the same budget.
      const boundedResponse = stallBoundedResponseBody(
        response,
        responseTimeoutMs,
        () => new Error("The member's Codex response timed out"),
        controller === undefined ? undefined : (reason) => controller.abort(reason)
      );
      // Inspection must not block token refresh on an unreadable or stalled refusal.
      if ([400, 401, 402, 403].includes(response.status) && await hasCodexSubscriptionFailure(boundedResponse)) {
        void boundedResponse.body?.cancel().catch(() => undefined);
        throw new PersonalCodexSubscriptionError(response.status);
      }
      return boundedResponse;
    } catch (error) {
      if (error instanceof PersonalCodexSubscriptionError) throw error;
      try {
        onTransportFailure?.({
          errorName: safeErrorName(error),
          causeName: safeErrorName(typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined),
          callerAborted: init?.signal?.aborted === true,
          transportAborted: controller?.signal.aborted === true,
          abortReasonName: safeErrorName(controller?.signal.aborted ? controller.signal.reason : undefined)
        });
      } catch {
        // Diagnostics must not change the model call's failure.
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (controller !== undefined) init?.signal?.removeEventListener("abort", abortFromCaller);
    }
  };
}
