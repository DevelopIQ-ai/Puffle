import { Conversation } from "../../node_modules/eve/dist/src/client/conversation.js";
import { createV26HistoryReader } from "../../node_modules/eve/dist/src/execution/v26-history.js";
import { eventsOfLine, linesOf } from "../../node_modules/eve/dist/src/protocol/session-lines.js";
import { runPlace } from "../../node_modules/eve/dist/src/protocol/session-projection/reader.js";
import { nativeTranscriptMessages } from "./native-transcript";
import type { TranscriptEvent, TranscriptReducer, TranscriptReducerEvent } from "./transcript-events";
import type { TranscriptMessageData, TranscriptPart, TranscriptToolPart } from "./transcript-message";

interface SavedInput {
  readonly request: Extract<TranscriptEvent, { type: "input.requested" }>["data"]["requests"][number];
  readonly stepIndex: number;
  readonly resolution?: Extract<TranscriptEvent, { type: "input.resolved" }>["data"]["resolutions"][number];
}

function savedInputPart(part: TranscriptPart, inputs: ReadonlyMap<string, SavedInput>): TranscriptPart {
  const id = part.type === "interaction" ? part.interactionId
    : part.type === "dynamic-tool" ? part.toolMetadata?.eve?.inputRequest?.requestId : undefined;
  const saved = id === undefined ? undefined : inputs.get(id);
  const action = saved?.request.action;
  if (saved === undefined || action === undefined) return part;
  const { resolution, request } = saved;
  const name = action.toolName ?? (part.type === "dynamic-tool" ? part.toolName : "Request");
  const response = (resolution?.outcome === "answered" || resolution?.outcome === "approved")
    && resolution.response?.requestId === id ? resolution.response : undefined;
  const base = { type: "dynamic-tool" as const, toolCallId: action.callId, toolName: name,
    stepIndex: saved.stepIndex, input: part.type === "dynamic-tool" ? part.input : undefined,
    toolMetadata: { eve: { ...(part.type === "dynamic-tool" ? part.toolMetadata?.eve : {}),
      kind: part.type === "dynamic-tool" ? part.toolMetadata?.eve?.kind ?? "unknown" as const
        : action.toolName === undefined ? "unknown" as const : "tool-call" as const, name,
      inputRequest: request, inputResponse: response, inputSubmitted: undefined } } };
  // Saved Puffle waits can have a completed turn row without a deciding input receipt.
  if (resolution === undefined) return { ...base, state: "approval-requested", approval: { id: request.requestId } };
  if (resolution.outcome === "invalid") return { ...base, state: "output-error", errorText: "The response was not accepted." };
  if (resolution.outcome === "denied" || resolution.outcome === "cancelled") {
    return { ...base, state: "output-denied", approval: { id: request.requestId, approved: false } };
  }
  return { ...base, state: "output-available", output: part.type === "dynamic-tool" && part.state === "output-available" ? part.output : undefined,
    ...(resolution.outcome === "approved" ? { approval: { id: request.requestId, approved: true as const } } : {}) } satisfies TranscriptToolPart;
}

/** Read-only migration of app-saved v26 history through eve's migration aid. */
export function createLegacyTranscript(options?: Parameters<typeof createV26HistoryReader>[0]) {
  let reader = createV26HistoryReader(options), conversation = new Conversation(), position = 0;
  const identities = new Map<string, { id: string; deliveryIds?: readonly string[]; stepIndex?: number }>();
  const inputs = new Map<string, SavedInput>();
  const steps = new Map<string, number>();
  const partCounts = new Map<string, number>();
  const archivedRuns = new Map<string, string>();
  const partIds = new Map<string, string>();
  const knownTurns = new Set<string>();
  return {
    reset() {
      reader = createV26HistoryReader(options); conversation = new Conversation(); position = 0; identities.clear(); inputs.clear(); steps.clear();
      knownTurns.clear(); partCounts.clear(); archivedRuns.clear(); partIds.clear();
    },
    read(event: TranscriptReducerEvent) {
      if (event.type.startsWith("client.")) return false;
      if (event.type === "input.requested") for (const request of event.data.requests) {
        inputs.set(request.requestId, { request, stepIndex: event.data.stepIndex });
      }
      if (event.type === "input.resolved") for (const resolution of event.data.resolutions) {
        const saved = inputs.get(resolution.requestId);
        if (saved !== undefined) inputs.set(resolution.requestId, { ...saved, resolution });
      }
      if (event.type === "approval.settled") {
        const saved = inputs.get(event.data.requestId);
        if (saved?.request.kind === "tool-approval") inputs.set(event.data.requestId, { ...saved, resolution: {
          requestId: event.data.requestId, kind: saved.request.kind, outcome: event.data.outcome
        } });
      }
      const index = position++;
      const turnId = event.data !== undefined && "turnId" in event.data ? event.data.turnId : undefined;
      const archivedDelta = event.type === "message.appended" ? { kind: "text" as const, text: event.data.messageDelta }
        : event.type === "reasoning.appended" ? { kind: "reasoning" as const, text: event.data.reasoningDelta } : undefined;
      // An archived page can start inside a turn; this seed is display-only, never a live checkpoint.
      const prefix = event.type !== "turn.started" && typeof turnId === "string" && turnId.length > 0
        && (options?.retention !== "complete" || !knownTurns.has(turnId))
        ? reader.read({ type: "turn.started", data: { turnId }, meta: event.meta }, index * 3) : undefined;
      // Compact tool artifacts omit the model-step record that native calls require.
      const step = event.type === "actions.requested" || archivedDelta !== undefined
        ? reader.read({ type: "step.started", data: event.data, meta: event.meta }, index * 3 + 1) : undefined;
      const read = reader.read(event, index * 3 + 2);
      if (typeof turnId === "string" && (prefix !== undefined || event.type === "turn.started" && read !== undefined)) knownTurns.add(turnId);
      const migrated = [prefix, step, read].filter(value => value !== undefined && "facts" in value);
      const line = migrated.length === 0 ? undefined
        : { ...migrated[0]!, facts: migrated.flatMap(value => value.facts) };
      if (line === undefined) conversation.advancePosition(archivedDelta === undefined ? position * 2 : index * 2);
      if (line === undefined && archivedDelta === undefined && event.type !== "input.requested" && event.type !== "input.resolved" && event.type !== "approval.settled") return false;
      const at = event.meta?.at ?? new Date(0).toISOString();
      for (const native of line === undefined ? [] : eventsOfLine(line, index * 2, at)) {
        if (native.type === "delivery.consumed" && event.type === "message.received") {
          const stepIndex = "stepIndex" in event.data && typeof event.data.stepIndex === "number" ? event.data.stepIndex : 0;
          identities.set(`${native.data.deliveryId}:user`, { id: `${event.meta.id}:user`, deliveryIds: event.meta.deliveryIds,
            ...(stepIndex > 0 ? { stepIndex } : {}) });
        }
        conversation.observe(native);
        if (native.type === "content.completed") {
          const runId = native.data.runId ?? native.scope?.runId;
          if (runId !== undefined) partCounts.set(runId, (partCounts.get(runId) ?? 0) + 1);
          const partId = event.type === "message.completed" || event.type === "reasoning.completed" ? event.data.partId : undefined;
          if (partId !== undefined) partIds.set(native.data.partId, partId);
        }
      }
      if (event.data !== undefined && "stepIndex" in event.data && typeof event.data.stepIndex === "number") {
        for (const fact of line?.facts ?? []) if (fact.type === "model.requested") {
          const place = runPlace(conversation.view, fact.data.runId);
          if (place !== undefined) {
            steps.set(`${place.turnId}:${place.stepIndex}`, event.data.stepIndex);
            archivedRuns.set(`${place.turnId}:${event.data.stepIndex}`, fact.data.runId);
          }
        }
      }
      if (archivedDelta !== undefined && typeof turnId === "string" && event.data !== undefined && "stepIndex" in event.data) {
        const runId = archivedRuns.get(`${turnId}:${event.data.stepIndex}`);
        if (runId !== undefined) {
          const progress = linesOf([{ type: "content.delta", scope: { turnId, runId }, data: {
            partId: `${runId}.${partCounts.get(runId) ?? 0}`, kind: archivedDelta.kind, delta: archivedDelta.text
          } }], at);
          for (const native of eventsOfLine(progress[0]!, index * 2 + 1, at)) conversation.observe(native);
        }
      }
      return true;
    },
    get messages() {
      return nativeTranscriptMessages(conversation.state).map(message => {
        const identity = identities.get(message.id);
        const display = { ...message, parts: message.parts.map(part => {
          if (part.type === "text" || part.type === "reasoning") {
            const { id, ...content } = part;
            const nativeId = id === undefined ? undefined : partIds.get(id);
            part = nativeId === undefined ? content : { ...content, id: nativeId };
          }
          if ("stepIndex" in part) {
            const stepIndex = steps.get(`${message.metadata?.turnId}:${part.stepIndex}`);
            if (stepIndex !== undefined) return savedInputPart({ ...part, stepIndex }, inputs);
          }
          return savedInputPart(part, inputs);
        }) };
        return identity === undefined ? display : { ...display, id: identity.id,
          metadata: { ...message.metadata, deliveryIds: identity.deliveryIds, stepIndex: identity.stepIndex } };
      });
    }
  };
}

export function legacyMessageReducer(options?: Parameters<typeof createV26HistoryReader>[0]): TranscriptReducer<TranscriptMessageData> {
  const projection = createLegacyTranscript(options);
  return {
    initial() { projection.reset(); return { messages: [] }; },
    reduce(data, event) { return projection.read(event) ? { messages: projection.messages } : data; }
  };
}
