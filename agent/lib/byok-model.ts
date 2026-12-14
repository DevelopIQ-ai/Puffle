import { APICallError, type LanguageModelV4, type LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ByokProvider, ReasoningEffort } from "@puffle/memory";
import { createControlPlaneModelSecretStore, type CodexSecretStore } from "./codex-secret-store.ts";
import { separateReasoningSummaries, stallBoundedResponseBody, withReasoningEffort } from "./codex-model.ts";
import { modelPromptCache, openRouterCacheRequest, openRouterUsage } from "./model-prompt-cache.ts";

/** Both providers accept remote image and PDF parts over plain https URLs. */
const BYOK_SUPPORTED_URLS = {
  "image/*": [/^https?:\/\/.*$/],
  "application/pdf": [/^https?:\/\/.*$/]
};

export class ByokAuthenticationError extends Error {
  constructor(readonly provider: ByokProvider) {
    super(`${provider} api key rejected`);
    this.name = "ByokAuthenticationError";
  }
}

export interface ByokCredentialRef {
  principalId: string;
  generation: number;
  locator: string;
}

const byokStores = new Map<ByokProvider, CodexSecretStore>();

function configuredByokStore(provider: ByokProvider): CodexSecretStore {
  let store = byokStores.get(provider);
  if (!store) {
    store = createControlPlaneModelSecretStore(provider);
    byokStores.set(provider, store);
  }
  return store;
}

export interface ByokModelOptions {
  store?: CodexSecretStore;
  /** How long the response head may take. Zero leaves the request unbounded. */
  responseTimeoutMs?: number;
  modelFetch?: typeof fetch;
  /** How hard the model thinks; the OpenAI and OpenRouter backends take it. */
  reasoningEffort?: ReasoningEffort;
}

const DEFAULT_RESPONSE_TIMEOUT_MS = 120_000;
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Serves a member's own OpenAI, Anthropic, or OpenRouter API key. The sealed
 * key is read at call time and attached to the outbound request in this
 * process; it never reaches the model, the sandbox, or a checkpoint.
 */
export function buildByokModel(
  ref: ByokCredentialRef,
  provider: ByokProvider,
  modelId: string,
  options: ByokModelOptions = {}
): LanguageModelV4 {
  const store = options.store ?? configuredByokStore(provider);
  const fetch = boundedFetch(options.modelFetch ?? globalThis.fetch, options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS);
  const reasoningEffort = provider === "openai" || provider === "openrouter" ? options.reasoningEffort : undefined;
  const key = async () => {
    const stored = await store.get(ref);
    try {
      return stored.credential.toString("utf8").trim();
    } finally {
      stored.credential.fill(0);
    }
  };
  const inner = async (call: LanguageModelV4CallOptions): Promise<LanguageModelV4> => {
    const apiKey = await key();
    if (provider === "openai") {
      return createOpenAI({ apiKey, fetch }).responses(modelId) as LanguageModelV4;
    }
    if (provider === "openrouter") {
      return createOpenAICompatible({
        name: "openrouter", apiKey, baseURL: OPENROUTER_BASE_URL, fetch,
        convertUsage: openRouterUsage,
        ...(modelPromptCache({ provider, modelId }) === undefined ? {} : {
          transformRequestBody: body => openRouterCacheRequest(body, call)
        })
      })(modelId) as LanguageModelV4;
    }
    return createAnthropic({ apiKey, fetch })(modelId) as LanguageModelV4;
  };
  return {
    specificationVersion: "v4",
    provider: `${provider}.byok${provider === "openrouter" ? ".chat" : ""}`,
    modelId,
    supportedUrls: BYOK_SUPPORTED_URLS,
    doGenerate: (call: LanguageModelV4CallOptions) =>
      withByokAuthenticationErrors(provider, async () =>
        (await inner(call)).doGenerate(withByokReasoningEffort(call, provider, reasoningEffort))),
    doStream: (call: LanguageModelV4CallOptions) =>
      withByokAuthenticationErrors(provider, async () => {
        const result = await (await inner(call)).doStream(withByokReasoningEffort(call, provider, reasoningEffort));
        return { ...result, stream: separateReasoningSummaries(result.stream) };
      })
  };
}

/**
 * The member's saved effort as each backend hears it: `reasoning.effort` on
 * the OpenAI Responses request, OpenRouter's unified `reasoning` object on
 * its chat request. Anthropic takes no effort knob.
 */
function withByokReasoningEffort(
  call: LanguageModelV4CallOptions,
  provider: ByokProvider,
  reasoningEffort: ReasoningEffort | undefined
): LanguageModelV4CallOptions {
  if (provider !== "openrouter") return withReasoningEffort(call, reasoningEffort);
  if (reasoningEffort === undefined) return call;
  const openrouter = { ...call.providerOptions?.openrouter };
  if (openrouter.reasoning !== undefined) return call;
  return { ...call, providerOptions: { ...call.providerOptions, openrouter: { ...openrouter, reasoning: { effort: reasoningEffort } } } };
}

/**
 * A stored key that has been revoked or deleted upstream answers with a 401
 * that no retry can fix, and the router turns that into the update-your-key
 * prompt the member sees.
 */
async function withByokAuthenticationErrors<T>(provider: ByokProvider, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof ByokAuthenticationError) throw cause;
    if (APICallError.isInstance(cause) && (cause.statusCode === 401 || cause.statusCode === 403)) {
      throw new ByokAuthenticationError(provider);
    }
    if (cause instanceof Error && cause.cause instanceof ByokAuthenticationError) throw cause.cause;
    throw cause;
  }
}

/** Bounds how long the response head and each body read may take. */
function boundedFetch(base: typeof fetch, responseTimeoutMs: number): typeof fetch {
  if (responseTimeoutMs === 0) return base;
  return async (input, init) => {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(init?.signal?.reason);
    if (init?.signal?.aborted) abortFromCaller();
    else init?.signal?.addEventListener("abort", abortFromCaller, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error("The member's provider response timed out")),
      responseTimeoutMs
    );
    try {
      const response = await base(input, { ...init, signal: controller.signal });
      return stallBoundedResponseBody(
        response,
        responseTimeoutMs,
        () => new Error("The member's provider response timed out"),
        (reason) => controller.abort(reason)
      );
    } finally {
      clearTimeout(timer);
      init?.signal?.removeEventListener("abort", abortFromCaller);
    }
  };
}
