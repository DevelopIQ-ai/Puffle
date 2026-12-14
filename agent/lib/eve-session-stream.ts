import { clearSessionReadinessRefusal, freshSessionOwnerIdentity, markSessionReadinessRefusal, recordSessionOwner, sessionSharedWith, type SessionOwner } from "@puffle/memory";
import { eveChannel, type EveChannel } from "eve/channels/eve";
import { GET, type RouteHandlerArgs } from "eve/channels";
import { verifySession } from "./auth-session";
import { localOrgFallbackEnabled, memberId } from "./org";
import { fileUploadRoutes } from "./file-upload-routes";
import { chatManagementRoutes } from "./chat-management-routes.ts";
import { codingBenchIsolationResponse } from "./coding-bench.ts";
import { admittedAgentSessionReader, admittedSessionReader, gatewayPrincipalForRequest, isTranscriptRepairRead } from "./runtime-auth";
import { timeRuntimeStage } from "./chat-runtime-timing.ts";
import { verifiedSendTiming } from "./turn-arrival.ts";
import { verifiedSendIdentity } from "./send-request-identity.ts";
import { continueBrowserLogin } from "./browser-login-continuation.ts";
import type { SessionAuthContext } from "eve/context";

type EveChannelInput = Parameters<typeof eveChannel>[0];

const SESSION_STREAM_METHOD = "GET";
const SESSION_STREAM_PATH = "/eve/v1/session/:sessionId/stream";
const SESSION_CREATE_METHOD = "POST";
const SESSION_CREATE_PATH = "/eve/v1/session";
const SESSION_MESSAGE_METHOD = "POST";
const SESSION_MESSAGE_PATH = "/eve/v1/session/:sessionId";
const SESSION_ID_HEADER = "x-eve-session-id";

/**
 * How long a session may keep refusing sends as not ready before the refusal
 * stops being treated as warmup. eve reports the inbox-less state as retryable
 * whenever the workflow run record still claims pending or running, which a
 * crashed run can claim forever; two minutes of sustained refusals is already
 * far past a healthy inbox registration, so the refusal is then upgraded to
 * the not-active answer that continuation rollover handles.
 */
export const SESSION_READINESS_ESCALATION_MS = 2 * 60 * 1000;

/**
 * The durable record of when a session began refusing sends as not ready,
 * kept in the control plane because a serverless process cannot remember it
 * across requests. Returning null for `mark` declines the escalation for a
 * session nobody owns: refusing a send for it stays warmup forever rather
 * than declaring a stranger's session dead.
 */
export interface SessionReadinessTracker {
  mark(sessionId: string, tenantId: string): Promise<Date | null>;
  clear(sessionId: string, tenantId: string): Promise<void>;
}

const controlPlaneReadinessTracker: SessionReadinessTracker = {
  mark: markSessionReadinessRefusal,
  clear: clearSessionReadinessRefusal
};

/**
 * Builds Eve's browser channel with two seams eve does not carry itself.
 *
 * Request-abort propagation for its durable session stream. Eve already
 * forwards response-body cancellation to the workflow reader, but its HTTP
 * route does not bind the incoming request's AbortSignal to that body. On
 * Vercel, a browser that stops a short status read can therefore leave the
 * workflow reader alive until the function timeout.
 *
 * Session ownership written at accept time. `registerConsoleChatTurn` records
 * the owner when the first turn starts, which on a durable world is seconds
 * after the browser already holds the session id and is filing the chat: every
 * create was preceded by a burst of `not_found` writes while the row waited for
 * the queue. Eve's create response is the first point where the session id and
 * the verified caller exist together, so a clerk caller's ownership lands here,
 * before the 202 leaves, and the console's index never sees an unclaimed
 * window. Non-clerk principals keep their existing record point: the write is
 * idempotent and the turn.started record is the same row.
 *
 * Readiness escalation for its session message route. Eve answers a send to
 * an inbox-less session with a retryable 409 as long as the workflow run
 * record still claims pending or running, and a run killed mid-turn can keep
 * that claim indefinitely: the session never opens an inbox, never becomes
 * not-active, and every send is refused as warmup. Once refusals have lasted
 * past {@link SESSION_READINESS_ESCALATION_MS} on the shared control-plane
 * marker, the route answers session_not_active instead, which is the answer
 * the console's continuation rollover already handles.
 */
export function consoleEveChannel(
  input: EveChannelInput,
  recordCreatedSession: (request: Request, response: Response) => Promise<void> = recordCreatedSessionOwner,
  readiness: SessionReadinessTracker = controlPlaneReadinessTracker,
  escalationMs: number = SESSION_READINESS_ESCALATION_MS
): EveChannel {
  // A private continuation authenticates before receipt access. Its exact
  // Request may reuse that result for Eve's original handler, avoiding a second
  // execution of admission side effects. No other request gets this handoff.
  const admitted = new WeakMap<Request, SessionAuthContext>();
  const policies = typeof input.auth === "function" ? [input.auth] : input.auth;
  const channel = eveChannel({ ...input, auth: [(request) => admitted.get(request), ...policies] });
  return {
    ...channel,
    routes: [...channel.routes.map((route) => {
      if (!("handler" in route) || typeof route.handler !== "function") return route;
      const handler = route.handler;
      if (route.method === SESSION_STREAM_METHOD && route.path === SESSION_STREAM_PATH) {
        return {
          ...route,
            async handler(request: Request, args: RouteHandlerArgs) {
            const response = (await handler(request, args)) as Response;
            if (response.body === null) return response;
            const sessionId = sessionIdParam(args);
            // A verified transcript repair rebuilds the owner's own history.
            const body = sessionId === undefined || isTranscriptRepairRead(request) ? response.body
              : closeWhenSessionTurnsPrivate(response.body, sessionId, admittedSessionReader(request), undefined, admittedAgentSessionReader(request));
            return new Response(cancelBodyWhenRequestAborts(body, request.signal), {
              headers: response.headers,
              status: response.status,
              statusText: response.statusText
            });
          }
        };
      }
      if (route.method === SESSION_MESSAGE_METHOD && route.path === SESSION_MESSAGE_PATH) {
        return {
          ...route,
            async handler(request: Request, args: RouteHandlerArgs) {
            const handlerStartedAt = performance.now();
            const response = request.headers.has("x-puffle-browser-resume-revision")
              ? await continueBrowserLogin(request, args, input.auth, async principal => {
                admitted.set(request, principal);
                try { return (await handler(request, args)) as Response; }
                finally { admitted.delete(request); }
              })
              : (await handler(request, args)) as Response;
            const sessionId = sessionIdParam(args);
            return finishSendResponse(request, response, sessionId, async () => {
              if (sessionId === undefined) return response;
              if (response.status !== 202 && response.status !== 409) return response;
              try {
                const orgId = await verifiedSendOrg(request);
                if (orgId === null) return response;
                return await escalateStaleReadinessRefusal(response, sessionId, orgId, readiness, escalationMs);
              } catch (cause) {
                // The marker is bookkeeping for a refusal eve already computed;
                // never turn its failure into a worse answer than eve's own.
                console.error("session readiness escalation check failed", { cause });
                return response;
              }
            }, handlerStartedAt);
          }
        };
      }
      if (route.method === SESSION_CREATE_METHOD && route.path === SESSION_CREATE_PATH) {
        return {
          ...route,
            async handler(request: Request, args: RouteHandlerArgs) {
            const handlerStartedAt = performance.now();
            const response = (await handler(request, args)) as Response;
            return finishSendResponse(request, response, response.headers.get(SESSION_ID_HEADER) ?? undefined, async () => {
              try {
                await recordCreatedSession(request, response);
              } catch (cause) {
                // The session is already accepted: the caller still needs the
                // 202 and its session id, and `registerConsoleChatTurn` records
                // the same row when the first turn starts.
                console.error("session owner record failed after create accepted", { cause });
              }
              return response;
            }, handlerStartedAt);
          }
        };
      }
      return route;
    }), ...fileUploadRoutes(), ...chatManagementRoutes(),
    GET("/eve/v1/coding-bench/isolation", request =>
      codingBenchIsolationResponse(request, gatewayPrincipalForRequest(request) !== null))]
  };
}

/** Observe the existing ownership/readiness tail before the final response returns. */
async function finishSendResponse(request: Request, response: Response, sessionId: string | undefined,
  work: () => Promise<Response>, handlerStartedAt: number): Promise<Response> {
  const send = verifiedSendTiming(request);
  const scope = send === undefined || response.status !== 202 ? undefined : { ...send, sessionId };
  const final = await timeRuntimeStage(scope, "accepted_response_wrapper", work);
  if (send !== undefined) {
    try {
      const endedAt = Date.now();
      console.info(JSON.stringify({ event: "send_response", orgId: send.orgId, request_id: send.requestId,
        session_id: sessionId ?? "unknown", turn_id: "unknown", status: final.status,
        request_to_response_ms: Math.max(0, endedAt - send.arrivedAt),
        route_to_response_ms: Math.max(0, performance.now() - handlerStartedAt),
        route_timing_basis: "route_handler_entry_to_final_response",
        started_at_ms: send.arrivedAt, ended_at_ms: endedAt,
        timing_basis: "auth_entry_to_final_response", network_delivery: "unknown" }));
    } catch { /* telemetry never changes the response */ }
    const headers = new Headers(final.headers);
    headers.set("x-puffle-request-id", send.requestId);
    return new Response(final.body, { status: final.status, statusText: final.statusText, headers });
  }
  return final;
}

/**
 * Records the verified clerk caller as the owner of the session a create just
 * accepted. A Bearer value that is not a JWT is a service token, and a clerk
 * cookie riding along on it must not name the owner of a session a service
 * principal created.
 */
async function recordCreatedSessionOwner(request: Request, response: Response): Promise<void> {
  if (response.status !== 202) return;
  const sessionId = response.headers.get(SESSION_ID_HEADER);
  if (sessionId === null) return;
  const identity = verifiedSendIdentity(request);
  if (identity !== undefined) {
    if (identity.clerkUserId !== null) await recordSessionOwner(sessionId, identity.orgId, identity.clerkUserId,
      { chat: true, ...(identity.continuedFrom === undefined ? {} : { continuedFrom: identity.continuedFrom }) });
    return;
  }
  const bearer = request.headers.get("authorization");
  if (bearer?.startsWith("Bearer ") === true && bearer.slice("Bearer ".length).trim().split(".").length !== 3) return;
  const session = await verifySession(request);
  if (session === null || session.orgId === null) return;
  await recordSessionOwner(sessionId, session.orgId, session.userId, { chat: true });
}

function sessionIdParam(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null || !("params" in args)) return undefined;
  const params = (args as { params: unknown }).params;
  if (typeof params !== "object" || params === null) return undefined;
  const sessionId = (params as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
}

/**
 * Translates eve's send outcome through the readiness marker. An accepted send
 * clears it; a refusal records it; a refusal that has already outlasted the
 * escalation window is rewritten to the not-active 409 eve itself emits when
 * a session is gone, so the console's continuation rollover sees the same
 * answer it sees for a genuinely retired session.
 */
async function escalateStaleReadinessRefusal(
  response: Response,
  sessionId: string,
  orgId: string,
  readiness: SessionReadinessTracker,
  escalationMs: number
): Promise<Response> {
  if (response.status === 202) {
    await readiness.clear(sessionId, orgId);
    return response;
  }
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  if (typeof body !== "object" || body === null || !("code" in body) || (body as { code: unknown }).code !== "session_not_ready") {
    return response;
  }
  const refusalStartedAt = await readiness.mark(sessionId, orgId);
  if (refusalStartedAt === null || Date.now() - refusalStartedAt.getTime() < escalationMs) return response;
  return Response.json(
    { code: "session_not_active", error: "The session is no longer active.", ok: false },
    { headers: { "cache-control": "no-store" }, status: 409 }
  );
}

/**
 * The org admitted by this request's channel auth. Custom channel policies
 * without the internal handoff retain the existing verification fallback: a clerk
 * session's verified org claim, the gateway bearer plus x-puffle-org pair
 * (which covers goal dispatch sends too, since they authenticate on the same
 * pair), or the org-zero fallback a local development principal resolves to.
 * A null return means no verifiable org exists, and with no org the marker
 * has no row it may legitimately write.
 */
async function verifiedSendOrg(request: Request): Promise<string | null> {
  const identity = verifiedSendIdentity(request);
  if (identity !== undefined) return identity.orgId;
  const session = await verifySession(request);
  if (session !== null && session.orgId !== null) return session.orgId;
  const gateway = gatewayPrincipalForRequest(request);
  const orgId = gateway?.attributes.orgId;
  if (typeof orgId === "string" && orgId.length > 0) return orgId;
  return localOrgFallbackEnabled() ? "org-zero" : null;
}

/**
 * Ends an open stream for anyone but the owner once the chat turns private,
 * as when it first reads its owner's private Slack channels. Access is checked
 * when a stream opens, so a teammate already watching would otherwise keep
 * receiving the private answer. Until the reader is known to be the owner,
 * each chunk waits for a fresh read of the flag; an owner's stream stops
 * checking once that is confirmed. A reader admitted through an agent's
 * sharing is cut off once that agent is no longer shared with them.
 */
export function closeWhenSessionTurnsPrivate(
  body: ReadableStream<Uint8Array>,
  sessionId: string,
  reader: string | null,
  readOwner: (sessionId: string) => Promise<SessionOwner | null> = freshSessionOwnerIdentity,
  agentReadable?: () => Promise<boolean>
): ReadableStream<Uint8Array> {
  const source = body.getReader();
  let ownerConfirmed = false;
  const isOwner = (owner: SessionOwner) => reader !== null && owner.principalId !== null
    && reader === memberId({ principalId: owner.principalId });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await source.read();
      if (chunk.done) {
        controller.close();
        return;
      }
      if (!ownerConfirmed) {
        let owner: SessionOwner | null;
        try {
          owner = await readOwner(sessionId);
        } catch {
          // Unknown access is closed access; the reader reconnects and is
          // admitted again.
          await source.cancel().catch(() => undefined);
          controller.close();
          return;
        }
        // A chat with no verified owner can never become private.
        if (owner !== null && (isOwner(owner) || owner.principalId === null)) ownerConfirmed = true;
        // A member reads only while the chat stays shared with them; a reader
        // admitted without a member identity loses it once it turns private.
        // An agent's viewer reads only while the agent stays shared with them.
        else if (owner !== null && !(reader === null ? owner.ownerOnly !== true : sessionSharedWith(owner, reader)
          || (owner.ownerOnly !== true && agentReadable !== undefined && await agentReadable().catch(() => false)))) {
          await source.cancel().catch(() => undefined);
          controller.close();
          return;
        }
      }
      controller.enqueue(chunk.value);
    },
    async cancel(reason) {
      await source.cancel(reason);
    }
  });
}

/** Connects the server request lifecycle to an already-created response body. */
function cancelBodyWhenRequestAborts(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let responseCancelled = false;
  let readerCancellation: Promise<void> | undefined;
  let readerReleased = false;
  const cancelReader = (reason: unknown): Promise<void> => {
    if (readerCancellation !== undefined) return readerCancellation;
    // A late browser cancellation can arrive after the response loop released
    // the reader. Its source has already ended, so there is nothing left to
    // cancel and calling `reader.cancel()` would reject with ERR_INVALID_STATE.
    if (readerReleased) return Promise.resolve();
    readerCancellation = reader.cancel(reason);
    return readerCancellation;
  };
  const abort = () => {
    void cancelReader(signal.reason).catch(() => undefined);
  };

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          controller.enqueue(chunk.value);
        }
        if (!responseCancelled) controller.close();
      } catch (error) {
        if (!responseCancelled) controller.error(error);
      } finally {
        signal.removeEventListener("abort", abort);
        readerReleased = true;
        reader.releaseLock();
      }
    },
    async cancel(reason) {
      responseCancelled = true;
      signal.removeEventListener("abort", abort);
      await cancelReader(reason);
    }
  });
}
