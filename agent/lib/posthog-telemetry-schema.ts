import { SpanKind, type Attributes, type HrTime, type Link, type SpanContext } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { redactPrompt, redactPromptPreservingImages } from "./posthog-prompt-redaction.ts";
import { enrichPostHogSpanContent } from "./posthog-telemetry-content.ts";
import { postHogActorId } from "./posthog-telemetry-identity.ts";
import { replaySessionId } from "./posthog-replay.ts";
import { WEB_SEARCH_RESULTS_ATTRIBUTE } from "./generation-telemetry.ts";

type AttributeValue = Attributes[string];
const runtime = (attributes: Readonly<Record<string, unknown>>, name: string): string | number | boolean | undefined => {
  const value = attributes[`ai.settings.context.puffle.${name}`];
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : undefined;
};
const text = (value: unknown) => typeof value === "string" ? value : undefined;
const imageContentAttributes = new Set([
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result"
]);
const structuredContentAttributes = new Set([
  ...imageContentAttributes,
  "gen_ai.system_instructions",
  "gen_ai.tool.definitions"
]);
const cleanPlainText = (value: string, name?: string): string => (
  name !== undefined && imageContentAttributes.has(name) ? redactPromptPreservingImages(value) : redactPrompt(value)
)?.text ?? "";

function cleanJson(value: unknown, name: string, schema = false): unknown {
  if (typeof value === "string") return cleanPlainText(value, name);
  if (Array.isArray(value)) return value.map(item => cleanJson(item, name, schema));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const category = redactPrompt(`${key}=redaction-probe`)?.categories.find(value => value === "assignment" || value === "cookie");
    const sensitive = category !== undefined && item !== null && !schema;
    const childSchema = schema || name === "gen_ai.tool.definitions" && (key === "parameters" || key === "inputSchema");
    return [cleanPlainText(key), sensitive ? `[REDACTED_${category.toUpperCase()}]` : cleanJson(item, name, childSchema)];
  }));
}

function cleanText(value: string, name?: string): string {
  if (name !== undefined && structuredContentAttributes.has(name)) {
    try { return JSON.stringify(cleanJson(JSON.parse(value), name)); } catch { /* Plain text uses the same credential redaction. */ }
  }
  return cleanPlainText(value, name);
}
const primitive = (value: unknown, name?: string): AttributeValue => typeof value === "string" ? cleanText(value, name)
  : typeof value === "number" || typeof value === "boolean" ? value
    : Array.isArray(value) && value.every((item) => typeof item === "string") ? value.map((item) => cleanText(item, name))
      : Array.isArray(value) && (value.every((item) => typeof item === "number") || value.every((item) => typeof item === "boolean")) ? value : undefined;
const attributes = (source: Readonly<Record<string, unknown>> | undefined): Attributes => Object.fromEntries(
  Object.entries(source ?? {}).flatMap(([name, value]) => {
    const accepted = primitive(value, name);
    return accepted === undefined ? [] : [[name, accepted]];
  })
);
const validContext = (context: SpanContext | undefined): SpanContext | undefined => {
  if (!context || !/^[0-9a-f]{32}$/iu.test(context.traceId) || !/^[0-9a-f]{16}$/iu.test(context.spanId)) return undefined;
  return { traceId: context.traceId, spanId: context.spanId, traceFlags: context.traceFlags, isRemote: context.isRemote };
};
const time = (value: HrTime): HrTime => Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === "number" && Number.isFinite(item)) ? [value[0], value[1]] : [0, 0];
const boundedName = (name: unknown) => typeof name === "string" && name.length > 0 && name.length <= 512 ? cleanText(name) : "puffle.span";
const instrumentationScope = (scope: ReadableSpan["instrumentationScope"]): ReadableSpan["instrumentationScope"] => ({
  name: boundedName(scope.name),
  ...(scope.version === undefined ? {} : { version: cleanText(scope.version) }),
  ...(scope.schemaUrl === undefined ? {} : { schemaUrl: cleanText(scope.schemaUrl) })
});
const MAX_TRACE_IDENTITIES = 4_096;
const traceIdentities = new Map<string, Attributes>();

function parsedContent(value: AttributeValue | undefined): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

const labelPart = (value: unknown, limit = 64): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(value) && value.length <= limit ? value : undefined;

/**
 * What one tool call did, for the span name and filters. `run` is one tool for
 * every connector, so its operation names the call; tools with an `action`
 * name it by that action. Values are bounded identifiers, never free text.
 */
function toolCallLabel(toolName: string, input: unknown): { mode?: string; target?: string; action?: string } {
  const args = typeof input === "object" && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  if (args === undefined) return {};
  if (toolName === "run") {
    const integration = labelPart(typeof args.connection === "string" ? args.connection.split(".")[0] : undefined);
    const operation = labelPart(args.tool, 128);
    if (integration && operation) return { mode: "arguments" in args ? "operation" : "contract", target: `${integration}.${operation}` };
    if (typeof args.code === "string") return { mode: "code" };
    if (Array.isArray(args.operations)) return { mode: "batch" };
    if (args.query !== undefined) return { mode: "query" };
    if (args.request !== undefined) return { mode: "request" };
    if (args.git !== undefined) return { mode: "git" };
    return {};
  }
  const action = labelPart(args.action);
  return action ? { action } : {};
}

function enrichToolContent(span: ReadableSpan, target: Attributes): void {
  if (target["gen_ai.operation.name"] !== "execute_tool" && !span.name.startsWith("execute_tool ")) return;
  const toolName = text(target["gen_ai.tool.name"]) ?? span.name.replace(/^execute_tool\s+/u, "");
  const callId = text(target["gen_ai.tool.call.id"]);
  if (toolName && target["gen_ai.tool.name"] === undefined) target["gen_ai.tool.name"] = toolName;
  const input = target["gen_ai.tool.call.arguments"];
  const label = toolCallLabel(toolName, parsedContent(input));
  if (label.mode) target["puffle.tool.mode"] = label.mode;
  if (label.target) target["puffle.tool.target"] = label.target;
  if (label.action) target["puffle.tool.action"] = label.action;
  if (input !== undefined && target["gen_ai.input.messages"] === undefined) {
    target["gen_ai.input.messages"] = JSON.stringify([{
      role: "assistant",
      parts: [{ type: "tool_call", id: callId ?? null, name: toolName || "tool", arguments: parsedContent(input) }]
    }]);
  }
  const output = target["gen_ai.tool.call.result"];
  if (output !== undefined && target["gen_ai.output.messages"] === undefined) {
    target["gen_ai.output.messages"] = JSON.stringify([{
      role: "tool",
      parts: [{ type: "tool_call_response", id: callId ?? null, response: parsedContent(output) }]
    }]);
  }
}

/**
 * Keeps PostHog on the standard GenAI classifier when Eve emits both the
 * current `gen_ai.*` convention and older AI SDK compatibility attributes.
 * Some PostHog ingestion versions match the generic `ai.*` namespace first
 * and consequently turn a model call into `$ai_span` instead of
 * `$ai_generation`. The standard attributes already contain the complete
 * prompt, response, reasoning, tool and usage payload.
 */
function preferGenAiConvention(target: Attributes): void {
  if (
    typeof target["gen_ai.operation.name"] !== "string"
    || typeof target["ai.operationId"] === "string"
  ) return;
  for (const name of Object.keys(target)) if (name.startsWith("ai.")) delete target[name];
}

/** One spelling per model across gateways and dated snapshots, for grouping. */
export function modelFamily(model: string): string {
  const last = model.trim().toLowerCase().split("/").pop() ?? "";
  return last.replace(/-\d{4}-\d{2}-\d{2}$/u, "").replace(/(\d)p(\d)/gu, "$1.$2");
}

/** Subscription routes are paid per seat, so a token price is not what they cost. */
function costBasis(provider: string): "subscription" | "customer_key" | "metered" {
  if (/codex-account|claude-subscription/u.test(provider)) return "subscription";
  return /byok/u.test(provider) ? "customer_key" : "metered";
}

function messageList(value: AttributeValue | undefined): Record<string, unknown>[] | undefined {
  const parsed = parsedContent(value);
  return Array.isArray(parsed) && parsed.every(item => typeof item === "object" && item !== null) ? parsed as Record<string, unknown>[] : undefined;
}

/**
 * Claude's native searches run inside one inference step and never reach Eve's
 * response. Show them in the generation the same way OpenAI's appear: a
 * search call and its response, ahead of the answer that used them.
 */
function appendWebSearchContent(target: Attributes): void {
  const raw = target[WEB_SEARCH_RESULTS_ATTRIBUTE];
  delete target[WEB_SEARCH_RESULTS_ATTRIBUTE];
  const records = messageList(raw);
  if (records === undefined || records.length === 0) return;
  const parts = records.flatMap((record) => {
    const id = text(record.id);
    if (id === undefined) return [];
    const query = text(record.query);
    return [
      { type: "tool_call", id, name: "web_search", arguments: query === undefined ? {} : { query } },
      { type: "tool_call_response", id, response: {
        action: { type: "search", ...(query === undefined ? {} : { query }) },
        ...(text(record.result) === undefined ? {} : { results: record.result }),
        ...(record.isError === true ? { error: true } : {})
      } }
    ];
  });
  if (parts.length === 0) return;
  const output = messageList(target["gen_ai.output.messages"]) ?? [];
  const assistant = output.find(message => message.role === "assistant");
  if (assistant && Array.isArray(assistant.parts)) assistant.parts = [...parts, ...assistant.parts];
  else output.unshift({ role: "assistant", parts });
  target["gen_ai.output.messages"] = JSON.stringify(output);
}

function enrichGeneration(target: Attributes): void {
  appendWebSearchContent(target);
  const model = text(target["gen_ai.response.model"]) ?? text(target["gen_ai.request.model"]);
  if (model) target["puffle.model_family"] = modelFamily(model);
  const provider = text(target["gen_ai.provider.name"]);
  if (provider) target["puffle.cost_basis"] = costBasis(provider);
  // AI SDK input token totals include cache reads and writes for every provider, Claude too.
  // PostHog assumes Claude's are separate, which charges cached input twice at the full rate.
  target["$ai_cache_reporting_exclusive"] = false;
  const cacheWrite = target["gen_ai.usage.cache_write.input_tokens"];
  if (typeof cacheWrite === "number" && Number.isFinite(cacheWrite) && cacheWrite >= 0) target["$ai_cache_creation_input_tokens"] = cacheWrite;
}

/** PostHog treats Eve's native provider span as the generation. */
const generation = (span: ReadableSpan): boolean => {
  const a = span.attributes;
  return a["gen_ai.operation.name"] === "chat"
    && typeof a["gen_ai.provider.name"] === "string"
    && typeof a["gen_ai.request.model"] === "string";
};

const CONTEXT_EXPORTS = [
  ["organization_name", "puffle.organization_name"],
  ["project", "puffle.telemetry_project"],
  ["actor_email", "puffle.user_email"],
  ["actor_name", "puffle.user_name"],
  ["user_id", "puffle.user_id"],
  ["actor_type", "puffle.actor_type"],
  ["authenticator", "puffle.authenticator_class"],
  ["owner", "puffle.inference_owner_id"],
  ["channel", "puffle.channel"],
  ["workload", "puffle.workload"],
  ["automation_id", "puffle.automation_id"],
  ["automation_run_id", "puffle.automation_run_id"],
  ["model_route", "puffle.model_route"],
  ["usage_action_ref", "puffle.usage_action_ref"],
  ["telemetry_schema", "puffle.telemetry_schema"],
  ["identity_version", "puffle.identity_version"],
  ["release", "service.version"]
] as const;

/**
 * Identity a later span in the same trace may inherit. Span-local facts such as
 * a tool's target, an executor outcome or a model's settings never travel to
 * other spans, or every later span would describe the first one.
 */
const INHERITED_IDENTITY = new Set<string>([
  "$groups", "$ai_session_id", "$session_id", "posthog.distinct_id", "$process_person_profile",
  "puffle.organization_id", "puffle.actor_id", "puffle.user_id",
  ...CONTEXT_EXPORTS.map(([, exportName]) => exportName).filter(name => name.startsWith("puffle."))
]);

function contextAttributes(source: Readonly<Record<string, unknown>>, target: Attributes): boolean {
  const organization = text(runtime(source, "organization"));
  // Trace schema v4 renamed agent.session.id to agent.run.id; read both.
  const session = text(runtime(source, "session")) ?? text(source["agent.run.id"]) ?? text(source["agent.session.id"]);
  if (session) target["$ai_session_id"] = session;
  if (!organization) return false;
  const replay = replaySessionId(runtime(source, "replay_session"));
  if (replay) target["$session_id"] = replay;
  const actor = text(runtime(source, "actor"));
  if (actor) {
    target["posthog.distinct_id"] = actor;
    target["puffle.actor_id"] = actor;
    target["$process_person_profile"] = true;
  }
  target["$groups"] = JSON.stringify({ organization });
  target["puffle.organization_id"] = organization;
  for (const [contextName, exportName] of CONTEXT_EXPORTS) {
    const value = runtime(source, contextName);
    if (typeof value === "string") {
      target[exportName] = contextName === "organization_name" || contextName === "actor_email" || contextName === "actor_name"
        ? cleanText(value)
        : value;
    }
  }
  const email = target["puffle.user_email"];
  const name = target["puffle.user_name"];
  if (typeof email === "string") target["user.email"] = email;
  if (typeof name === "string") target["user.name"] = name;
  return true;
}

function rememberTraceIdentity(traceId: string, source: Attributes): void {
  const organization = source["puffle.organization_id"];
  const actor = source["posthog.distinct_id"];
  const identityVersion = source["puffle.identity_version"];
  if (typeof organization !== "string" || typeof actor !== "string" || typeof identityVersion !== "string") return;
  const remembered = Object.fromEntries(Object.entries(source).filter(([name]) =>
    INHERITED_IDENTITY.has(name) || name.startsWith("user.")
  ));
  if (!traceIdentities.has(traceId) && traceIdentities.size >= MAX_TRACE_IDENTITIES) {
    const oldest = traceIdentities.keys().next().value;
    if (typeof oldest === "string") traceIdentities.delete(oldest);
  }
  traceIdentities.set(traceId, remembered);
}

function inheritTraceIdentity(traceId: string, target: Attributes): "missing" | "inherited" | "conflict" {
  const remembered = traceIdentities.get(traceId);
  if (!remembered) return "missing";
  const currentOrganization = target["puffle.organization_id"];
  const rememberedOrganization = remembered["puffle.organization_id"];
  if (typeof currentOrganization === "string" && currentOrganization !== rememberedOrganization) return "conflict";
  const hasActor = typeof target["posthog.distinct_id"] === "string";
  for (const [name, value] of Object.entries(remembered)) {
    // A directly identified turn without a browser must not borrow an older replay.
    if (name === "$session_id" && hasActor) continue;
    if (target[name] === undefined) target[name] = value;
  }
  return "inherited";
}

function safeLinks(links: readonly Link[]): Link[] {
  return links.flatMap((link) => {
    const context = validContext(link.context);
    return context ? [{ context, attributes: attributes(link.attributes) }] : [];
  });
}

/** Seeds parent spans even when Eve finishes them before their identified children. */
export function primePostHogTraceIdentities(spans: readonly ReadableSpan[]): void {
  for (const span of spans) {
    const spanContext = validContext(span.spanContext());
    if (!spanContext) continue;
    const identity: Attributes = {};
    if (contextAttributes(span.attributes, identity)) rememberTraceIdentity(spanContext.traceId, identity);
  }
}

/**
 * Exports the complete Eve trace surface for authorized tenants. Identity,
 * prompts, system context, responses, reasoning, tool calls, tool results,
 * errors, events and resource metadata remain available for incident review.
 */
export function sanitizePostHogSpan(span: ReadableSpan): ReadableSpan | undefined {
  const source = span.attributes;
  // Eve's `agent.session` is an instantaneous trace-seed marker. Exporting it
  // makes PostHog select a zero-duration, content-free trace root instead of
  // the real `invoke_agent` turn that follows it.
  // Trace schema v4 dropped the agent.session marker span; keep the name check
  // for traces still emitted by older runtimes.
  if (span.name === "agent.session") return undefined;
  const lifecycleKind = text(source["ai.puffle.span_kind"]);
  if (lifecycleKind !== undefined && runtime(source, "lifecycle") !== true) return undefined;
  const aiRelated = ["agent.", "ai.", "gen_ai.", "llm.", "traceloop."].some((prefix) =>
    span.name.startsWith(prefix) || Object.keys(source).some((key) => key.startsWith(prefix))
  );
  if (!aiRelated) return undefined;

  const spanContext = validContext(span.spanContext());
  if (!spanContext) return undefined;
  let exportedAttributes = attributes(source);
  const hasDirectIdentity = contextAttributes(source, exportedAttributes);
  const inheritedIdentity = inheritTraceIdentity(spanContext.traceId, exportedAttributes);
  if (inheritedIdentity === "conflict" || (!hasDirectIdentity && inheritedIdentity !== "inherited")) return undefined;
  // PostHog's exporter accepts only AI-prefixed spans. Eve's delivery span is
  // named `agent.channel.delivery`, so give every otherwise-visible agent span
  // an AI marker after its organization identity has been verified.
  const visibleToPostHog = ["ai.", "gen_ai.", "llm.", "traceloop."].some((prefix) =>
    span.name.startsWith(prefix) || Object.keys(exportedAttributes).some((key) => key.startsWith(prefix))
  );
  if (!visibleToPostHog) exportedAttributes["ai.puffle.span_kind"] = boundedName(span.name);
  enrichPostHogSpanContent(span, exportedAttributes);
  enrichToolContent(span, exportedAttributes);
  if (generation(span)) enrichGeneration(exportedAttributes);
  exportedAttributes = attributes(exportedAttributes);
  preferGenAiConvention(exportedAttributes);
  if (generation(span)) {
    for (const [sourceName, targetName] of [
      ["agent.usage.input_tokens", "gen_ai.usage.input_tokens"],
      ["agent.usage.output_tokens", "gen_ai.usage.output_tokens"]
    ] as const) {
      const value = exportedAttributes[targetName] ?? exportedAttributes[sourceName];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) exportedAttributes[targetName] = value;
    }
  }
  if (exportedAttributes["posthog.distinct_id"] === undefined) {
    const organization = exportedAttributes["puffle.organization_id"];
    if (typeof organization !== "string") return undefined;
    try {
      const actor = postHogActorId(organization, "puffle-system");
      exportedAttributes["posthog.distinct_id"] = actor;
      exportedAttributes["puffle.actor_id"] = actor;
      exportedAttributes["puffle.user_id"] ??= "puffle-system";
      exportedAttributes["$process_person_profile"] = true;
    } catch { return undefined; }
  }
  rememberTraceIdentity(spanContext.traceId, exportedAttributes);

  const parentSpanContext = validContext(span.parentSpanContext);
  const resourceAttributes = attributes(span.resource.attributes);
  resourceAttributes["service.name"] = "puffle";
  resourceAttributes["service.version"] = text(exportedAttributes["service.version"]) ?? "unknown";
  return {
    name: exportedSpanName(span.name, exportedAttributes),
    kind: span.kind,
    spanContext: () => spanContext,
    ...(parentSpanContext ? { parentSpanContext } : {}),
    startTime: time(span.startTime),
    endTime: time(span.endTime),
    status: { code: span.status.code, ...(span.status.message ? { message: cleanText(span.status.message) } : {}) },
    attributes: exportedAttributes,
    links: safeLinks(span.links),
    events: span.events.map((event) => ({ ...event, name: boundedName(event.name), time: time(event.time), attributes: attributes(event.attributes) })),
    duration: time(span.duration),
    ended: span.ended === true,
    resource: resourceFromAttributes(resourceAttributes),
    instrumentationScope: instrumentationScope(span.instrumentationScope),
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount
  };
}

/** `execute_tool run notion.pages.create` instead of thousands of `execute_tool run`. */
function exportedSpanName(name: string, target: Attributes): string {
  const base = boundedName(name);
  if (!base.startsWith("execute_tool ")) return base;
  const detail = text(target["puffle.tool.target"]) ?? text(target["puffle.tool.action"]) ?? text(target["puffle.tool.mode"]);
  return detail && !base.endsWith(` ${detail}`) ? boundedName(`${base} ${detail}`) : base;
}

export function isNativeGenerationCandidate(span: ReadableSpan): boolean { return generation(span); }
