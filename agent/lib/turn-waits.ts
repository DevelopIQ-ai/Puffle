/**
 * Time a turn spends parked on a person. An `input.requested`, a pending
 * `approval.candidate`, or an `authorization.required` opens a wait that lasts
 * until every request it named settles (`input.resolved`, `approval.settled`,
 * `authorization.completed`) or the turn ends with them outstanding. A
 * question card left open for hours is the answerer's time, not the turn's,
 * and a request that is only part-answered keeps the wait open until the last
 * one resolves. The live transcript and the stored turn row both fold events
 * through here, so a chat reopened later reports the same worked time.
 */
export interface TurnWait {
  /** Closed wait time so far. */
  readonly ms: number;
  /** When the open wait began, in epoch milliseconds. */
  readonly since?: number;
  /** Requests the open wait still needs settled. */
  readonly requests?: readonly string[];
}

export interface TurnWaitEvent {
  readonly type: string;
  readonly data?: unknown;
  readonly meta?: { readonly at?: string };
}

export const NO_TURN_WAIT: TurnWait = { ms: 0 };

const TURN_ENDINGS = new Set(["turn.completed", "turn.cancelled", "turn.failed", "session.failed"]);

const requestIds = (list: unknown): string[] => Array.isArray(list)
  ? list.flatMap((entry) => {
      const requestId = (entry as { requestId?: unknown } | null)?.requestId;
      return typeof requestId === "string" ? [requestId] : [];
    })
  : [];

/* A pending request names itself `requestId`; an authorization attempt shares
   one `attemptId`, `candidateId`, or `requestId` between its required and
   completed events, so the first present identifier keys both. */
const attemptIds = (data: Record<string, unknown>): string[] => {
  const id = [data.requestId, data.attemptId, data.candidateId, data.name]
    .find((value): value is string => typeof value === "string" && value.length > 0);
  return id === undefined ? [] : [id];
};

function waitChange(event: TurnWaitEvent): { readonly open: string[] } | { readonly close: string[] | "all" } | undefined {
  if (TURN_ENDINGS.has(event.type)) return { close: "all" };
  const data = (typeof event.data === "object" && event.data !== null ? event.data : {}) as Record<string, unknown>;
  switch (event.type) {
    case "input.requested": return { open: requestIds(data.requests) };
    case "input.resolved": return { close: requestIds(data.resolutions) };
    case "approval.candidate": return data.outcome === "pending" ? { open: attemptIds(data) } : { close: attemptIds(data) };
    case "approval.settled":
    case "authorization.completed": return { close: attemptIds(data) };
    case "authorization.required": return { open: attemptIds(data) };
    default: return undefined;
  }
}

/** Whether `event` ends the turn, which closes any wait still open. */
export function endsTurnWait(event: TurnWaitEvent): boolean {
  return TURN_ENDINGS.has(event.type);
}

/** Total wait once the turn ends at `endedAt`, closing a wait still open then. */
export function waitedUntil(wait: TurnWait, endedAt: number): number {
  return wait.since === undefined || Number.isNaN(endedAt) ? wait.ms : wait.ms + Math.max(0, endedAt - wait.since);
}

/** Whether `event` can open, narrow, or close a turn's wait. */
export function affectsTurnWait(event: TurnWaitEvent): boolean {
  return waitChange(event) !== undefined;
}

/** The wait after `event`. Returns `wait` itself when nothing changed. */
export function advanceTurnWait(wait: TurnWait, event: TurnWaitEvent): TurnWait {
  const change = waitChange(event);
  if (change === undefined) return wait;
  const at = Date.parse(event.meta?.at ?? "");
  if (Number.isNaN(at)) return wait;
  if ("open" in change) {
    if (change.open.length === 0) return wait;
    const requests = new Set([...(wait.requests ?? []), ...change.open]);
    return { ms: wait.ms, since: wait.since ?? at, requests: [...requests] };
  }
  if (wait.since === undefined) return wait;
  const closed = change.close;
  const requests = closed === "all" ? [] : (wait.requests ?? []).filter((id) => !closed.includes(id));
  if (requests.length > 0) return requests.length === wait.requests?.length ? wait : { ...wait, requests };
  return { ms: wait.ms + Math.max(0, at - wait.since) };
}

/** The wait a stored turn row kept, tolerating a malformed artifact as no wait. */
export function storedTurnWait(value: Readonly<Record<string, unknown>> | undefined): TurnWait {
  if (value === undefined) return NO_TURN_WAIT;
  const ms = typeof value.ms === "number" && Number.isFinite(value.ms) && value.ms >= 0 ? value.ms : 0;
  const since = typeof value.since === "string" ? Date.parse(value.since) : Number.NaN;
  const requests = Array.isArray(value.requests) ? value.requests.filter((id): id is string => typeof id === "string") : [];
  return Number.isNaN(since) || requests.length === 0 ? { ms } : { ms, since, requests };
}
