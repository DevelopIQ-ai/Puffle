import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Content, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { Attributes, Span } from "@opentelemetry/api";
import { activeGenerationSpan } from "./model-first-text-timing.ts";

const MAX_CITATIONS = 50;
const MAX_CITATION_TITLE = 300;
const MAX_CITATION_URL = 2_048;
const MAX_WEB_SEARCHES = 12;
const MAX_WEB_SEARCH_QUERY = 1_000;
const MAX_WEB_SEARCH_RESULT = 20_000;

/** Span attributes the PostHog exporter turns into generation content. */
export const WEB_SEARCH_RESULTS_ATTRIBUTE = "puffle.web_search.results";
export const CITATIONS_ATTRIBUTE = "puffle.citations";

/** One provider-managed search that the model's own response omits. */
export interface WebSearchTelemetryRecord {
  id: string;
  query?: string;
  result?: string;
  isError?: boolean;
}

interface Citation { url: string; title?: string }

const bounded = (value: string, limit: number): string => value.length > limit ? `${value.slice(0, limit)}...` : value;

function setAttributes(span: Span | undefined, attributes: Attributes): void {
  if (span === undefined || Object.keys(attributes).length === 0) return;
  try { span.setAttributes(attributes); } catch {
    // Telemetry must never cost the model call it describes.
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** OpenRouter serves search as a request plugin, not a tool in the list. */
function openRouterSearch(call: LanguageModelV4CallOptions): boolean {
  const plugins = record(call.providerOptions?.openrouter)?.plugins;
  return Array.isArray(plugins) && plugins.some(plugin => record(plugin)?.id === "web");
}

/**
 * The reasoning effort the provider received. Account adapters add a member's
 * saved effort inside the model, after this wrapper sees the call, so the sent
 * request body is the authoritative copy: `reasoning.effort` for OpenAI
 * Responses and OpenRouter, `reasoning_effort` for chat-completions providers.
 */
export function requestReasoningEffort(body: unknown): string | undefined {
  const request = record(body);
  const effort = record(request?.reasoning)?.effort ?? request?.reasoning_effort;
  return typeof effort === "string" && effort.length > 0 && effort.length <= 32 ? effort : undefined;
}

/** What the model was offered and how it was asked to answer, without tool schemas. */
export function generationCallAttributes(call: LanguageModelV4CallOptions, webSearchBackend?: string): Attributes {
  const offered = [...new Set((call.tools ?? []).map(tool => tool.name).filter(name => typeof name === "string" && name.length > 0))].sort();
  const choice = call.toolChoice;
  const openai = record(call.providerOptions?.openai);
  const openrouter = record(record(call.providerOptions?.openrouter)?.reasoning);
  const effort = typeof openai?.reasoningEffort === "string" ? openai.reasoningEffort
    : typeof openrouter?.effort === "string" ? openrouter.effort : call.reasoning;
  const searchOffered = offered.includes("web_search") || openRouterSearch(call);
  return {
    "puffle.tools.count": offered.length,
    ...(offered.length === 0 ? {} : { "puffle.tools.offered": offered }),
    ...(choice === undefined ? {} : { "puffle.tool_choice": choice.type === "tool" ? `tool:${choice.toolName}` : choice.type }),
    ...(typeof call.maxOutputTokens === "number" ? { "gen_ai.request.max_tokens": call.maxOutputTokens } : {}),
    ...(typeof call.temperature === "number" ? { "gen_ai.request.temperature": call.temperature } : {}),
    ...(typeof call.topP === "number" ? { "gen_ai.request.top_p": call.topP } : {}),
    ...(typeof effort === "string" && effort.length <= 32 ? { "puffle.reasoning_effort": effort } : {}),
    ...(webSearchBackend === undefined || !searchOffered ? {} : { "puffle.web_search.backend": webSearchBackend })
  };
}

/** Collects the response parts Eve's lifecycle content does not keep. */
class ResponseEvidence {
  private readonly citations = new Map<string, Citation>();
  private searches = 0;

  observe(part: LanguageModelV4Content | LanguageModelV4StreamPart): void {
    if (part.type === "source" && part.sourceType === "url" && typeof part.url === "string" && part.url.length > 0) {
      if (this.citations.size >= MAX_CITATIONS || this.citations.has(part.url)) return;
      this.citations.set(part.url, {
        url: bounded(part.url, MAX_CITATION_URL),
        ...(typeof part.title === "string" && part.title.length > 0 ? { title: bounded(part.title, MAX_CITATION_TITLE) } : {})
      });
    } else if (part.type === "tool-call" && part.providerExecuted === true && part.toolName === "web_search") {
      this.searches += 1;
    }
  }

  attributes(): Attributes {
    return {
      ...(this.citations.size === 0 ? {} : {
        [CITATIONS_ATTRIBUTE]: JSON.stringify([...this.citations.values()]),
        "puffle.citations.count": this.citations.size
      }),
      ...(this.searches === 0 ? {} : { "puffle.web_search.calls": this.searches })
    };
  }
}

/**
 * Records, on Eve's generation span, the request facts and response evidence a
 * trace reviewer needs: offered tool names, sampling and reasoning settings,
 * the search backend, provider web searches and the model's URL citations.
 * Eve's lifecycle content drops `source` parts, so citations are kept here.
 */
export function withGenerationTelemetry(model: LanguageModelV4, input: { webSearchBackend?: string } = {}): LanguageModelV4 {
  const begin = (call: LanguageModelV4CallOptions): Span | undefined => {
    const span = activeGenerationSpan();
    if (span !== undefined) {
      try { setAttributes(span, generationCallAttributes(call, input.webSearchBackend)); } catch {
        // Unexpected call shapes are not worth a failed model call.
      }
    }
    return span;
  };
  return {
    specificationVersion: "v4",
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() { return model.supportedUrls; },
    async doGenerate(call) {
      const span = begin(call);
      const result = await model.doGenerate(call);
      if (span !== undefined) {
        recordSentEffort(span, result.request?.body);
        const evidence = new ResponseEvidence();
        for (const part of result.content) evidence.observe(part);
        setAttributes(span, evidence.attributes());
      }
      return result;
    },
    async doStream(call) {
      const span = begin(call);
      const result = await model.doStream(call);
      if (span === undefined) return result;
      recordSentEffort(span, result.request?.body);
      const evidence = new ResponseEvidence();
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          transform(chunk, controller) {
            try { evidence.observe(chunk); } catch {
              // Keep streaming whatever the evidence collector thinks of a chunk.
            }
            controller.enqueue(chunk);
          },
          flush() { setAttributes(span, evidence.attributes()); }
        }))
      };
    }
  };
}

function recordSentEffort(span: Span, body: unknown): void {
  try {
    const effort = requestReasoningEffort(body);
    if (effort !== undefined) setAttributes(span, { "puffle.reasoning_effort": effort });
  } catch {
    // An unreadable request body leaves the effort the call asked for.
  }
}

/** Bounded copy of provider-managed searches for the active generation span. */
export function webSearchTelemetryAttributes(records: readonly WebSearchTelemetryRecord[]): Attributes {
  const kept = records.slice(0, MAX_WEB_SEARCHES).map(record => ({
    id: record.id,
    ...(record.query === undefined ? {} : { query: bounded(record.query, MAX_WEB_SEARCH_QUERY) }),
    ...(record.result === undefined ? {} : { result: bounded(record.result, MAX_WEB_SEARCH_RESULT) }),
    ...(record.isError === true ? { isError: true } : {})
  }));
  return kept.length === 0 ? {} : {
    [WEB_SEARCH_RESULTS_ATTRIBUTE]: JSON.stringify(kept),
    "puffle.web_search.calls": records.length
  };
}

/** Attaches provider-managed searches to the generation running now. */
export function recordGenerationWebSearches(records: readonly WebSearchTelemetryRecord[]): void {
  setAttributes(activeGenerationSpan(), webSearchTelemetryAttributes(records));
}
