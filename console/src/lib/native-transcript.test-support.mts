import type { SessionEvent } from "eve/client";
import { eventsOfLine, linesOf } from "../../node_modules/eve/dist/src/protocol/session-lines.js";
import { NativeExecution } from "./native-execution.ts";

export function nativeTranscriptSnapshot(events: readonly SessionEvent[] | readonly (readonly SessionEvent[])[], sessionId = "native-fixture") {
  const groups = Array.isArray(events[0]) ? events as readonly (readonly SessionEvent[])[] : [events as readonly SessionEvent[]];
  const nativeEvents = groups.flatMap(events => linesOf(events, "2026-11-04T13:00:00.000Z"))
    .flatMap((line, index) => eventsOfLine(line, index, "2026-11-04T13:00:00.000Z"));
  return new NativeExecution({nativeEvents, initialSession: {sessionId, streamIndex: 0}}).getSnapshot();
}

type Turn = { turnId?: string; deliveryId?: string; runId?: string; startSession?: boolean; follows?: string | null };

export function nativeTurnEvents(message: string, {turnId = "turn_0", deliveryId = "delivery-0", runId = "run-0", startSession = true, follows = null}: Turn = {}): SessionEvent[] {
  return [
    ...(startSession ? [{type: "session.started" as const, data: {}}] : []),
    {type: "delivery.admitted", data: {deliveryId}},
    {type: "turn.started", data: {turnId, cause: {deliveryId}, follows}},
    {type: "delivery.consumed", data: {deliveryId, turnId, parts: [{kind: "text", text: message}]}},
    {type: "model.requested", data: {runId, owner: {turnId}}},
    {type: "model.started", data: {runId, modelId: "fixture", attempt: 0}}
  ];
}

export function nativeTurnCompletion(message: string | undefined, {turnId = "turn_0", deliveryId = "delivery-0", runId = "run-0"}: Turn = {}): SessionEvent[] {
  return [
    ...(message === undefined ? [] : [{type: "content.completed" as const, data: {runId, partId: `${runId}:answer`, kind: "text" as const, phase: "reply" as const, value: message}}]),
    {type: "model.settled", data: {runId, outcome: "completed"}},
    {type: "turn.settled", data: {turnId, outcome: "completed"}},
    {type: "delivery.settled", data: {deliveryId, turnId, outcome: "handled"}}
  ];
}
