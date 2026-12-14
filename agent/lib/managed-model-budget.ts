import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { DEFAULT_PUFFLE_MODEL, puffleModelCatalogEntry } from "@puffle/memory";

export const MANAGED_MODEL_MAX_OUTPUT_TOKENS = 16_384;

export interface ManagedModelCallBudget {
  contextTokens: bigint;
  maxOutputTokens?: bigint;
}

/** Reserve nontext inputs too; Normal also enforces bounded output. */
export function managedModelCallBudget(model: string, params: LanguageModelV4CallOptions): ManagedModelCallBudget {
  const context = puffleModelCatalogEntry(model)?.contextWindow;
  if (context === undefined || !Number.isSafeInteger(context) || context <= 0) {
    throw new RangeError("managed model has no bounded catalog context window");
  }
  const contextTokens = BigInt(context);
  if (model !== DEFAULT_PUFFLE_MODEL && puffleModelCatalogEntry(model)?.serve !== undefined) return { contextTokens };
  const requestedLimits = [params.maxOutputTokens, params.providerOptions?.openai?.maxCompletionTokens];
  const limits: number[] = [];
  for (const limit of requestedLimits) {
    if (limit === undefined) continue;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError("managed model maximum output must be a positive safe integer");
    }
    limits.push(limit);
  }
  const requestedOutput = limits.length === 0 ? undefined : Math.min(...limits);
  return {
    contextTokens,
    maxOutputTokens: BigInt(Math.min(requestedOutput ?? MANAGED_MODEL_MAX_OUTPUT_TOKENS, MANAGED_MODEL_MAX_OUTPUT_TOKENS, context))
  };
}
