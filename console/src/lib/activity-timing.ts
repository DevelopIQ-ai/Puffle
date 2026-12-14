import type { TranscriptReducerEvent as EveAgentReducerEvent } from "./transcript-events";
import type { TranscriptMessageData as EveMessageData, TranscriptPart as EveMessagePart } from "./transcript-message";

export interface ActivityTiming { startedAt: number; finishedAt?: number }
const timings = new WeakMap<object, ActivityTiming>();
export function activityTiming(part: EveMessagePart): ActivityTiming | undefined { return timings.get(part); }

/** Carry event timestamps with display parts, without changing tool inputs or output. */
export function trackActivityTiming(previous: EveMessageData, next: EveMessageData, event: EveAgentReducerEvent): void {
  const at = "meta" in event && event.meta ? Date.parse(event.meta.at) : NaN;
  const requested = new Set(event.type === "actions.requested" ? event.data.actions.map(action => action.callId) : []);
  const finished = event.type === "action.result" ? event.data.result.callId : undefined;
  const eventTurn = "data" in event && event.data !== undefined && "turnId" in event.data ? event.data.turnId : undefined;
  for (const [index, message] of next.messages.entries()) {
    if (previous.messages[index] === message) continue;
    const old = previous.messages[index]?.id === message.id ? previous.messages[index] : previous.messages.find(item => item.id === message.id);
    const prior = new Map(old?.parts.flatMap(part => part.type === "dynamic-tool" && timings.has(part) ? [[part.toolCallId, timings.get(part)!] as const] : []) ?? []);
    for (const part of message.parts) {
      if (part.type !== "dynamic-tool") continue;
      let timing = timings.get(part) ?? prior.get(part.toolCallId);
      if (Number.isFinite(at) && at > 0 && message.metadata?.turnId === eventTurn) {
        if (requested.has(part.toolCallId) && timing === undefined) timing = { startedAt: at };
        if (finished === part.toolCallId && timing && timing.finishedAt === undefined && at >= timing.startedAt) timing = { ...timing, finishedAt: at };
      }
      if (timing) timings.set(part, timing);
    }
  }
}
