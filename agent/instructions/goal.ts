import { perTurnInstructions } from "../lib/dynamic-instructions.ts";
import { goalInstructionForTurn } from "../lib/goal-model-controls.ts";

/** Per-turn goal context, emitted only after accepting an authenticated Goal dispatch. */
export default perTurnInstructions(ctx => {
  const turnId = ctx.turn?.id;
  if (turnId === undefined || turnId.length === 0 || turnId.length > 500) return null;
  return goalInstructionForTurn({ session: { ...ctx.session, turn: { id: turnId } } });
});
