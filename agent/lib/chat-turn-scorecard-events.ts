import type { HookEvent } from "eve/hooks";
import type { SessionStreamEvent } from "eve/client";
import { call, interaction, type SessionView } from "eve/events";
import { sessionTables, snapshotState } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { settledTurnData, turnSequenceOf } from "./turn-stop.ts";

type Usage = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; costUsd?: number };
type MetricEvent<T extends string, D> = { readonly type: T; readonly data: D; readonly meta: { readonly at: string } };
type Step = { turnId: string; stepIndex: number | string };
type Action = { kind: string; callId: string; toolName?: string; subagentName?: string; remoteAgentName?: string };
export type ScorecardTerminalEvent = MetricEvent<"turn.completed" | "turn.failed" | "turn.cancelled", {
  turnId: string; code?: string; details?: unknown; message?: string; error?: unknown
}>;
export type ScorecardEvent =
  | MetricEvent<"session.started", object>
  | MetricEvent<"turn.started", { turnId: string; sequence: number }>
  | MetricEvent<"message.appended", { turnId: string; messageDelta: string; timingBasis?: "observer_progress_clock" }>
  | MetricEvent<"step.started", Step & { modelId?: string; nativeUsage?: true }>
  | MetricEvent<"step.model", Step & { modelId: string }>
  | MetricEvent<"step.completed" | "step.failed", Step & { usage?: Usage; nativeUsage?: true }>
  | MetricEvent<"step.usage", Step & { usage: Usage }>
  | MetricEvent<"actions.requested", { turnId: string; actions: readonly Action[] }>
  | MetricEvent<"action.result", { turnId: string; status: string; result: { callId: string } }>
  | MetricEvent<"approval.candidate", { turnId: string; requestId: string; outcome: string }>
  | MetricEvent<"approval.settled", { turnId: string; requestId: string }>
  | ScorecardTerminalEvent;

function modelTurn(view: SessionView, runId: string): string | undefined {
  const tables = sessionTables(view);
  const owner = tables.runs[runId]?.owner;
  return owner === undefined ? undefined : "turnId" in owner ? owner.turnId : tables.changes[owner.changeId]?.turnId;
}

/** Keeps historical scorecards readable without restoring v26 events to the runtime. */
export function scorecardEvent(event: HookEvent | ScorecardEvent | SessionStreamEvent, view?: SessionView, sequence?: number, at?: Date): ScorecardEvent | undefined {
  const meta = "meta" in event ? event.meta : at === undefined ? undefined : { at: at.toISOString() };
  if (meta === undefined) return;
  switch (event.type) {
    case "session.started": return { type: event.type, data: {}, meta };
    case "turn.started": {
      const ordinal = "sequence" in event.data ? event.data.sequence : sequence ?? turnSequenceOf(event.data.turnId);
      return ordinal === undefined ? undefined : { type: event.type, data: { turnId: event.data.turnId, sequence: ordinal }, meta };
    }
    case "message.appended":
    case "step.started":
    case "step.model":
    case "step.completed":
    case "step.failed":
    case "step.usage":
    case "actions.requested":
    case "action.result":
    case "approval.candidate":
    case "approval.settled":
    case "turn.completed":
    case "turn.failed":
    case "turn.cancelled": return event;
    case "turn.settled": {
      const data = settledTurnData(event.data, view);
      return { type: data.outcome === "completed" ? "turn.completed" : data.outcome === "failed" ? "turn.failed" : "turn.cancelled",
        data: { turnId: data.turnId, code: data.error?.code, error: data.error }, meta };
    }
    case "content.delta": {
      if (view === undefined) return;
      const state = snapshotState(view);
      const kind = event.data.kind ?? state.previews.parts[event.data.partId]?.kind ?? state.tables.parts[event.data.partId]?.kind;
      const turnId = event.scope?.runId === undefined ? event.scope?.turnId : modelTurn(view, event.scope.runId);
      if (kind !== "text" || turnId === undefined) return;
      return { type: "message.appended", data: { turnId, messageDelta: event.data.delta,
        ...("meta" in event ? {} : { timingBasis: "observer_progress_clock" as const }) }, meta };
    }
    case "model.requested": {
      const turnId = "turnId" in event.data.owner ? event.data.owner.turnId
        : view === undefined ? undefined : sessionTables(view).changes[event.data.owner.changeId]?.turnId;
      if (turnId === undefined) return;
      return { type: "step.started", data: { turnId, stepIndex: event.data.runId, nativeUsage: true }, meta };
    }
    case "model.started": {
      const turnId = view === undefined ? undefined : modelTurn(view, event.data.runId);
      if (turnId === undefined) return;
      return { type: "step.model", data: { turnId, stepIndex: event.data.runId, modelId: event.data.modelId }, meta };
    }
    case "model.settled": {
      const turnId = view === undefined ? undefined : modelTurn(view, event.data.runId);
      if (turnId === undefined) return;
      return { type: event.data.outcome === "completed" ? "step.completed" : "step.failed",
        data: { turnId, stepIndex: event.data.runId, nativeUsage: true }, meta };
    }
    case "usage.recorded": {
      if (view === undefined || event.data.kind !== "model" || event.data.owner === undefined || !("runId" in event.data.owner)) return;
      const turnId = modelTurn(view, event.data.owner.runId);
      if (turnId === undefined) return;
      return { type: "step.usage", data: { turnId, stepIndex: event.data.owner.runId, usage: event.data.usage }, meta };
    }
    case "call.requested": {
      const row = view === undefined ? undefined : call(view, event.data.callId);
      if (row?.turnId === undefined || row.kind === "control") return;
      const capability = event.data.capability;
      const action: Action = capability.kind === "tool" ? { kind: "tool-call", toolName: capability.name, callId: row.callId }
        : capability.kind === "agent" ? capability.remote
          ? { kind: "remote-agent-call", remoteAgentName: capability.name, callId: row.callId }
          : { kind: "subagent-call", subagentName: capability.name, callId: row.callId }
          : { kind: capability.kind, callId: row.callId };
      return { type: "actions.requested", data: { turnId: row.turnId, actions: [action] }, meta };
    }
    case "call.settled": {
      const row = view === undefined ? undefined : call(view, event.data.callId);
      if (row?.turnId === undefined || row.kind === "control") return;
      return { type: "action.result", data: { turnId: row.turnId, status: event.data.outcome, result: { callId: row.callId } }, meta };
    }
    case "interaction.opened":
    case "interaction.settled": {
      const row = view === undefined ? undefined : interaction(view, event.data.interactionId);
      if (row === undefined || row.request.kind !== "approval") return;
      return event.type === "interaction.opened"
        ? { type: "approval.candidate", data: { turnId: row.turnId, requestId: row.interactionId, outcome: "pending" }, meta }
        : { type: "approval.settled", data: { turnId: row.turnId, requestId: row.interactionId }, meta };
    }
    default: return;
  }
}
