import { createHash } from "node:crypto";
import { browserEvent, browserSwallowed } from "./browser-trace.ts";
import { claimBrowserLoginContinuation, finishBrowserLoginContinuation, releaseBrowserLoginContinuation,
  browserLoginContinuationCurrent, sessionOwnerIdentity, type BrowserLoginContinuationIdentity } from "@puffle/memory";
import { wrapLanguageModel, type LanguageModel } from "ai";
import type { RouteHandlerArgs } from "eve/channels";
import { routeAuth } from "eve/channels/auth";
import type { eveChannel } from "eve/channels/eve";
import type { SessionAuthContext } from "eve/context";
import { requireOrgCaller, type OrgScopedContext } from "./org.ts";
import { MemberStoppedTurnError } from "./turn-stop.ts";
import { userMessageText } from "./session-event-text.ts";

type EveChannelInput = Parameters<typeof eveChannel>[0];

import { BROWSER_LOGIN_CONTINUE_MESSAGE } from "./browser-login-continuation-message.ts";
export { BROWSER_LOGIN_CONTINUE_MESSAGE };
const PENDING_WAIT_MS = 30_000;
const RESUME_REVISION_ATTRIBUTE = "puffle:browser-resume-revision";
const RESUME_DELIVERY_ATTRIBUTE = "puffle:browser-resume-delivery-id";

export function browserLoginContinuationDeliveryId(sessionId: string, revision: number): string {
  const bytes = createHash("sha256").update(`puffle:browser-sign-in:${sessionId}:${revision}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

function failure(code: string, error: string, status: number): Response {
  return Response.json({ code, error, ok: false }, { status, headers: { "cache-control": "no-store" } });
}

function accepted(sessionId: string, deliveryId: string): Response {
  return Response.json({ ok: true, status: "accepted", sessionId, deliveryId }, {
    status: 202, headers: { "cache-control": "no-store", "x-eve-session-id": sessionId }
  });
}

/** Authenticate before looking up a receipt. Only the verified Clerk owner can
 * resume an exact private-entry handoff revision. Eve's send remains the dispatch seam. */
export async function continueBrowserLogin(request: Request, args: RouteHandlerArgs, auth: EveChannelInput["auth"],
  dispatch: (principal: SessionAuthContext) => Promise<Response>): Promise<Response> {
  const principal = await routeAuth(request, auth);
  if (principal instanceof Response) return principal;
  const orgId = principal.attributes.orgId;
  const userId = principal.attributes.clerkUserId;
  if (principal.authenticator !== "clerk" || principal.principalType !== "user"
      || typeof orgId !== "string" || typeof userId !== "string" || !orgId || !userId) {
    return failure("browser_resume_forbidden", "This sign-in belongs to another account.", 403);
  }
  const sessionId = args.params.sessionId;
  const revisionText = request.headers.get("x-puffle-browser-resume-revision");
  const revision = Number(revisionText);
  const deliveryId = request.headers.get("x-puffle-delivery-id");
  if (!sessionId || revisionText === null || !/^[1-9]\d*$/u.test(revisionText) || !Number.isSafeInteger(revision)
      || deliveryId !== browserLoginContinuationDeliveryId(sessionId, revision)) {
    return failure("browser_resume_invalid", "This sign-in confirmation is invalid.", 400);
  }
  const body: unknown = await request.clone().json().catch(() => null);
  if (body === null || typeof body !== "object" || !("message" in body) || body.message !== BROWSER_LOGIN_CONTINUE_MESSAGE
      || !("turnPolicy" in body) || body.turnPolicy !== "queue"
      || Object.keys(body).some(key => !["message", "turnPolicy", "clientContext"].includes(key))) {
    return failure("browser_resume_invalid", "This sign-in confirmation is invalid.", 400);
  }
  const principalId = `clerk:${userId}`;
  const owner = await sessionOwnerIdentity(sessionId);
  if (owner?.tenantId !== orgId || (owner.principalId !== userId && owner.principalId !== principalId)) {
    return failure("browser_resume_forbidden", "This sign-in belongs to another account.", 403);
  }
  const identity: BrowserLoginContinuationIdentity = { orgId, sessionId, principalId, revision, deliveryId };
  // Each answer is recorded with its reason; the card itself only shows a sentence.
  const note = (outcome: string, extra: Record<string, string | number | boolean | undefined> = {}) =>
    browserEvent("sign_in.continuation", { outcome, revision, ...extra }, { orgId, sessionId, memberId: principalId });
  const receipt = await claimBrowserLoginContinuation(identity);
  if (receipt.status === "invalid") { note("stale"); return failure("browser_resume_stale", "This sign-in is no longer ready to resume.", 409); }
  if (receipt.status === "accepted") { note("already_accepted"); return accepted(sessionId, receipt.deliveryId); }
  if (receipt.status === "pending") {
    if (await receivedContinuation(args, sessionId, receipt.deliveryId)) {
      await finishBrowserLoginContinuation({ ...identity, deliveryId: receipt.deliveryId });
      note("reconciled_from_stream");
      return accepted(sessionId, receipt.deliveryId);
    }
    const pendingMs = Date.now() - receipt.createdAt.getTime();
    note(pendingMs < PENDING_WAIT_MS ? "pending" : "outcome_unknown", { pending_ms: pendingMs });
    return pendingMs < PENDING_WAIT_MS
      ? failure("browser_resume_pending", "The chat is still accepting this sign-in confirmation.", 409)
      : failure("browser_resume_outcome_unknown", "The chat may already have resumed. Check the chat before restarting the task.", 503);
  }
  // Throws and 5xx responses can follow durable inbox acceptance. Preserve the
  // pending receipt and reconcile through the received event on the next call.
  const response = await dispatch({ ...principal,attributes: { ...principal.attributes,
    [RESUME_REVISION_ATTRIBUTE]: String(revision),[RESUME_DELIVERY_ATTRIBUTE]: deliveryId } });
  note(response.status === 202 ? "dispatched" : "dispatch_refused", { http_status: response.status });
  if (response.status === 202) {
    try { await finishBrowserLoginContinuation(identity); }
    catch (cause) {
      console.error("browser sign-in continuation receipt update failed");
      browserSwallowed("sign_in.continuation_receipt", undefined, { orgId, sessionId, memberId: principalId })(cause);
    }
  } else if (response.status < 500) {
    await releaseBrowserLoginContinuation(identity);
  }
  return response;
}

/** The queue carries each message's authenticated principal into its own turn.
 * Distinct resume attributes also keep Eve from coalescing an ordinary send
 * into this continuation. Channel event errors are swallowed, so the final
 * model boundary enforces cancellation before provider work, including on DB failure. */
export function browserLoginContinuationModel(model: LanguageModel, ctx: OrgScopedContext): LanguageModel {
  const principal = ctx.session.auth.current;
  const revisionText = principal?.attributes?.[RESUME_REVISION_ATTRIBUTE];
  const deliveryId = principal?.attributes?.[RESUME_DELIVERY_ATTRIBUTE];
  if (revisionText === undefined && deliveryId === undefined) return model;
  const check = async () => {
    try {
      const { orgId,clerkUserId } = requireOrgCaller(ctx);
      const sessionId = ctx.session.id;
      const revision = Number(revisionText);
      if (principal?.authenticator !== "clerk" || principal.principalType !== "user" || !clerkUserId || !sessionId
          || typeof revisionText !== "string" || !/^[1-9]\d*$/u.test(revisionText) || !Number.isSafeInteger(revision)
          || typeof deliveryId !== "string" || deliveryId !== browserLoginContinuationDeliveryId(sessionId,revision)) throw new MemberStoppedTurnError();
      const owner = await sessionOwnerIdentity(sessionId);
      const principalId = `clerk:${clerkUserId}`;
      if (owner?.tenantId !== orgId || (owner.principalId !== clerkUserId && owner.principalId !== principalId)
          || !await browserLoginContinuationCurrent({ orgId,sessionId,principalId,revision,deliveryId })) {
        throw new MemberStoppedTurnError();
      }
    } catch { throw new MemberStoppedTurnError(); }
  };
  if (typeof model === "string") throw new MemberStoppedTurnError();
  return wrapLanguageModel({ model,middleware: { specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate }) => { await check(); return doGenerate(); },
    wrapStream: async ({ doStream }) => { await check(); return doStream(); }
  } });
}

/** A bounded snapshot of the workflow stream can prove acceptance after a lost
 * response. Absence cannot prove refusal: an accepted message may still be in
 * Eve's inbox. Never use absence as permission to send it again. */
async function receivedContinuation(args: RouteHandlerArgs, sessionId: string, deliveryId: string): Promise<boolean> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<boolean> => {
    try {
      const session = args.attachSession(sessionId);
      let facts = 0;
      for await (const event of session.stream({ startIndex: -20_000, follow: false, signal: stop.signal })) {
        if (stop.signal.aborted || ++facts > 20_000) return false;
        if (event.type === "delivery.consumed" && event.data.deliveryId === deliveryId
            && userMessageText(event.data.parts) === BROWSER_LOGIN_CONTINUE_MESSAGE) return true;
      }
      return false;
    } catch { return false; }
  };
  try {
    return await Promise.race([read(), new Promise<boolean>(resolve => {
      timer = setTimeout(() => { stop.abort(); resolve(false); }, 1500);
    })]);
  } finally {
    stop.abort();
    if (timer !== undefined) clearTimeout(timer);
  }
}
