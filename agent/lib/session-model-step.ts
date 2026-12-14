import type { SessionView } from "eve/events";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";

export function sessionModelStep(view: SessionView, turnId: string | undefined): number {
  if (turnId === undefined) return 0;
  const tables = sessionTables(view);
  const active = Object.values(tables.runs).reverse().find(run => "turnId" in run.owner && run.owner.turnId === turnId
    && (run.status === "requested" || run.status === "running"));
  return active?.step ?? tables.turns[turnId]?.runs ?? 0;
}
