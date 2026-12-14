import type { SessionAuthContext } from "eve/context";
import { randomUUID } from "node:crypto";

/**
 * When a send reached the runtime. `turn.started` is the first durable event,
 * so the gap between the two is the only view of time spent in auth, tenant
 * lookup and eve's own queue before a turn exists. The send is accepted on one
 * instance and the turn runs on whichever instance eve wakes, so the time
 * travels with the send: it is stamped on the verified principal, which eve
 * carries into the session as `auth.current` (and `auth.initiator` on the
 * first turn) and hands back to hooks.
 */
const SESSION_ROUTE_PATH = "/eve/v1/session";
const ARRIVAL_ATTRIBUTE = "puffle:send-arrived-at";
const REQUEST_ATTRIBUTE = "puffle:send-request-id";
const ARRIVAL_TTL_MS = 30 * 60 * 1_000;
const requests = new WeakMap<Request, { orgId: string; arrivedAt: number; requestId: string }>();

export const verifiedSendTiming = (request: Request) => requests.get(request);
export function sendRequestId(principal: { attributes?: Record<string, unknown> } | null | undefined): string | undefined {
  const value = principal?.attributes?.[REQUEST_ATTRIBUTE];
  return typeof value === "string" ? value : undefined;
}

/** True when the request is a send: creating a session or continuing one. */
export function isSend(request: Request): boolean {
  if (request.method !== "POST") return false;
  const path = new URL(request.url).pathname;
  return path === SESSION_ROUTE_PATH || /^\/eve\/v1\/session\/[^/]+$/.test(path);
}

/**
 * Called from channel auth once the caller has proven it may address the
 * session, with the time the request came in; only sends are stamped, so a
 * stream open or a read never masquerades as one.
 */
export function stampSendArrival(
  request: Request,
  principal: SessionAuthContext,
  arrivedAt: number = Date.now()
): SessionAuthContext {
  if (!isSend(request)) return principal;
  const requestId = randomUUID();
  const orgId = principal.attributes.orgId;
  if (typeof orgId === "string") requests.set(request, { orgId, arrivedAt, requestId });
  return {
    ...principal,
    attributes: { ...principal.attributes, [ARRIVAL_ATTRIBUTE]: new Date(arrivedAt).toISOString(), [REQUEST_ATTRIBUTE]: requestId }
  };
}

/**
 * The send that opened this turn, read back off the speaker eve recorded for
 * it. Bounded so a stamp that somehow outlives its turn is not reported as a
 * half-hour queue.
 */
export function sendArrivedAt(
  current: SessionAuthContext | null | undefined,
  now: number = Date.now()
): number | undefined {
  const stamp = current?.attributes[ARRIVAL_ATTRIBUTE];
  if (typeof stamp !== "string") return undefined;
  const arrivedAt = Date.parse(stamp);
  if (Number.isNaN(arrivedAt) || now - arrivedAt > ARRIVAL_TTL_MS || arrivedAt > now) return undefined;
  return arrivedAt;
}

export const RUNTIME_STARTED_AT = Date.now();
/** Process uptime when this module evaluated: Node startup plus compiling and loading the server bundle. */
export const RUNTIME_LOAD_MS = performance.now();
/** Process uptime when instrumentation ran, before the server bundle loads; load minus this is the bundle itself. */
export const RUNTIME_BOOT_MS = (globalThis as { __puffle_runtime_boot_ms__?: number }).__puffle_runtime_boot_ms__;
/** Only the first turns of a process report load time, so warm turns do not repeat it. */
export const COLD_RUNTIME_AGE_MS = 15_000;
