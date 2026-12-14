import { callOutputSource, delivery, interaction, type Fact, type FactPosition, type SessionEndedData, type SessionView } from "eve/events";
import type { HookEvent } from "eve/hooks";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { callRun, callTurn } from "../../node_modules/eve/dist/src/protocol/session-projection/selectors.js";
import { userMessageText } from "./session-event-text.ts";
import { isCancelledTurn, settledTurnData, turnSequenceOf } from "./turn-stop.ts";
import type { ProjectionEvent } from "./transcript-turn-projection.ts";

export interface TranscriptSessionEvent extends ProjectionEvent {
  readonly data: {
    readonly turnId: string;
    readonly sequence: number;
    readonly message?: string;
    readonly result?: unknown;
    readonly [key: string]: unknown;
  };
  readonly meta: { readonly at: string; readonly id: string; readonly deliveryIds?: readonly string[] };
}

interface TranscriptFrame {
  readonly view: SessionView;
  readonly position: FactPosition;
  readonly now: Date;
  readonly turn?: { readonly id: string; readonly sequence: number };
  readonly deliveryStepIndex?: number;
}

/** A delivery precedes the next model run, including when both share one physical record. */
export function nativeDeliveryStepIndexes(view: SessionView, events: readonly {
  readonly type: string;
  readonly data?: unknown;
  readonly meta?: { readonly position?: FactPosition };
}[] = []): ReadonlyMap<string, number> {
  const tables = sessionTables(view);
  const runs = new Map<string, { readonly introducedAt: number; readonly step: number }[]>();
  for (const run of Object.values(tables.runs)) {
    if (!("turnId" in run.owner) || run.step === undefined) continue;
    const turn = runs.get(run.owner.turnId) ?? [];
    turn.push({ introducedAt: run.introducedAt, step: run.step });
    runs.set(run.owner.turnId, turn);
  }
  for (const turn of runs.values()) turn.sort((left, right) => left.introducedAt - right.introducedAt || left.step - right.step);
  const steps = new Map<string, number>();
  for (const delivery of Object.values(tables.deliveries)) {
    if (delivery.consumedAt === undefined || delivery.turnId === undefined) continue;
    const turn = runs.get(delivery.turnId) ?? [];
    let low = 0, high = turn.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (turn[middle]!.introducedAt < delivery.consumedAt) low = middle + 1;
      else high = middle;
    }
    steps.set(delivery.deliveryId, Math.max(low === 0 ? 0 : turn[low - 1]!.step + 1,
      turn[low]?.introducedAt === delivery.consumedAt ? turn[low]!.step : 0));
  }
  let line: number | undefined;
  const earlier = new Map<string, number>();
  for (const event of events) {
    if (event.meta?.position?.line !== line) { line = event.meta?.position?.line; earlier.clear(); }
    if (event.data === null || typeof event.data !== "object") continue;
    if (event.type === "model.requested") {
      const id = Reflect.get(event.data, "runId");
      const run = typeof id === "string" ? tables.runs[id] : undefined;
      if (run !== undefined && "turnId" in run.owner && run.step !== undefined) earlier.set(run.owner.turnId, run.step + 1);
    } else if (event.type === "delivery.consumed") {
      const id = Reflect.get(event.data, "deliveryId");
      const turnId = typeof id === "string" ? tables.deliveries[id]?.turnId : undefined;
      if (typeof id !== "string" || turnId === undefined) continue;
      const batch = Reflect.get(event.data, "puffleBatch");
      const explicit = batch !== null && typeof batch === "object" ? Reflect.get(batch, "stepIndex") : undefined;
      steps.set(id, typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit >= 0
        ? explicit : Math.max(steps.get(id) ?? 0, earlier.get(turnId) ?? 0));
    }
  }
  return steps;
}

export function sessionFailureProjection(data: SessionEndedData, frame: Pick<TranscriptFrame, "position" | "now"> & Partial<Pick<TranscriptFrame, "view">>): ProjectionEvent | undefined {
  const turnId = data.cause !== undefined && "turnId" in data.cause ? data.cause.turnId
    : frame.view === undefined ? undefined : sessionTables(frame.view).session.latestTurnId;
  return data.outcome !== "failed" ? undefined : { type: "session.failed",
    data: { ...data.error ?? { code: "SESSION_FAILED", message: "The session failed." }, ...(turnId === undefined ? {} : { turnId }) },
    meta: { at: frame.now.toISOString(), id: `v27:${frame.position.line}:${frame.position.index}:session.failed` } };
}

/** Native identities feed the existing display reducer, not another durable eve projection. */
export function transcriptSessionEvents(event: HookEvent | Fact, frame: TranscriptFrame): readonly TranscriptSessionEvent[] {
  const tables = sessionTables(frame.view);
  const project = (type: string, turnId: string | undefined, data: Record<string, unknown>, deliveryId?: string): TranscriptSessionEvent[] => {
    if (turnId === undefined) return [];
    const sequence = turnSequenceOf(turnId) ?? (frame.turn?.id === turnId ? frame.turn.sequence : undefined);
    if (sequence === undefined) return [];
    return [{ type, data: { ...data, turnId, sequence }, meta: {
      at: frame.now.toISOString(), id: `v27:${frame.position.line}:${frame.position.index}:${type}`,
      ...(deliveryId === undefined ? {} : { deliveryIds: [deliveryId] })
    } }];
  };
  const modelPlace = (runId: string) => {
    const run = tables.runs[runId];
    return run === undefined || !("turnId" in run.owner) || run.step === undefined
      ? undefined : { turnId: run.owner.turnId, stepIndex: run.step };
  };
  switch (event.type) {
    case "turn.started": return project("turn.started", event.data.turnId, {});
    case "delivery.consumed": {
      const source = delivery(frame.view, event.data.deliveryId)?.source;
      const batch = event.data.puffleBatch;
      const stepIndex = batch?.stepIndex ?? frame.deliveryStepIndex ?? nativeDeliveryStepIndexes(frame.view).get(event.data.deliveryId);
      return project("message.received", event.data.turnId, {
        messageId: event.data.deliveryId, message: userMessageText(event.data.parts), source,
        ...(typeof stepIndex === "number" && Number.isSafeInteger(stepIndex) && stepIndex >= 0 ? { stepIndex } : {}),
        ...(typeof batch?.stepMessageText === "string" ? { stepMessageText: batch.stepMessageText } : {}),
        parts: event.data.parts.map(part => part.kind === "text" ? { type: "text", text: part.text } : {
          type: "file", mediaType: part.mediaType, filename: part.filename, size: part.size, url: part.ref ?? part.url
        })
      }, event.data.deliveryId);
    }
    case "content.completed": {
      const runId = event.data.runId ?? event.scope?.runId;
      const place = runId === undefined ? undefined : modelPlace(runId);
      const turnId = place?.turnId ?? (runId === undefined ? event.scope?.turnId : undefined);
      if (turnId === undefined) return [];
      const stepIndex = place?.stepIndex ?? Math.max(0, (tables.turns[turnId]?.runs ?? 1) - 1);
      if (event.data.kind === "result") return event.data.value === undefined ? []
        : project("result.completed", turnId, { stepIndex, result: event.data.value });
      if (typeof event.data.value !== "string") return [];
      const data = { stepIndex, partId: event.data.partId };
      // Narration parts need not survive until model.settled in an operational view.
      return event.data.kind === "text" ? project("message.completed", turnId, { ...data, message: event.data.value })
        : event.data.kind === "reasoning" ? project("reasoning.completed", turnId, { ...data, reasoning: event.data.value }) : [];
    }
    case "call.requested":
    case "call.started":
    case "call.settled": {
      const row = tables.calls[event.data.callId];
      if (row === undefined || row.capability.kind === "control") return [];
      const turnId = callTurn(tables, row), runId = callRun(tables, row);
      const stepIndex = runId === undefined ? undefined : modelPlace(runId)?.stepIndex;
      if (event.type === "call.requested") return project("actions.requested", turnId, { stepIndex, actions: [{
        callId: row.callId, kind: row.capability.kind === "tool" ? "tool-call" : row.capability.kind === "agent"
          ? row.capability.remote ? "remote-agent-call" : "subagent-call" : "skill-use",
        toolName: row.capability.name, subagentName: row.capability.name, remoteAgentName: row.capability.name,
        skillName: row.capability.name, input: event.data.input
      }] });
      if (event.type === "call.started") return event.data.taskId === undefined ? []
        : project("task.started", turnId, { callId: row.callId, taskId: event.data.taskId, name: row.capability.name });
      const output = event.data.output === undefined ? callOutputSource(frame.view, row.callId)?.output : event.data.output;
      const status = event.data.outcome === "completed" ? "completed" : event.data.outcome === "failed" ? "failed"
        : event.data.outcome === "rejected" ? "rejected" : "cancelled";
      return row.taskId === undefined ? project("action.result", turnId, { stepIndex, status, error: event.data.error,
        result: { callId: row.callId, kind: "tool-result", toolName: row.capability.name, output, isError: status === "failed" } })
        : project("task.settled", turnId, { callId: row.callId, taskId: row.taskId, name: row.capability.name,
          status, output, error: event.data.error });
    }
    case "interaction.opened":
    case "interaction.settled": {
      const row = interaction(frame.view, event.data.interactionId);
      if (row === undefined) return [];
      if (row.request.kind === "sign-in") {
        const signIn = row.request.signIn;
        const data = { stepIndex: row.stepIndex, attemptId: row.interactionId, name: signIn?.name ?? row.request.title ?? "Sign in",
          description: row.request.prompt, awaitsCallback: true, authorization: { displayName: signIn?.displayName,
            expiresAt: signIn?.expiresAt, instructions: signIn?.instructions, url: signIn?.url ?? row.request.link?.url, userCode: signIn?.userCode } };
        return event.type === "interaction.opened" ? project("authorization.required", row.turnId, data)
          : project("authorization.completed", row.turnId, { ...data, reason: row.reason,
            outcome: row.outcome === "accepted" ? "authorized" : row.outcome === "declined" ? "declined"
              : row.outcome === "expired" ? "timed-out" : row.outcome === "failed" ? "failed" : "cancelled" });
      }
      const kind = row.request.kind === "approval" ? "tool-approval" : row.request.kind;
      if (event.type === "interaction.opened") return project("input.requested", row.turnId, {
        stepIndex: row.stepIndex, requests: [{ requestId: row.interactionId, kind,
          prompt: row.request.prompt, display: row.request.display, options: row.request.options, allowFreeform: row.request.allowFreeform,
          ...(row.call === undefined ? {} : { action: { callId: row.call.callId, toolName: row.call.name } }) }]
      });
      const outcome = event.data.outcome === "accepted" ? row.request.kind === "approval" || row.request.kind === "budget"
        ? "approved" : "answered" : event.data.outcome === "declined" ? "denied" : event.data.outcome === "failed" ? "invalid" : "cancelled";
      return project("input.resolved", row.turnId, { resolutions: [{ requestId: row.interactionId, kind, outcome,
        ...(row.answer === undefined ? {} : { response: { requestId: row.interactionId, optionId: row.answer.optionId, text: row.answer.text } }) }] });
    }
    case "turn.settled": {
      const data = settledTurnData(event.data, frame.view);
      return project(isCancelledTurn(data) ? "turn.cancelled" : data.outcome === "failed" ? "turn.failed" : "turn.completed",
        data.turnId, { error: data.error, code: data.error?.code, message: data.error?.message });
    }
    default: return [];
  }
}
