import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";

/**
 * A tool approval is a durable pause, not an indefinitely open task. The
 * Executor holds its matching paused execution for this same length of time.
 */
export const APPROVAL_TIMEOUT_MS = 15 * 60 * 1_000;

export interface PendingApprovalDeadline {
  readonly expiresAt: number;
  readonly turnId: string;
}

/** A replayed input receipt outranks the index's older waiting snapshot. */
export function serverInputWaitResolved(
  events: readonly MessageStreamEvent[],
  sequence: number | undefined
): boolean {
  if (sequence === undefined) return false;
  const pending = new Set<string>();
  let resolved = false;
  let inputWait = false;
  for (const event of events) {
    if (event.data === undefined || !("sequence" in event.data) || typeof event.data.sequence !== "number") continue;
    const waiting = event.type === "input.requested" || event.type === "approval.candidate"
      || event.type === "authorization.required" || (event.type === "turn.waiting" && event.data.on === "input");
    if (event.data.sequence > sequence && waiting) return false;
    if (event.data.sequence !== sequence) continue;
    if (event.type === "input.requested") {
      for (const request of event.data.requests) pending.add(request.requestId);
      inputWait = true;
      resolved = false;
    } else if (event.type === "input.resolved") {
      let matched = false;
      for (const resolution of event.data.resolutions) {
        if (pending.delete(resolution.requestId)) matched = true;
      }
      if (matched && inputWait && pending.size === 0) resolved = true;
    } else if (event.type === "approval.candidate" || event.type === "authorization.required") {
      inputWait = false;
      resolved = false;
    } else if (event.type === "turn.waiting" && event.data.on === "input") {
      resolved = false;
    }
  }
  return resolved;
}

/** Uses the backend's exact pause deadline when it is available. */
export function authoritativeApprovalDeadline(
  fallback: PendingApprovalDeadline | undefined,
  backendExpiresAt: number | undefined
): PendingApprovalDeadline | undefined {
  if (fallback === undefined) return undefined;
  return typeof backendExpiresAt === "number" && Number.isFinite(backendExpiresAt)
    ? { ...fallback, expiresAt: backendExpiresAt }
    : fallback;
}

/**
 * Builds a durable fallback from Eve's event time. The card replaces this with
 * the backend's exact paused-execution deadline as soon as its verified intent
 * loads, so a reload never creates a fresh window.
 */
export function pendingApprovalDeadlines(
  events: readonly MessageStreamEvent[],
  timeoutMs: number = APPROVAL_TIMEOUT_MS
): ReadonlyMap<string, PendingApprovalDeadline> {
  const pending = new Map<string, PendingApprovalDeadline>();
  for (const event of events) {
    if (event.type === "input.requested") {
      const requestedAt = Date.parse(event.meta?.at ?? "");
      if (!Number.isFinite(requestedAt)) continue;
      for (const request of event.data.requests) {
        if (request.kind !== "tool-approval") continue;
        pending.set(request.requestId, { expiresAt: requestedAt + timeoutMs, turnId: event.data.turnId });
      }
      continue;
    }
    if (event.type === "input.resolved") {
      for (const resolution of event.data.resolutions) pending.delete(resolution.requestId);
      continue;
    }
    if (event.type !== "turn.cancelled" && event.type !== "turn.completed" && event.type !== "turn.failed") continue;
    for (const [requestId, approval] of pending) {
      if (approval.turnId === event.data.turnId) pending.delete(requestId);
    }
  }
  return pending;
}
