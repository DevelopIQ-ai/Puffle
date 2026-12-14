import { ForbiddenError, localDev, vercelOidc, withAuthChallenges } from "eve/channels/auth";
import type { AuthFn } from "eve/channels/auth";
import type { SessionAuthContext } from "eve/context";
import { assertPreviewOrganization, summarizeQueries } from "@puffle/memory";
import { WEB_CHAT_ORIGIN } from "../lib/chat-origin";
import { verifySession } from "../lib/auth-session";
import { registerConsoleChatTurn } from "../lib/console-chat-registration";
import { consoleChatEvents } from "../lib/console-chat-events.ts";
import { consoleEveChannel } from "../lib/eve-session-stream";
import { acceptGoalDispatchTurnStart } from "../lib/goal-dispatch-acceptance";
import { claimVerifiedNewChatGoalTurn } from "../lib/new-chat-goal";
import { assertPreviewTenant, localOrgFallbackEnabled, memberId, withOrgScope } from "../lib/org";
import {
  admitTranscriptRepairRead,
  connectionCallbackOnly,
  gatewayPrincipalForRequest,
  GoalDispatchAuthError,
  GoalStartAuthError,
  goalDispatchPrincipalForRequest,
  goalStartPrincipalForRequest,
  localDevAuthEnabled,
  addressedSessionOwnerOnly,
  ownsAddressedSession,
  pauseGoalBeforeOrdinaryOwnerMessage,
  rejectReservedGoalDispatchMarker,
  TranscriptRecoveryAuthError,
  transcriptRecoveryPrincipalForRequest
} from "../lib/runtime-auth";
import { isSend, stampSendArrival, sendRequestId } from "../lib/turn-arrival";
import { stampReplaySession } from "../lib/posthog-replay";
import { clerkOrganizationAttributesForAdmission, clerkUserAttributes, supportMayReadSession } from "../lib/support-access";
import { AttachmentAdmissionError, validateEveRequestAttachments } from "../lib/model-attachment-admission";
import { FileUploadAdmissionError, validateFileUploadReferences } from "../lib/file-upload-admission";
import { rememberVerifiedSendIdentity } from "../lib/send-request-identity.ts";
import { browserTimeZone } from "../lib/timezone.ts";
import { registerConsoleChatDraft } from "../lib/console-store.ts";
import { admitConsoleChatVisibility } from "../lib/console-chat-visibility.ts";

const CONSOLE_DRAFT_KEY = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** An opaque browser correlation key, never an authority or tenant identity. */
function consoleDraftKey(request: Request): string | null {
  const value = request.headers.get("x-puffle-draft-key");
  return value !== null && CONSOLE_DRAFT_KEY.test(value) ? value : null;
}

/**
 * Where the signed-in member is sitting, as a lowercase ISO 3166-1 alpha-2
 * code. Vercel's edge overwrites this request header with the member's
 * geography before routing `/eve/v1/*` here, so it is trustworthy only on a
 * Vercel deployment; anywhere else it is just another client claim and the
 * member's country stays unknown.
 */
function consoleMemberCountry(request: Request): string | null {
  if (process.env.VERCEL === undefined) return null;
  const value = request.headers.get("x-vercel-ip-country")?.trim().toLowerCase();
  return value !== undefined && /^[a-z]{2}$/.test(value) ? value : null;
}

/**
 * The console's browser calls `/eve/v1/*` on the console's own origin, so the
 * request arrives here with the clerk session cookie and this channel verifies
 * it directly. The org is a claim of that verified token, never a request
 * header, so a signed-in user cannot ask for another org's memory and the
 * runtime is safe to expose on the same origin as the console: on vercel the
 * platform routes these paths straight to this service, ahead of anything the
 * next app could put in front of it.
 */
const clerkAuth: AuthFn<Request> = withAuthChallenges(
  async (request) => {
    const session = await verifySession(request);
    if (session === null) return null;
    /**
     * A person in no organization has no workspace to act in. Refusing is not a
     * failure to authenticate, so it is a 403 rather than the 401 that would
     * send the console back to clerk: the console's answer is to put them in an
     * organization, which is where a workspace and its bill live.
     */
    if (session.orgId === null) {
      throw new ForbiddenError({
        code: "no_organization",
        message: "this account is in no organization yet"
      });
    }
    const organizationAttributes = session.clerkOrganizationId === null
      ? {} : clerkOrganizationAttributesForAdmission(session.clerkOrganizationId);
    const userAttributes = await clerkUserAttributes(session.userId);
    const draftKey = consoleDraftKey(request);
    const memberCountry = consoleMemberCountry(request);
    const memberTimezone = browserTimeZone(request);
    return {
      attributes: {
        orgId: session.orgId,
        clerkUserId: session.userId,
        ...(session.selfhostSessionId === undefined ? {} : { selfhostSessionId: session.selfhostSessionId }),
        ...(session.clerkOrganizationId === null ? {} : { clerkOrganizationId: session.clerkOrganizationId }),
        ...(session.clerkOrganizationRole === null ? {} : { clerkOrganizationRole: session.clerkOrganizationRole }),
        clerkOrganizationPermissions: session.clerkOrganizationPermissions,
        ...(session.clerkOrganizationSlug === null ? {} : { clerkOrganizationSlug: session.clerkOrganizationSlug }),
        ...userAttributes,
        ...organizationAttributes,
        ...(draftKey === null ? {} : { consoleDraftKey: draftKey }),
        ...(memberCountry === null ? {} : { memberCountry }),
        ...(memberTimezone === undefined ? {} : { timezone: memberTimezone })
      },
      authenticator: "clerk",
      principalId: `clerk:${session.userId}`,
      principalType: "user"
    };
  },
  [{ scheme: "Bearer" }]
);

/**
 * The service path, for callers that are servers rather than people: the test
 * harness and a self-hosted console reaching a loopback runtime. It names its
 * own org, so `PUFFLE_GATEWAY_TOKEN` must only exist where the runtime is not
 * publicly reachable.
 */
const gatewayAuth: AuthFn<Request> = withAuthChallenges(
  (request) => {
    const principal = gatewayPrincipalForRequest(request);
    if (principal === null) return null;
    const draftKey = consoleDraftKey(request);
    return draftKey === null ? principal : {
      ...principal,
      attributes: {
        ...principal.attributes,
        consoleDraftKey: draftKey
      }
    };
  },
  [{ scheme: "Bearer" }]
);

/**
 * A goal turn is the sole gateway-authenticated path that reconstructs an
 * owner principal. Lifecycle observation lives in `hooks/goal-lifecycle`: Eve
 * channel callbacks receive payloads but not the durable event id required for
 * exact kickoff and dispatch acceptance fences.
 */
const goalDispatchAuth: AuthFn<Request> = withAuthChallenges(async (request) => {
  try {
    const principal = await goalDispatchPrincipalForRequest(request);
    if (principal !== null) {
      const orgId = verifiedOrg(principal);
      if (orgId === null) {
        throw new ForbiddenError({ code: "preview_access_denied", message: "this caller cannot use this preview" });
      }
      assertPreviewEvePrincipal(principal, orgId);
      rememberVerifiedSendIdentity(request, principal, orgId);
    }
    return principal;
  } catch (cause) {
    if (cause instanceof GoalDispatchAuthError) {
      throw new ForbiddenError({ code: "goal_dispatch_refused", message: "goal dispatch authorization was refused" });
    }
    throw cause;
  }
}, [{ scheme: "Bearer" }]);

/**
 * `placeholderAuth()` is deliberately absent: it is eve's scaffold guard, and
 * with clerk in the chain its "production auth is not configured" body would
 * be the message every genuine signed-out request returns, which sends anyone
 * debugging an auth failure after a config problem that does not exist.
 */
const sessionAuth: AuthFn<Request>[] = [clerkAuth, gatewayAuth];

/**
 * A claimed recovery job's own credential admits only the stream reads that
 * claim resolves, and only while its lease is active. Verified entirely
 * inside the claimant's tenant database: the bearer hash names the claim,
 * never a shared deployment secret, so the public runtime can keep generic
 * gateway authentication closed. It is not a session ticket and never
 * widens past the recorded source session's stream.
 */
const recoveryAuth: AuthFn<Request> = withAuthChallenges(
  async (request) => {
    try {
      const principal = await transcriptRecoveryPrincipalForRequest(request);
      const orgId = principal?.attributes.orgId;
      if (principal !== null && typeof orgId === "string") {
        assertPreviewEvePrincipal(principal, orgId);
      }
      // The repair rebuilds the owner's own history, so an open stream must
      // not end for it when the chat is private to its owner.
      if (principal !== null) admitTranscriptRepairRead(request);
      return principal;
    } catch (cause) {
      if (cause instanceof TranscriptRecoveryAuthError) {
        throw new ForbiddenError({
          code: "transcript_recovery_refused",
          message: "transcript recovery authorization was refused"
        });
      }
      throw cause;
    }
  },
  [{ scheme: "Bearer" }]
);

/**
 * The org a principal proved it acts for, or null when it proved none.
 * `localDev()` issues no org outside production and the rest of the app already
 * reads that caller as `org-zero`, so this has to agree with it or a local
 * console would be refused its own chats.
 */
function verifiedOrg(principal: SessionAuthContext): string | null {
  const claimed = principal.attributes.orgId;
  if (typeof claimed === "string" && claimed.length > 0) return claimed;
  return localOrgFallbackEnabled() ? "org-zero" : null;
}

/**
 * Being authenticated is who you are, not what you may read. eve keeps every
 * org's sessions in one world under ids that carry no org, so a chat's id is
 * something anyone signed in could type: whether the session belongs to the org
 * this request proved has to be checked on every route that names one, or the
 * url of a chat is enough to replay another company's conversation.
 *
 * This wraps each strategy rather than the chain, so a strategy that declines
 * still falls through to the next, while an authenticated caller reaching for a
 * session that is not its own ends the walk with a 403 instead of the 401 that
 * would invite the console to try authenticating again.
 *
 * The one exception is support: an account whose verified primary address is on
 * Puffle's own domain may replay a chat whose link it was given, so sharing a
 * url is enough to have it looked at. It is reads only, and it changes nothing
 * for anyone else: every other account is refused exactly as before.
 */
export function sessionOwnerScoped(
  strategy: AuthFn<Request>,
  ownsSession: typeof ownsAddressedSession = ownsAddressedSession
): AuthFn<Request> {
  return withAuthChallenges(async (request) => {
    const arrivedAt = Date.now();
    const principal = await strategy(request);
    if (principal === null || principal === undefined) return principal;
    let admitted = principal;
    try {
      admitted = await goalStartPrincipalForRequest(request, principal);
    } catch (cause) {
      if (cause instanceof GoalStartAuthError) {
        throw new ForbiddenError({ code: "goal_start_refused", message: "goal start authorization was refused" });
      }
      throw cause;
    }
    const orgId = verifiedOrg(admitted);
    if (orgId !== null) assertPreviewEvePrincipal(admitted, orgId);
    // Attachment admission does not depend on ownership, so it runs while the
    // session check does: its reads (the tenant row, the member's model
    // selection) are separate round trips nobody else is making anyway.
    const attachmentCheck = isSend(request)
      ? validateEveRequestAttachments(request, admitted).then(
          () => undefined,
          (cause: unknown) => {
            if (cause instanceof AttachmentAdmissionError) {
              return new ForbiddenError({ code: "attachment_unsupported", message: cause.message });
            }
            return cause;
          }
        )
      : undefined;
    const fileUploadCheck = isSend(request)
      ? validateFileUploadReferences(request, admitted).then(
          () => undefined,
          (cause: unknown) => {
            if (cause instanceof FileUploadAdmissionError) {
              return new ForbiddenError({ code: cause.code, message: "file attachment authorization was refused" });
            }
            return cause;
          }
        )
      : undefined;
    const ownsRequestedSession = orgId !== null && await ownsSession(request, orgId, admitted);
    if (!ownsRequestedSession) {
      // Support may replay a shared link, never a chat kept private to its owner.
      if (!supportMayReadSession(admitted, request) || await addressedSessionOwnerOnly(request)) {
        throw new ForbiddenError({ code: "session_not_yours", message: "this session belongs to another organization" });
      }
    }
    if (isSend(request)) {
      const [attachmentOutcome, fileUploadOutcome] = await Promise.all([attachmentCheck, fileUploadCheck]);
      if (attachmentOutcome !== undefined) throw attachmentOutcome;
      if (fileUploadOutcome !== undefined) throw fileUploadOutcome;
      if (request.headers.get("x-puffle-register-draft") === "1") {
        const draftKey = consoleDraftKey(request);
        if (draftKey === null || admitted.principalType !== "user") {
          throw new ForbiddenError({ code: "draft_conflict", message: "chat draft registration was refused" });
        }
        const draft = await withOrgScope({ session: { auth: { current: admitted } } }, caller =>
          registerConsoleChatDraft(caller.orgId, memberId(caller), draftKey));
        if (draft === null) {
          throw new ForbiddenError({ code: "draft_conflict", message: "this chat draft belongs to another member" });
        }
      }
      // A rejected send must leave an active Goal untouched.
      if (ownsRequestedSession) await pauseGoalBeforeOrdinaryOwnerMessage(request, admitted);
    }
    // Only a caller allowed to send carries an arrival stamp, so queue_ms is
    // always measured from a request that really started the turn.
    admitted = await admitConsoleChatVisibility(request, admitted);
    const stamped = stampSendArrival(request, stampReplaySession(request, admitted), arrivedAt);
    if (isSend(request)) logSendAccept(arrivedAt, orgId, sendRequestId(stamped));
    rememberVerifiedSendIdentity(request, stamped, orgId);
    return stamped;
  }, [{ scheme: "Bearer" }]);
}

/**
 * Where the accept side of a send spent its time before eve queued the turn:
 * the wall clock from the request arriving to auth finishing, and the database
 * statements issued meanwhile. Logged rather than captured because no session
 * exists yet to attach it to.
 */
function logSendAccept(arrivedAt: number, orgId: string | null, requestId: string | undefined): void {
  const now = Date.now();
  const queries = summarizeQueries(arrivedAt, now);
  console.info(JSON.stringify({
    event: "send_accept",
    boundary: "auth_complete",
    request_id: requestId ?? "unknown",
    query_timing_basis: "approximate_process_window",
    ...(orgId === null ? {} : { orgId }),
    accept_ms: now - arrivedAt,
    accept_queries: queries.count,
    accept_query_ms: queries.ms,
    accept_query_connections_opened: queries.openedConnections,
    accept_slowest_queries: queries.slowest.map((entry) => `${entry.label} x${entry.count} ${entry.ms}ms`).join(", ")
  }));
}

/** Keeps Goal Mode's synthetic marker exclusive to its capability-bound path. */
function rejectsReservedGoalDispatchMarker(strategy: AuthFn<Request>): AuthFn<Request> {
  return withAuthChallenges(async (request) => {
    try {
      await rejectReservedGoalDispatchMarker(request);
    } catch (cause) {
      if (cause instanceof GoalDispatchAuthError) {
        throw new ForbiddenError({ code: "goal_dispatch_refused", message: "goal dispatch authorization was refused" });
      }
      throw cause;
    }
    return strategy(request);
  }, [{ scheme: "Bearer" }]);
}

/** Refuses a verified browser or gateway identity outside this Preview. */
function assertPreviewEvePrincipal(principal: SessionAuthContext, orgId: string): void {
  try {
    if (principal.authenticator === "clerk" || principal.authenticator === "goal") {
      const clerkOrganizationId = principal.attributes.clerkOrganizationId;
      assertPreviewOrganization(
        typeof clerkOrganizationId === "string" ? clerkOrganizationId : undefined,
        process.env
      );
    } else if (
      principal.authenticator === "connection-resume"
      || ((principal.authenticator === "puffle-gateway" || principal.authenticator === "transcript-recovery")
        && principal.principalType === "service")
    ) {
      assertPreviewTenant(orgId, process.env);
    }
  } catch {
    throw new ForbiddenError({
      code: "preview_access_denied",
      message: "this caller cannot use this preview"
    });
  }
}

export default consoleEveChannel({
  auth: [
    goalDispatchAuth,
    recoveryAuth,
    ...sessionAuth.map((strategy) => rejectsReservedGoalDispatchMarker(sessionOwnerScoped(strategy))),
    /**
     * Vercel Connect resumes an OAuth challenge through Eve's signed,
     * single-use webhook. Its Vercel identity deliberately has no Puffle org
     * claim, so applying the browser session ownership check here rejects a
     * valid callback before the waiting turn can continue.
     */
    rejectsReservedGoalDispatchMarker(connectionCallbackOnly(vercelOidc())),
    ...(localDevAuthEnabled() ? [rejectsReservedGoalDispatchMarker(sessionOwnerScoped(localDev()))] : [])
  ],
  events: consoleChatEvents(async (ctx, sequence) => {
    /**
     * A session's owner, written the first time it runs. This is the earliest
     * point at which both the session id and the verified org exist together,
     * and it is the initiator rather than the current caller that is recorded:
     * a conversation belongs to whoever started it for as long as it exists.
     *
     * It is also where a session is known to be a console chat, which is the one
     * kind of turn whose chat row the browser is still on its way to writing: a
     * write on its behalf waits for that row rather than reading its absence as
     * the workspace.
     */
      await claimVerifiedNewChatGoalTurn(ctx, sequence);
      await acceptGoalDispatchTurnStart(ctx);
      await registerConsoleChatTurn(ctx, sequence, WEB_CHAT_ORIGIN, { chat: true });
  })
});
