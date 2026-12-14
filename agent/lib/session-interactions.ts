import { interaction, type Interaction, type SessionView } from "eve/events";
import { responderOf } from "../../node_modules/eve/dist/src/protocol/session-projection/reader.js";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import type { InputWaitResolution } from "./input-wait.ts";

export function interactionResponder(view: SessionView, interactionId: string): string | undefined {
  const tables = sessionTables(view);
  const cause = tables.interactions[interactionId]?.cause;
  if (cause === undefined || !("responseId" in cause) || tables.responses[cause.responseId]?.interactionId !== interactionId) return undefined;
  return responderOf(tables, cause.responseId)?.id;
}

export function isFirstInteractionSettlement(view: SessionView, interactionId: string, line: number): boolean {
  return !Object.values(sessionTables(view).interactions)
    .some(row => row.closedAt === line && row.interactionId < interactionId);
}

export function inputWaitResolutions(view: SessionView, requestIds: readonly string[]): InputWaitResolution[] | undefined {
  const requests = requestIds.map(requestId => interaction(view, requestId));
  if (requests.some(request => request?.status !== "settled")) return undefined;
  return requests.map(request => inputWaitResolution(request!));
}

function inputWaitResolution(request: Interaction): InputWaitResolution {
  return {
    requestId: request.interactionId,
    outcome: request.outcome === "accepted"
      ? request.request.kind === "approval" || request.request.kind === "budget" ? "approved" : "answered"
      : request.outcome ?? "cancelled",
    ...(request.answer === undefined ? {} : { response: {
      requestId: request.interactionId,
      ...(request.answer.optionId === undefined ? {} : { optionId: request.answer.optionId }),
      ...(request.answer.text === undefined ? {} : { text: request.answer.text })
    } })
  };
}
