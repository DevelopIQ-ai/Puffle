import { NextResponse } from "next/server";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";
import { deliverFeedback, feedbackChatUrl, feedbackEnvironment } from "@/lib/server/feedback-slack";
import { FEEDBACK_NOTE_LIMIT } from "@/lib/feedback-command";
import { clerkOrganizationAttributes, clerkUserAttributes } from "../../../../../agent/lib/support-access";
import { captureSessionEvent, consoleEventIdentity } from "../../../../../agent/lib/posthog-events";

/**
 * What a member typed after `/feedback`, on its way to the internal Slack
 * channel where the people who build Puffle read it. The note is the member's
 * own words and nothing is read out of their workspace to go with it: only who
 * they are, which workspace they are in, and the chat they were in when they
 * said it.
 *
 * A session id arriving from the browser is a claim, so a chat this caller
 * cannot see is left unlinked rather than refused. Feedback about a chat that
 * went wrong is worth more than the link, and losing the note over a stale id
 * would be the worst possible answer to somebody reporting a problem.
 */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (note.length === 0) return NextResponse.json({ ok: false, error: "empty_note" }, { status: 400 });
    if (note.length > FEEDBACK_NOTE_LIMIT) {
      return NextResponse.json({ ok: false, error: "note_too_long" }, { status: 400 });
    }
    const claimed = typeof body.sessionId === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(body.sessionId)
      ? body.sessionId
      : null;
    const permission = claimed === null ? "none" : await chatPermission(orgId, caller, claimed);
    const sessionId = claimed !== null && permission !== "none" ? claimed : null;
    if (sessionId !== null) diagnostics.chat(sessionId, permission);
    const [person, organization] = await Promise.all([
      clerkUserAttributes(caller.userId).catch(() => ({} as Record<string, string>)),
      clerkOrganizationAttributes(caller.clerkOrgId).catch(() => ({} as Record<string, string>))
    ]);
    const delivery = await deliverFeedback({
      note,
      chatUrl: sessionId === null ? null : feedbackChatUrl(sessionId),
      personName: person.full_name ?? null,
      personEmail: person.personEmail ?? null,
      organizationName: organization.clerkOrganizationName ?? null,
      organizationId: orgId,
      environment: feedbackEnvironment()
    });
    if (sessionId !== null) {
      const identity = await consoleEventIdentity({ orgId, userId: caller.userId, clerkOrgId: caller.clerkOrgId, sessionId });
      if (identity !== undefined) {
        captureSessionEvent(identity, "chat_feedback_sent", { delivered: delivery.delivered, note_length: note.length });
      }
    }
    if (!delivery.delivered) {
      return delivery.failure === "not_configured"
        ? NextResponse.json({ ok: false, error: "feedback_unavailable" }, { status: 503 })
        : NextResponse.json({ ok: false, error: "feedback_undelivered" }, { status: 502 });
    }
    return NextResponse.json({ ok: true });
  }, "/api/feedback");
}
