import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Usage, SharedV4ProviderMetadata } from "@ai-sdk/provider";
import type { OpenAICompatibleProviderSettings } from "@ai-sdk/openai-compatible";
import type { AgentModelOptionsDefinition } from "eve";

export function modelPromptCache(model: Pick<LanguageModelV4, "provider" | "modelId"> | string): AgentModelOptionsDefinition["promptCache"] {
  if (typeof model === "string") return undefined;
  const provider = model.provider.split(".")[0];
  return provider === "anthropic" || (provider === "openrouter" && model.modelId.startsWith("anthropic/"))
    ? { anthropic: { ttl: "5m" } }
    : undefined;
}

function cacheControl(options: SharedV4ProviderMetadata | undefined) {
  return options?.openrouter?.cacheControl ?? options?.openrouter?.cache_control
    ?? options?.anthropic?.cacheControl ?? options?.anthropic?.cache_control;
}

type RequestBody = Parameters<NonNullable<OpenAICompatibleProviderSettings["transformRequestBody"]>>[0];

/** Translates Eve's breakpoints; their placement stays owned by Eve. */
export function openRouterCacheRequest(body: RequestBody, call: LanguageModelV4CallOptions): RequestBody {
  const messages = body.messages.map((message: RequestBody) => ({ ...message }));
  const mark = (message: RequestBody, control: ReturnType<typeof cacheControl>) => {
    if (control == null) return;
    if (message.role === "assistant" || message.role === "tool") {
      message.cache_control = control;
    } else if (typeof message.content === "string") {
      message.content = [{ type: "text", text: message.content, cache_control: control }];
    } else if (Array.isArray(message.content) && message.content.length > 0) {
      message.content = message.content.map((part: RequestBody, index: number) => index === message.content.length - 1
        ? { ...part, cache_control: part.cache_control ?? control } : part);
    }
  };
  let index = 0;
  for (const source of call.prompt) {
    if (source.role === "tool") {
      const results = source.content.filter(part => part.type === "tool-result");
      for (const [position, result] of results.entries()) {
        mark(messages[index++], cacheControl(result.providerOptions)
          ?? (position === results.length - 1 ? cacheControl(source.providerOptions) : undefined));
      }
    } else {
      const target = messages[index++];
      if (source.role === "user") {
        for (const [position, part] of source.content.entries()) {
          const control = cacheControl(part.providerOptions);
          if (control == null) continue;
          if (Array.isArray(target.content)) {
            target.content = target.content.map((value: RequestBody, i: number) => i === position
              ? { ...value, cache_control: value.cache_control ?? control } : value);
          } else mark(target, control);
        }
      }
      mark(target, cacheControl(source.providerOptions));
    }
  }
  const tools = body.tools?.map((tool: RequestBody) => {
    const source = call.tools?.find(candidate => candidate.type === "function" && candidate.name === tool.function?.name);
    const control = cacheControl(source?.type === "function" ? source.providerOptions : undefined);
    return control == null ? tool : { ...tool, cache_control: tool.cache_control ?? control };
  });
  return { ...body, messages, ...(tools === undefined ? {} : { tools }) };
}

export const openRouterUsage: NonNullable<OpenAICompatibleProviderSettings["convertUsage"]> = usage => {
  if (usage == null) return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined }
  };
  const input = usage.prompt_tokens ?? 0;
  const output = usage.completion_tokens ?? 0;
  const read = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const writeValue = usage.prompt_tokens_details?.cache_write_tokens;
  const write = typeof writeValue === "number" ? writeValue : undefined;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    inputTokens: { total: input, noCache: input - read - (write ?? 0), cacheRead: read, cacheWrite: write },
    outputTokens: { total: output, text: Math.max(0, output - reasoning), reasoning },
    raw: usage as LanguageModelV4Usage["raw"]
  };
};
