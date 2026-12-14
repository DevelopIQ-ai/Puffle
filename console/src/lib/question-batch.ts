import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";

type View = Parameters<typeof sessionTables>[0];

/**
 * One ask_question call with several questions opens them on separate lines,
 * and the turn pauses after the first. The deck is whole only once the call
 * has opened every question it asked, so a reader keeps following until then.
 */
export function questionBatchOpening(view: View): boolean {
  const tables = sessionTables(view);
  const opened = new Map<string, number>();
  const asked = new Map<string, number>();
  for (const row of Object.values(tables.interactions)) {
    const call = row.origin !== undefined && "call" in row.origin ? row.origin.call : undefined;
    if (call === undefined || row.request.kind !== "question") continue;
    opened.set(call.callId, (opened.get(call.callId) ?? 0) + 1);
    const input: unknown = call.input;
    const questions = input !== null && typeof input === "object" ? Reflect.get(input, "questions") : undefined;
    if (row.status === "open" && Array.isArray(questions)) asked.set(call.callId, questions.length);
  }
  for (const [callId, count] of asked) {
    // A call that already ended cannot open the rest.
    if ((opened.get(callId) ?? 0) < count && tables.calls[callId]?.closedAt === undefined) return true;
  }
  return false;
}
