import { defineHook } from "eve/hooks";
import { interaction } from "eve/events";
import { declineExecutorApprovals } from "../lib/executor";
import { isCancelledTurn } from "../lib/turn-stop.ts";

/**
 * Closes the executor run a person has just said no to.
 *
 * A cancelled approval never reaches the tool body: eve settles the call itself,
 * so without this the paused executor execution stays held and the ledger row
 * stays parked, and the next identical attempt asks the same question again.
 *
 * Three events say the same no, and all three are watched because eve is free
 * to record the answer through any of them: the settlement of the approval, the
 * resolution of the request it was asked as (including one eve withdrew when its
 * turn or relaying run ended), and a turn a person stopped while the question
 * was still open. Declining is idempotent and scoped to the runs
 * that question parked, so the second and third arrival find nothing to do.
 *
 * Each of these is delivered after eve has durably recorded the answer, so a
 * failure here costs the answer nothing: the pause expires on its own and the
 * parked row ages out of its approval window rather than being resumable.
 */
export default defineHook({
  events: {
    "interaction.settled": async (event, ctx) => {
      if (event.data.outcome === "accepted") return;
      const request = interaction(ctx.view, event.data.interactionId);
      if (request?.request.kind !== "approval") return;
      await decline(ctx, request.turnId, [request.interactionId]);
    },
    "turn.settled": async (event, ctx) => {
      if (!isCancelledTurn(event.data)) return;
      await decline(ctx, event.data.turnId);
    }
  }
});

async function decline(ctx: Parameters<typeof declineExecutorApprovals>[0], turnId: string, requestIds?: readonly string[]): Promise<void> {
  try {
    await declineExecutorApprovals(ctx, turnId, requestIds);
  } catch (cause) {
    console.error("declining a cancelled executor approval failed", { session: ctx.session.id, cause });
  }
}
