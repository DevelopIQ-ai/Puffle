import type {
  JSONSchema7,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Message,
  LanguageModelV4ProviderTool,
  LanguageModelV4ToolCallPart,
  LanguageModelV4ToolResultPart
} from "@ai-sdk/provider";
import { jsonSchema } from "ai";

export type WebSearchBackend = "exa" | "openai" | "anthropic" | "openrouter";

const EXA_SEARCH_TOOL_ID = "gateway.exa_search";
const OPENAI_SEARCH_TOOL_ID = "openai.web_search";
const ANTHROPIC_SEARCH_TOOL_ID = "anthropic.web_search_20250305";
const WEB_SEARCH_TOOL_NAME = "web_search";
const STATELESS_WEB_SEARCH_HISTORY_TOOL_NAME = "puffle_openai_web_search_history";
const PUFFLE_TURN_TOOL_NAMES = new Set(["run", "web_fetch", "workspace"]);
const EMPTY_OBJECT_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false
} as const;
const ANTHROPIC_WEB_SEARCH_OUTPUT_SCHEMA: JSONSchema7 = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: true,
    properties: {
      type: { const: "web_search_result", type: "string" },
      url: { type: "string" },
      title: { anyOf: [{ type: "string" }, { type: "null" }] },
      pageAge: { anyOf: [{ type: "string" }, { type: "null" }] },
      encryptedContent: { type: "string" }
    },
    required: ["type", "url", "encryptedContent"]
  }
};

const OPENAI_WEB_SEARCH_OUTPUT_SCHEMA: JSONSchema7 = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          properties: {
            type: { const: "search", type: "string" },
            query: { type: "string" },
            queries: { type: "array", items: { type: "string" } }
          },
          required: ["type"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: {
            type: { const: "openPage", type: "string" },
            url: { anyOf: [{ type: "string" }, { type: "null" }] }
          },
          required: ["type"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: {
            type: { const: "findInPage", type: "string" },
            url: { anyOf: [{ type: "string" }, { type: "null" }] },
            pattern: { anyOf: [{ type: "string" }, { type: "null" }] }
          },
          required: ["type"]
        }
      ]
    },
    sources: {
      type: "array",
      items: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { const: "url", type: "string" },
              url: { type: "string" }
            },
            required: ["type", "url"]
          },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { const: "api", type: "string" },
              name: { type: "string" }
            },
            required: ["type", "name"]
          }
        ]
      }
    }
  }
};

export class WebSearchRoutingError extends Error {
  readonly code = "web_search_routing_failed";

  constructor(message: string) {
    super(message);
    this.name = "WebSearchRoutingError";
  }
}

function providerTool(
  tool: NonNullable<LanguageModelV4CallOptions["tools"]>[number]
): tool is LanguageModelV4ProviderTool {
  return tool.type === "provider";
}

function isPuffleTurn(tools: NonNullable<LanguageModelV4CallOptions["tools"]>): boolean {
  return tools.some((tool) => PUFFLE_TURN_TOOL_NAMES.has(tool.name));
}

function expectedToolId(backend: WebSearchBackend): string {
  if (backend === "openai") return OPENAI_SEARCH_TOOL_ID;
  if (backend === "anthropic") return ANTHROPIC_SEARCH_TOOL_ID;
  return EXA_SEARCH_TOOL_ID;
}

/** Native browsing cannot stand in for the exact sources a person supplied. */
function preferSuppliedSourceReads(call: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  if (!call.tools?.some(tool => tool.type === "function" && tool.name === "web_fetch")
    || (call.toolChoice?.type === "tool" && call.toolChoice.toolName === WEB_SEARCH_TOOL_NAME)) return call;
  let userIndex = call.prompt.length - 1;
  while (userIndex >= 0 && call.prompt[userIndex]?.role !== "user") userIndex--;
  const user = call.prompt[userIndex];
  if (user?.role !== "user") return call;
  const normalized = (value: string): string | undefined => {
    try { return new URL(value.replace(/[\]),.;!?]+$/u, "")).href; } catch { return undefined; }
  };
  const pending = new Set<string>();
  for (const part of user.content) {
    if (part.type !== "text") continue;
    // Link labels can themselves be URLs. Read destinations, not the labels.
    const text = part.text.replace(/\[[^\]\n]*\](?=\(\s*<?https?:\/\/|\s*\[[^\]\n]*\])/gu, " ");
    for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gu)) {
      const url = normalized(match[0]);
      if (url !== undefined) pending.add(url);
    }
  }
  if (pending.size === 0) return call;
  const reads = new Map<string, string>();
  for (const message of call.prompt.slice(userIndex + 1)) {
    if (message.role !== "assistant" && message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-call" && part.toolName === "web_fetch"
        && typeof part.input === "object" && part.input !== null && "url" in part.input
        && typeof part.input.url === "string") {
        const url = normalized(part.input.url);
        if (url !== undefined) reads.set(part.toolCallId, url);
      }
      if (part.type === "tool-result" && part.toolName === "web_fetch") {
        const url = reads.get(part.toolCallId);
        if (url !== undefined) pending.delete(url);
      }
    }
  }
  return pending.size === 0 ? call : {
    ...call,
    tools: call.tools.filter(tool => tool.name !== WEB_SEARCH_TOOL_NAME)
  };
}

/**
 * OpenRouter serves web search as a request plugin rather than a
 * provider-executed tool, so the logical tool leaves the model's tool list
 * and rides on the request as `plugins` (passed through verbatim by the
 * openai-compatible adapter).
 */
function openrouterWebSearch(call: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  const tools = call.tools ?? [];
  const openrouter = { ...call.providerOptions?.openrouter };
  const plugins = Array.isArray(openrouter.plugins) ? openrouter.plugins : [];
  if (plugins.some((plugin) => typeof plugin === "object" && plugin !== null && (plugin as { id?: unknown }).id === "web")) {
    return { ...call, tools: tools.filter((tool) => tool.name !== WEB_SEARCH_TOOL_NAME) };
  }
  return {
    ...call,
    tools: tools.filter((tool) => tool.name !== WEB_SEARCH_TOOL_NAME),
    providerOptions: {
      ...call.providerOptions,
      openrouter: { ...openrouter, plugins: [...plugins, { id: "web" }] }
    }
  };
}

function isWebSearchCall(part: unknown): part is LanguageModelV4ToolCallPart {
  return typeof part === "object" && part !== null
    && "type" in part && part.type === "tool-call"
    && "toolName" in part && part.toolName === WEB_SEARCH_TOOL_NAME
    && "providerExecuted" in part && part.providerExecuted === true;
}

function isWebSearchResult(part: unknown): part is LanguageModelV4ToolResultPart {
  return typeof part === "object" && part !== null
    && "type" in part && part.type === "tool-result"
    && "toolName" in part && part.toolName === WEB_SEARCH_TOOL_NAME;
}

function statelessHistoryCall(
  toolCallId: string,
  input: unknown = {}
): LanguageModelV4ToolCallPart {
  return {
    type: "tool-call",
    toolCallId,
    toolName: STATELESS_WEB_SEARCH_HISTORY_TOOL_NAME,
    input
  };
}

function statelessHistoryResult(
  result: LanguageModelV4ToolResultPart
): LanguageModelV4ToolResultPart {
  return {
    type: "tool-result",
    toolCallId: result.toolCallId,
    toolName: STATELESS_WEB_SEARCH_HISTORY_TOOL_NAME,
    output: result.output
  };
}

/**
 * The OpenAI adapter cannot replay provider-executed web search results when
 * store is false. Re-express completed searches as ordinary historical
 * function calls, which the Responses API accepts as stateless input items.
 * This keeps the structured result in the next model step without enabling
 * provider-side response storage.
 */
export function replayOpenAIWebSearchHistory(
  call: LanguageModelV4CallOptions
): LanguageModelV4CallOptions {
  if (call.tools?.some((tool) => tool.name === STATELESS_WEB_SEARCH_HISTORY_TOOL_NAME)) {
    throw new WebSearchRoutingError(
      `${STATELESS_WEB_SEARCH_HISTORY_TOOL_NAME} is reserved for stateless search history`
    );
  }

  let changed = false;
  const seenSearchCalls = new Set<string>();
  const prompt: LanguageModelV4Message[] = [];

  for (const message of call.prompt) {
    if (message.role === "assistant") {
      let assistantContent: typeof message.content = [];
      const flushAssistant = () => {
        if (assistantContent.length === 0) return;
        prompt.push({ ...message, content: assistantContent });
        assistantContent = [];
      };

      for (const part of message.content) {
        if (isWebSearchCall(part)) {
          seenSearchCalls.add(part.toolCallId);
          assistantContent.push(statelessHistoryCall(part.toolCallId, part.input));
          changed = true;
          continue;
        }
        if (isWebSearchResult(part)) {
          if (!seenSearchCalls.has(part.toolCallId)) {
            assistantContent.push(statelessHistoryCall(part.toolCallId));
            seenSearchCalls.add(part.toolCallId);
          }
          flushAssistant();
          prompt.push({
            role: "tool",
            content: [statelessHistoryResult(part)]
          });
          changed = true;
          continue;
        }
        assistantContent.push(part);
      }
      flushAssistant();
      if (message.content.length === 0) prompt.push(message);
      continue;
    }

    if (message.role === "tool" && message.content.some(isWebSearchResult)) {
      for (const part of message.content) {
        if (!isWebSearchResult(part)) {
          prompt.push({ ...message, content: [part] });
          continue;
        }
        if (!seenSearchCalls.has(part.toolCallId)) {
          prompt.push({
            role: "assistant",
            content: [statelessHistoryCall(part.toolCallId)]
          });
          seenSearchCalls.add(part.toolCallId);
        }
        prompt.push({ ...message, content: [statelessHistoryResult(part)] });
        changed = true;
      }
      continue;
    }

    prompt.push(message);
  }

  return changed ? { ...call, prompt } : call;
}

/**
 * Eve exposes one logical web_search tool, but a dynamically selected direct
 * Codex model is currently handed the AI Gateway's Exa provider tool. OpenAI's
 * adapter drops that incompatible provider tool. Normalize it at Puffle's model
 * boundary, and fail closed when a normal Puffle turn has no usable search tool.
 */
export function routeWebSearch(
  call: LanguageModelV4CallOptions,
  backend: WebSearchBackend
): LanguageModelV4CallOptions {
  const tools = call.tools;
  if (tools === undefined || tools.length === 0) return call;

  const searches = tools.filter((tool) => tool.name === WEB_SEARCH_TOOL_NAME);
  if (searches.length === 0) {
    if (isPuffleTurn(tools)) {
      // OpenRouter has no provider tool for Eve to inject. Search is a request plugin.
      if (backend === "openrouter") return openrouterWebSearch(call);
      throw new WebSearchRoutingError(
        `web_search is missing from a Puffle turn for the ${backend} backend`
      );
    }
    return call;
  }
  if (searches.length !== 1 || !providerTool(searches[0])) {
    throw new WebSearchRoutingError("web_search must be one provider-managed tool");
  }

  const search = searches[0];
  if (backend === "openrouter") return openrouterWebSearch(call);
  const wanted = expectedToolId(backend);
  if (search.id === wanted) return backend === "openai" ? preferSuppliedSourceReads(call) : call;

  if (backend === "exa" || search.id !== EXA_SEARCH_TOOL_ID) {
    throw new WebSearchRoutingError(
      `web_search received ${search.id}, but the ${backend} backend requires ${wanted}`
    );
  }

  const routed = {
    ...search,
    id: wanted,
    args: {},
    inputSchema: jsonSchema(EMPTY_OBJECT_SCHEMA),
    outputSchema: jsonSchema(
      backend === "openai" ? OPENAI_WEB_SEARCH_OUTPUT_SCHEMA : ANTHROPIC_WEB_SEARCH_OUTPUT_SCHEMA
    )
  } as LanguageModelV4ProviderTool;
  const result = {
    ...call,
    tools: tools.map((tool) => tool === search ? routed : tool)
  };
  return backend === "openai" ? preferSuppliedSourceReads(result) : result;
}

export function withWebSearchRouting(
  model: LanguageModelV4,
  input: {
    backend: WebSearchBackend;
    modelLabel: string;
    report?: (event: { backend: WebSearchBackend; model: string }) => void;
  }
): LanguageModelV4 {
  let reported = false;
  const prepare = (call: LanguageModelV4CallOptions): LanguageModelV4CallOptions => {
    const routed = routeWebSearch(call, input.backend);
    const prepared = input.backend === "openai"
      ? replayOpenAIWebSearchHistory(routed)
      : routed;
    if (!reported && routed.tools?.some((tool) => tool.name === WEB_SEARCH_TOOL_NAME)) {
      reported = true;
      (input.report ?? ((event) => console.info(JSON.stringify({
        event: "web_search_backend_selected",
        ...event
      }))))({
        backend: input.backend,
        model: input.modelLabel
      });
    }
    return prepared;
  };

  return {
    specificationVersion: "v4",
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls;
    },
    doGenerate: (call) => model.doGenerate(prepare(call)),
    doStream: (call) => model.doStream(prepare(call))
  };
}
