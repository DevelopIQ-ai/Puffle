import type { LanguageModel } from "ai";
import type { AgentModelDefinition, DynamicSentinel } from "eve";
import { PERSONAL_CLAUDE_MODELS } from "@puffle/memory";
import { buildClaudeSubscriptionModel, validateClaudeSubscriptionToken } from "./claude-subscription-model.ts";
import { harnessMockModel } from "./mock-model.ts";
import { managedGatewayModelResolver, ModelRouterError } from "./model-routing.ts";
import type { TurnModelSelection } from "./turn-model-selection.ts";
import { runtimeTimingScope, timeRuntimeStage } from "./chat-runtime-timing.ts";
import { codingBenchProfile } from "./coding-bench.ts";

type DynamicModelResult = Extract<AgentModelDefinition, DynamicSentinel> extends DynamicSentinel<infer Result> ? Result : never;

export interface ResolvedStepModel extends Omit<Extract<DynamicModelResult, { model: unknown }>, "model"> {
  model: LanguageModel;
  modelContextWindowTokens: number;
  /** What the resolver picked, for turn telemetry; absent on mock/denied paths. */
  selection?: TurnModelSelection;
}

export function codingBenchClaudeModel(authenticator: string | undefined,
  env: NodeJS.ProcessEnv = process.env, profile = codingBenchProfile) {
  const credential = env.PUFFLE_BENCH_CLAUDE_OAUTH_TOKEN;
  if (profile === undefined || credential === undefined) return undefined;
  if (authenticator !== "puffle-gateway") throw new Error("Coding benchmark credentials require verified gateway authentication");
  const entry = PERSONAL_CLAUDE_MODELS.find(model =>
    `anthropic/${model.modelId.replace(/^(claude-[a-z]+-\d+)-(\d+)$/u, "$1.$2")}` === profile.model);
  if (!entry) throw new Error("Coding benchmark Claude token requires an exact supported Claude model; no fallback is allowed");
  const token = validateClaudeSubscriptionToken(credential);
  return {
    model: buildClaudeSubscriptionModel({ principalId: "coding-bench-operator", generation: 1, locator: "runtime-only" }, entry.modelId, {
      store: { async get() { return { credential: Buffer.from(token), revision: 1 }; } }
    }),
    modelContextWindowTokens: entry.contextWindow
  };
}

function deniedModel(error: ModelRouterError): ResolvedStepModel {
  return {
    model: {
      specificationVersion: "v4",
      provider: "puffle",
      modelId: "denied",
      supportedUrls: {},
      doGenerate: async (): Promise<never> => {
        throw error;
      },
      doStream: async (): Promise<never> => {
        throw error;
      }
    } as unknown as LanguageModel,
    modelContextWindowTokens: 128_000
  };
}

export async function resolveStepModel(
  event: unknown,
  ctx: Parameters<typeof managedGatewayModelResolver>[1],
  dependencies: { resolve?: typeof managedGatewayModelResolver } = {}
): Promise<ResolvedStepModel> {
  const benchmark = codingBenchClaudeModel(ctx.session.auth.current?.authenticator);
  if (benchmark !== undefined) return benchmark;
  // The harness has no provider and no funded balance, so every route below it
  // would be resolving a credential that does not exist. eve requires a concrete
  // selection from this resolver, so the scripted model is named here rather
  // than left to a fallback selection eve no longer takes.
  if (process.env.PUFFLE_MOCK_MODEL === "1" && ctx.session.auth.current?.authenticator !== "goal") {
    return { model: harnessMockModel(), modelContextWindowTokens: 272_000 };
  }
  try {
    const scope = typeof ctx.session.id === "string"
      ? runtimeTimingScope({ session: { ...ctx.session, id: ctx.session.id } }, event)
      : undefined;
    const resolve = dependencies.resolve ?? managedGatewayModelResolver;
    const result = await timeRuntimeStage(scope, "model_resolution", async () => {
      ctx.abortSignal?.throwIfAborted();
      try {
        return await resolve(event, ctx);
      } catch (cause) {
        if (!(cause instanceof ModelRouterError) || cause.code !== "model_choice_unavailable" || !cause.isRetryable) throw cause;
        ctx.abortSignal?.throwIfAborted();
        // Eve makes selector errors terminal before its model-call retries.
        return resolve(event, ctx);
      }
    });
    if (result && typeof result === "object" && "model" in result) {
      return result as ResolvedStepModel;
    }
    return { model: result as LanguageModel, modelContextWindowTokens: 272_000 };
  } catch (cause) {
    if (cause instanceof ModelRouterError && (cause.code === "tenant_suspended" || cause.code === "codex_unavailable" || cause.code === "claude_unavailable" || cause.code === "byok_unavailable")) {
      return deniedModel(cause);
    }
    throw cause;
  }
}
