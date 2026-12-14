/**
 * How long a queued workflow step is allowed to run before its delivery is
 * treated as a dead connection.
 *
 * The local (filesystem) world delivers a queue message by posting it to the
 * runtime's own flow route and holding that request open for as long as the
 * step runs, and its HTTP client gives the response 30 seconds by default. A
 * turn is one such step, and a turn is a model thinking, a computer being
 * driven, a command finishing: minutes, not seconds. When the client gives up,
 * the message is redelivered and the runtime re-executes the steps that message
 * owns, so one turn becomes two runs of the same turn: the model is paid for
 * twice, its tools run twice, and the session's stream carries a second copy of
 * the turn whose leftovers land after the boundary the first copy already
 * reached. A chat reading that stream sees a session that stopped mid-turn.
 *
 * An hour is far longer than any turn and still bounded, so a delivery whose
 * process really did die is eventually retried rather than held for good.
 */
const DELIVERY_TIMEOUT_MS = 60 * 60 * 1_000;

/**
 * Names the timeouts the local world's queue transport reads, before eve boots
 * and creates that world. Set values are left alone: an operator raising or
 * lowering this is making a deployment decision, and the default only replaces
 * the 30 seconds nobody chose.
 */
const DELIVERY_TIMEOUT_KEYS = ["WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS", "WORKFLOW_LOCAL_BODY_TIMEOUT_MS"] as const;

/** Applies the delivery timeout defaults to an environment, in place. */
export function configureWorkflowDelivery(
  env: Record<string, string | undefined> = process.env,
  timeoutMs: number = DELIVERY_TIMEOUT_MS
): void {
  for (const key of DELIVERY_TIMEOUT_KEYS) {
    const set = env[key];
    if (set === undefined || set.trim().length === 0) env[key] = String(timeoutMs);
  }
}
