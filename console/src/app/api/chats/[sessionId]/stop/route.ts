import { NextResponse } from "next/server";
import { chatPermission, requestChatStop, withConsoleOrg } from "@/lib/server/console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
// Pages from the previous release name the turn instead of its sequence.
const TURN_ID = /^turn_(0|[1-9][0-9]{0,15})$/;

/**
 * Asks the turn running on this chat to stop now. The model call in flight
 * polls the chat's row and aborts within about a second of this write; eve's
 * own cancel, sent alongside by the browser, still records the turn as
 * cancelled once it arrives. Only the member who owns the chat may stop it.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    // The durable sequence of the turn the member clicked Stop on, so a slow
    // request cannot stop the turn sent after it. Work resumed from an answered
    // approval has an empty turn id, so the sequence is the only reliable handle.
    // A request without one keeps stopping whatever is running when it arrives:
    // refusing it would leave the model call running until eve's cancel lands.
    let expectedSequence: number | undefined;
    const body = await request.text().catch(() => "");
    if (body.trim()) {
      let raw: unknown = null;
      try { raw = JSON.parse(body); } catch { /* reported below */ }
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
      }
      const parsed = raw as { sequence?: unknown; turnId?: unknown };
      if (parsed.sequence !== undefined) {
        if (typeof parsed.sequence !== "number" || !Number.isSafeInteger(parsed.sequence) || parsed.sequence < 0) {
          return NextResponse.json({ ok: false, error: "bad_sequence" }, { status: 400 });
        }
        expectedSequence = parsed.sequence;
      } else if (typeof parsed.turnId === "string") {
        const match = TURN_ID.exec(parsed.turnId);
        if (match !== null) expectedSequence = Number(match[1]);
      }
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") {
      return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (permission !== "owner") {
      return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
    }
    diagnostics.chat(sessionId, permission);
    const status = await requestChatStop(orgId, sessionId, expectedSequence);
    return NextResponse.json({ ok: true, status });
  }, "/api/chats/[sessionId]/stop");
}
