import type { ConversationState, SessionStreamEvent } from "eve/client";
import { callPlace, partPlace, runPlace } from "../../node_modules/eve/dist/src/protocol/session-projection/reader.js";
import { sessionTables, snapshotState } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { callTurn } from "../../node_modules/eve/dist/src/protocol/session-projection/selectors.js";
import { nativeDeliveryStepIndexes, transcriptSessionEvents } from "../../../agent/lib/transcript-session-events";
import { turnSequenceOf } from "../../../agent/lib/turn-stop";
import type { TranscriptEvent } from "./transcript-events";

/** Display/telemetry compatibility only. Native events and cursors remain authoritative. */
export function nativeChatEvents(
  state: ConversationState & { readonly events?: readonly SessionStreamEvent[] }, event: SessionStreamEvent, sessionId = "", observedAt = new Date().toISOString()
): readonly TranscriptEvent[] {
  const tables = sessionTables(state.view);
  const meta = { at: event.meta.at, id: `v27:${event.meta.position.line}:${event.meta.position.index}:${event.type}` };
  const progress = event.type === "content.delta" || event.type === "call.input" || event.type === "call.progress";
  const projected = progress ? [] : transcriptSessionEvents(event, {
    // Eve shares its snapshot registry across installations; TypeScript brands remain install-local.
    view: state.view as unknown as Parameters<typeof transcriptSessionEvents>[1]["view"],
    position: event.meta.position, now: new Date(event.meta.at),
    ...(event.type === "delivery.consumed" ? {
      deliveryStepIndex: nativeDeliveryStepIndexes(state.view as unknown as Parameters<typeof nativeDeliveryStepIndexes>[0], state.events).get(event.data.deliveryId)
    } : {})
  });
  const emit = (type: string, data: Record<string, unknown>) => [{ type, data, meta: { ...meta, id: `${meta.id}:${type}` } }];
  const coordinates = (place: { turnId: string; stepIndex?: number } | undefined) => place === undefined ? undefined
    : { ...place, sequence: turnSequenceOf(place.turnId) };
  let extra: readonly unknown[] = [];
  switch (event.type) {
    case "session.started": extra = emit("session.started", event.data as unknown as Record<string, unknown>); break;
    case "session.ended": {
      const turnId = event.data.cause !== undefined && "turnId" in event.data.cause
        ? event.data.cause.turnId : tables.session.latestTurnId;
      extra = event.data.outcome === "failed"
        ? emit("session.failed", { sessionId, code: event.data.error?.code ?? "SESSION_FAILED",
          message: event.data.error?.message ?? "The session failed.", turnId, sequence: turnSequenceOf(turnId) })
        : emit("session.completed", {});
      break;
    }
    case "model.started": {
      const place = coordinates(runPlace(tables, event.data.runId));
      if (place !== undefined) extra = emit("step.started", { ...place, modelId: event.data.modelId });
      break;
    }
    case "model.settled": {
      const place = coordinates(runPlace(tables, event.data.runId));
      if (place === undefined) break;
      extra = event.data.outcome === "failed" ? emit("step.failed", { ...place,
        code: event.data.error?.code ?? "MODEL_FAILED", message: event.data.error?.message ?? "The model failed." })
        : emit("step.completed", { ...place, finishReason: event.data.finishReason ?? "other",
          ...(event.data.generationId === undefined ? {} : { providerMetadata: { gateway: { generationId: event.data.generationId } } }) });
      break;
    }
    case "turn.paused": extra = emit("turn.waiting", { turnId: event.data.turnId,
      sequence: turnSequenceOf(event.data.turnId), on: event.data.awaiting.some(wait => "interactionId" in wait) ? "input" : "tasks" }); break;
    case "turn.settled":
      if (tables.session.closedAt === undefined) extra = emit("session.waiting", { continuationToken: sessionId, wait: "next-user-message" });
      break;
    case "content.delta": {
      const part = tables.parts[event.data.partId] ?? snapshotState(state.view).previews.parts[event.data.partId];
      const place = coordinates(part === undefined ? runPlace(tables, event.scope?.runId) : partPlace(tables, part));
      const kind = event.data.kind ?? part?.kind;
      if (place !== undefined && (kind === "text" || kind === "reasoning")) extra = emit(
        kind === "text" ? "message.appended" : "reasoning.appended", { ...place,
          [kind === "text" ? "messageDelta" : "reasoningDelta"]: event.data.delta });
      break;
    }
    case "call.input": {
      const place = coordinates(callPlace(tables, event.data.callId) ?? runPlace(tables, event.scope?.runId));
      const name = event.data.name ?? tables.calls[event.data.callId]?.capability.name
        ?? snapshotState(state.view).previews.calls[event.data.callId]?.name;
      if (place !== undefined && name !== undefined) extra = emit("action.input.appended", { ...place,
        callId: event.data.callId, toolName: name, inputTextDelta: event.data.delta });
      break;
    }
    case "call.progress": {
      const place = coordinates(callPlace(tables, event.data.callId));
      const row = tables.calls[event.data.callId];
      if (place !== undefined && row !== undefined) extra = emit("action.partial", { ...place,
        result: { callId: row.callId, toolName: row.capability.name, kind: "tool-result", output: event.data.output } });
      break;
    }
    case "child.opened": {
      const owner = event.data.owner;
      const callId = "callId" in owner ? owner.callId : Object.values(tables.calls).find(call => call.taskId === owner.taskId)?.callId;
      const row = callId === undefined ? undefined : tables.calls[callId];
      if (row !== undefined) extra = emit("agent.started", { callId, turnId: callTurn(tables, row),
        name: event.data.name, sessionId: event.data.sessionId, streamPath: event.data.stream, taskId: row.taskId });
      break;
    }
  }
  // A progress line has no durable wall clock. Never present its commit anchor as first-token time.
  if (progress) extra = extra.map(value => ({ ...value as object, meta: { ...meta, at: observedAt, clock: "observer_progress_clock" } }));
  return ([...projected, ...extra] as readonly TranscriptEvent[]).map((value, projection) => ({
    ...value, meta: { ...value.meta, position: event.meta.position, projection }
  }));
}
