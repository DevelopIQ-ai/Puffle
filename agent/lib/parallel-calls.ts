// Each step sends the whole conversation to the model again, so independent
// operations belong in one step. Order still matters for writes.
export const PARALLEL_CALLS = "Send independent calls in the same step. For several independent reads whose arguments you already know, send them as one run call with `operations` instead of one call each. Send a write in the same step as another call only if neither call depends on the other and they do not change the same resource. Send a read that checks a write in a later step.";
