import { defineHook } from "eve/hooks";
import { pdfTurnInputs } from "../lib/pdf-turn-inputs.ts";
import { sessionOrganizationId } from "../lib/turn-model-selection.ts";

/** Input reuse ends with the turn; a process crash naturally drops it too. */
export default defineHook({
  events: {
    "*": (event, ctx) => {
      const orgId = sessionOrganizationId(ctx.session);
      if (orgId === undefined) return;
      if (event.type === "turn.settled") {
        pdfTurnInputs.forget(orgId, ctx.session.id, event.data.turnId);
      } else if (event.type === "session.ended") {
        pdfTurnInputs.forget(orgId, ctx.session.id);
      }
    }
  }
});
