import { NextResponse } from "next/server";
import { answerRatings, chatPermission, rateAnswer, withConsoleOrg } from "@/lib/server/console";
import { captureSessionEvent, consoleEventIdentity } from "../../../../../../../agent/lib/posthog-events";

/**
 * What the reader thought of the answers in one chat. eve's session stream is
 * what the agent did, so a rating has nowhere in it to live and is kept in the
 * org's own database instead, which is also why a chat reopened tomorrow still
 * shows the thumb you left today.
 *
 * A session id arriving from the browser is a claim, so a session already known
 * to belong to another org is refused here as it is on the chat index: the
 * runtime is the only thing that records an owner.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!valid(sessionId)) return badSession();
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none") return notFound();
    if (permission !== "unclaimed") diagnostics.chat(sessionId, permission);
    return NextResponse.json({ ok: true, ratings: await answerRatings(orgId, sessionId) });
  }, "/api/chats/[sessionId]/ratings");
}

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!valid(sessionId)) return badSession();
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none") return notFound();
    if (permission !== "owner") {
      return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
    }
    diagnostics.chat(sessionId, permission);
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const messageId = typeof body.messageId === "string" ? body.messageId : "";
    if (messageId.length === 0 || messageId.length > 200) {
      return NextResponse.json({ ok: false, error: "bad_message_id" }, { status: 400 });
    }
    const rating = body.rating;
    if (rating !== "up" && rating !== "down" && rating !== null) {
      return NextResponse.json({ ok: false, error: "bad_rating" }, { status: 400 });
    }
    await rateAnswer(orgId, sessionId, messageId, rating);
    const identity = await consoleEventIdentity({ orgId, userId: caller.userId, clerkOrgId: caller.clerkOrgId, sessionId });
    if (identity !== undefined) {
      captureSessionEvent(identity, "chat_answer_rated", { rating: rating ?? "withdrawn", message_id: messageId });
    }
    return NextResponse.json({ ok: true, ratings: await answerRatings(orgId, sessionId) });
  }, "/api/chats/[sessionId]/ratings");
}

function valid(sessionId: string): boolean {
  return /^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId);
}

function badSession(): Response {
  return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
}

function notFound(): Response {
  return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
}
