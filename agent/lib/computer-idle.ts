/**
 * How long a chat computer may sit quiet, in one place.
 *
 * The same number ends three things: the person's billing period, the
 * runtime's own idle close, and the provider's idle timer that pauses the
 * machine. They have to agree. A billing window longer than the machine's
 * timer charges for a machine that is already asleep, and a shorter one leaves
 * a running machine nobody pays for.
 *
 * Five minutes, from production chats with a computer: half of a person's
 * follow-up messages arrive within two minutes and two thirds within five, so
 * five minutes keeps the machine awake for most of a conversation while
 * charging about a third of the idle time fifteen did. A paused machine resumes
 * with its windows and processes as they were, so a later message loses
 * nothing but the resume.
 */
const DEFAULT_IDLE_MINUTES = 5;

/** Quiet minutes before a chat computer's billing ends and the machine sleeps. */
export function computerIdleMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PUFFLE_SANDBOX_IDLE_MINUTES;
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_IDLE_MINUTES;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`PUFFLE_SANDBOX_IDLE_MINUTES must be greater than zero, got ${raw}`);
  }
  return value;
}

export function computeIdleMilliseconds(env: NodeJS.ProcessEnv = process.env): number {
  return computerIdleMinutes(env) * 60_000;
}

/** The longest a billing heartbeat may wait, from before the idle window was configurable. */
const MAX_HEARTBEAT_MILLISECONDS = 5 * 60_000;

/**
 * How often a computer in use is touched: its billing period and the
 * provider's idle timer. Half the idle window, so a long command is never
 * mistaken for a quiet machine between two touches.
 */
export function computeHeartbeatMilliseconds(env: NodeJS.ProcessEnv = process.env): number {
  return Math.min(MAX_HEARTBEAT_MILLISECONDS, Math.floor(computeIdleMilliseconds(env) / 2));
}
