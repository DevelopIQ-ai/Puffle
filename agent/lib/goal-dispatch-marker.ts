/** The only synthetic message shape used to continue an authenticated Goal Mode turn. */
export const GOAL_DISPATCH_MARKER_PREFIX = "[[puffle-goal-dispatch:";

const GOAL_DISPATCH_MARKER_SUFFIX = "]]";
const SAFE_DISPATCH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Parses the reserved marker only when the complete value belongs to Goal
 * Mode's namespace and carries a bounded opaque dispatch identifier.
 */
export function parseGoalDispatchMarker(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith(GOAL_DISPATCH_MARKER_PREFIX)
    || !value.endsWith(GOAL_DISPATCH_MARKER_SUFFIX)) return null;
  const dispatchId = value.slice(GOAL_DISPATCH_MARKER_PREFIX.length, -GOAL_DISPATCH_MARKER_SUFFIX.length);
  return SAFE_DISPATCH_ID.test(dispatchId) ? dispatchId : null;
}

export function isGoalDispatchMarker(value: unknown): boolean {
  return parseGoalDispatchMarker(value) !== null;
}

/**
 * Untrusted channel text has no authority to synthesize a Goal continuation.
 * This deliberately tests only a complete marker, so ordinary prose remains
 * visible and auditable.
 */
export function isReservedGoalDispatchUserMessage(value: unknown): boolean {
  return isGoalDispatchMarker(value);
}

/** Formats a marker only for a dispatch id that the parser would accept. */
export function goalDispatchMarker(dispatchId: string): string {
  if (!SAFE_DISPATCH_ID.test(dispatchId)) throw new Error("goal dispatch id is invalid");
  return `${GOAL_DISPATCH_MARKER_PREFIX}${dispatchId}${GOAL_DISPATCH_MARKER_SUFFIX}`;
}

/** Finds a real marker in decoded JSON without treating bracketed prose as one. */
export function containsGoalDispatchMarker(value: unknown): boolean {
  if (isGoalDispatchMarker(value)) return true;
  if (Array.isArray(value)) return value.some(containsGoalDispatchMarker);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some(containsGoalDispatchMarker);
}
