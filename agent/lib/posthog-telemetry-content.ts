import type { InstrumentationEvent, TracePolicyDecision } from "eve/instrumentation";
import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";

type ModelStart = InstrumentationEvent<"model.call.started">;
type ModelComplete = Extract<InstrumentationEvent<"model.call.settled">, { outcome: "completed" }>;
type ModelFailure = Extract<InstrumentationEvent<"model.call.settled">, { outcome: "failed" }>;
type CallRequested = InstrumentationEvent<"call.requested">;
type CallSettled = InstrumentationEvent<"call.settled">;

interface ModelContent {
  modelId: string;
  input?: ModelStart["input"];
  content?: ModelComplete["content"];
  error?: unknown;
  finishReason?: string;
  complete: boolean;
}

interface ToolContent {
  name: string;
  operations: string[];
  remainingSpans: number;
  input?: unknown;
  output?: unknown;
  error?: unknown;
}

interface ContentStore {
  models: Map<string, ModelContent>;
  modelKeys: Map<string, string[]>;
  tools: Map<string, ToolContent>;
  toolOperations: Map<string, string>;
  sessionOrganizations: Map<string, string>;
}

const STORE = Symbol.for("puffle.posthog.telemetry-content.v1");
const MAX_RECORDS = 4_096;
const globalStore = globalThis as typeof globalThis & { [STORE]?: ContentStore };
const store: ContentStore = globalStore[STORE] ??= {
  models: new Map(),
  modelKeys: new Map(),
  tools: new Map(),
  toolOperations: new Map(),
  sessionOrganizations: new Map()
};
store.toolOperations ??= new Map();
store.sessionOrganizations ??= new Map();
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;

/** Explicit operator approval for PostHog to receive private production content. */
export function postHogFullContentTracePolicy(): TracePolicyDecision {
  return { emit: true, recordInputs: true, recordOutputs: true };
}

function boundedSet<T>(target: Map<string, T>, key: string, value: T): void {
  if (!target.has(key) && target.size >= MAX_RECORDS) {
    const oldest = target.keys().next().value;
    if (typeof oldest === "string") target.delete(oldest);
  }
  target.set(key, value);
}

function modelKey(organization: string, scope: ModelStart["scope"]): string {
  return `${organization}\u0000${scope.sessionId}\u0000${scope.turnId ?? ""}\u0000${scope.runId}\u0000${scope.attempt}`;
}

function toolKey(organization: string, sessionId: string, turnId: string, callId: string): string {
  return `${organization}\u0000${sessionId}\u0000${turnId}\u0000${callId}`;
}

function operationKey(organization: string, idempotencyKey: string): string {
  return `${organization}\u0000${idempotencyKey}`;
}

function organizationFromRuntimeContext(runtimeContext: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const puffle = recordValue(runtimeContext?.puffle);
  return text(puffle?.organization) ?? text(runtimeContext?.["puffle.organization"]);
}

function rememberSessionOrganization(sessionId: string, organization: string): boolean {
  const existing = store.sessionOrganizations.get(sessionId);
  if (existing !== undefined && existing !== organization) return false;
  boundedSet(store.sessionOrganizations, sessionId, organization);
  return true;
}

export function recordPostHogModelStart(event: ModelStart): void {
  const organization = organizationFromRuntimeContext(event.runtimeContext);
  if (!organization || !rememberSessionOrganization(event.scope.sessionId, organization)) return;
  const key = modelKey(organization, event.scope);
  const id = operationKey(organization, event.idempotencyKey);
  const record: ModelContent = {
    modelId: event.model.modelId,
    ...(event.input === undefined ? {} : { input: event.input }),
    complete: false
  };
  boundedSet(store.models, id, record);
  const ids = store.modelKeys.get(key) ?? [];
  if (!ids.includes(id)) ids.push(id);
  boundedSet(store.modelKeys, key, ids);
}

export function recordPostHogModelComplete(event: ModelComplete): void {
  const organization = store.sessionOrganizations.get(event.scope.sessionId);
  if (!organization) return;
  const record = store.models.get(operationKey(organization, event.idempotencyKey));
  if (!record) return;
  record.content = event.content;
  record.finishReason = event.finishReason;
  record.complete = true;
}

export function recordPostHogModelFailure(event: ModelFailure): void {
  const organization = store.sessionOrganizations.get(event.scope.sessionId);
  if (!organization) return;
  const record = store.models.get(operationKey(organization, event.idempotencyKey));
  if (!record) return;
  record.error = event.error;
  record.finishReason = "error";
  record.complete = true;
}

export function recordPostHogActionStart(event: CallRequested): void {
  const callId = event.callId;
  if (!callId || !event.scope.turnId || event.capability.kind !== "tool") return;
  const organization = store.sessionOrganizations.get(event.scope.sessionId);
  if (!organization) return;
  const key = toolKey(organization, event.scope.sessionId, event.scope.turnId, callId);
  const existing = store.tools.get(key);
  const operations = existing?.operations ?? [];
  if (!operations.includes(event.idempotencyKey)) operations.push(event.idempotencyKey);
  boundedSet(store.tools, key, {
    name: event.toolName,
    operations,
    remainingSpans: existing?.remainingSpans ?? 2,
    ...(event.input === undefined ? {} : { input: event.input }),
    ...(existing?.output === undefined ? {} : { output: existing.output }),
    ...(existing?.error === undefined ? {} : { error: existing.error })
  });
  boundedSet(store.toolOperations, operationKey(organization, event.idempotencyKey), key);
}

export function recordPostHogActionComplete(event: CallSettled): void {
  const organization = store.sessionOrganizations.get(event.scope.sessionId);
  if (!organization) return;
  const key = store.toolOperations.get(operationKey(organization, event.idempotencyKey));
  if (!key) return;
  const existing = store.tools.get(key);
  if (!existing) return;
  existing.output = event.output;
}

export function recordPostHogActionFailure(event: CallSettled): void {
  const organization = store.sessionOrganizations.get(event.scope.sessionId);
  if (!organization) return;
  const key = store.toolOperations.get(operationKey(organization, event.idempotencyKey));
  if (!key) return;
  const existing = store.tools.get(key);
  if (existing) existing.error = event.error ?? { outcome: event.outcome, ...(event.reason === undefined ? {} : { reason: event.reason }) };
}

function runtime(source: Readonly<Record<string, unknown>>, name: string): string | undefined {
  return text(source[`ai.settings.context.puffle.${name}`]);
}

function json(value: unknown): string | undefined {
  try { return JSON.stringify(value); } catch { return undefined; }
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function semanticPart(value: unknown): Record<string, unknown> | undefined {
  const part = recordValue(value);
  if (!part || typeof part.type !== "string") return undefined;
  if (part.type === "text" || part.type === "reasoning") {
    const content = text(part.text) ?? text(part.content);
    return content ? { type: part.type, content } : undefined;
  }
  if (part.type === "tool-call") return {
    type: "tool_call",
    id: text(part.toolCallId) ?? text(part.callId) ?? null,
    name: text(part.toolName) ?? "tool",
    arguments: part.input
  };
  if (part.type === "tool-result" || part.type === "tool-error") return {
    type: "tool_call_response",
    id: text(part.toolCallId) ?? text(part.callId) ?? null,
    response: part.type === "tool-error" ? errorValue(part.error) : toolResponse(part.output)
  };
  return { type: part.type };
}

function toolResponse(value: unknown): unknown {
  const response = recordValue(value);
  if (!response) return value;
  if (["text", "error-text", "json", "error-json"].includes(String(response.type)) && "value" in response) {
    return response.value;
  }
  return response.type === "execution-denied"
    ? { denied: true, reason: response.reason }
    : value;
}

function semanticParts(value: unknown): Record<string, unknown>[] {
  if (typeof value === "string") return [{ type: "text", content: value }];
  if (!Array.isArray(value)) return [];
  return value.flatMap((part) => {
    const semantic = semanticPart(part);
    return semantic === undefined ? [] : [semantic];
  });
}

function inputMessages(input: ModelContent["input"]): string | undefined {
  if (!input) return undefined;
  const messages = input.messages.flatMap((value) => {
    const message = recordValue(value);
    const role = text(message?.role);
    if (!message || !role || role === "system") return [];
    const parts = semanticParts(message.content);
    return parts.length === 0 ? [] : [{ role, parts }];
  });
  return json(messages);
}

function systemInstructions(input: ModelContent["input"]): string | undefined {
  const instructions = input?.instructions;
  if (typeof instructions === "string") return json([{ type: "text", content: instructions }]);
  const message = recordValue(instructions);
  const parts = semanticParts(message?.content);
  return parts.length === 0 ? undefined : json(parts);
}

function outputMessages(record: ModelContent): string | undefined {
  if (!record.content) return undefined;
  const parts = semanticParts(record.content);
  return json([{
    role: "assistant",
    finish_reason: record.finishReason === "tool-calls" ? "tool_call" : record.finishReason,
    parts
  }]);
}

function errorValue(error: unknown): unknown {
  return error instanceof Error
    ? { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) }
    : error;
}

function enrichModelContent(span: ReadableSpan, target: Attributes): void {
  const organization = text(target["puffle.organization_id"]);
  const sessionId = runtime(span.attributes, "runtime_session");
  const turnId = runtime(span.attributes, "turn_id") ?? "";
  const runId = runtime(span.attributes, "run_id");
  const attempt = runtime(span.attributes, "run_attempt");
  if (!organization || !sessionId || !runId || attempt === undefined) return;
  const key = `${organization}\u0000${sessionId}\u0000${turnId}\u0000${runId}\u0000${attempt}`;
  const ids = store.modelKeys.get(key);
  if (!ids) return;
  const modelId = text(span.attributes["gen_ai.request.model"]);
  const index = ids.findIndex((id) => {
    const candidate = store.models.get(id);
    return candidate?.complete === true && (modelId === undefined || candidate.modelId === modelId);
  });
  if (index < 0) return;
  const [id] = ids.splice(index, 1);
  if (ids.length === 0) store.modelKeys.delete(key);
  const record = id === undefined ? undefined : store.models.get(id);
  if (id !== undefined) store.models.delete(id);
  if (!record) return;
  if (target["gen_ai.input.messages"] === undefined) {
    const input = inputMessages(record.input);
    if (input !== undefined) target["gen_ai.input.messages"] = input;
  }
  if (target["gen_ai.system_instructions"] === undefined) {
    const system = systemInstructions(record.input);
    if (system !== undefined) target["gen_ai.system_instructions"] = system;
  }
  if (target["gen_ai.output.messages"] === undefined) {
    const output = outputMessages(record);
    if (output !== undefined) target["gen_ai.output.messages"] = output;
  }
  if (record.error !== undefined) target["error.message"] ??= json(errorValue(record.error));
}

function enrichActionContent(span: ReadableSpan, target: Attributes): void {
  const organization = text(target["puffle.organization_id"]);
  const callId = text(span.attributes["agent.action.call_id"]) ?? text(span.attributes["gen_ai.tool.call.id"]);
  const sessionId = text(span.attributes["agent.run.id"]) ?? text(span.attributes["agent.session.id"]) ?? runtime(span.attributes, "runtime_session");
  const turnId = text(span.attributes["agent.turn.id"]) ?? runtime(span.attributes, "turn_id");
  if (!organization || !callId || !sessionId || !turnId) return;
  const key = toolKey(organization, sessionId, turnId, callId);
  const record = store.tools.get(key);
  if (!record) return;
  target["gen_ai.operation.name"] ??= "execute_tool";
  target["gen_ai.tool.call.id"] ??= callId;
  target["gen_ai.tool.name"] ??= record.name;
  if (record.input !== undefined) target["gen_ai.tool.call.arguments"] ??= json(record.input);
  if (record.output !== undefined) target["gen_ai.tool.call.result"] ??= json(toolResponse(record.output));
  if (record.error !== undefined) target["gen_ai.tool.call.result"] ??= json({ error: errorValue(record.error) });
  record.remainingSpans -= 1;
  if (record.remainingSpans <= 0) {
    store.tools.delete(key);
    for (const operation of record.operations) store.toolOperations.delete(operationKey(organization, operation));
  }
}

/** Restores content intentionally captured by the PostHog lifecycle provider. */
export function enrichPostHogSpanContent(span: ReadableSpan, target: Attributes): void {
  if (span.attributes["gen_ai.operation.name"] === "chat") enrichModelContent(span, target);
  enrichActionContent(span, target);
}

/** Test-only reset for the process-local bridge. */
export function resetPostHogTelemetryContent(): void {
  store.models.clear();
  store.modelKeys.clear();
  store.tools.clear();
  store.toolOperations.clear();
  store.sessionOrganizations.clear();
}
