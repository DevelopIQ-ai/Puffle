import { NextResponse } from "next/server";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";
import { sameOriginChatMutation } from "@/lib/server/chat-mutation-origin";
import { consoleMemberOrgContext } from "@/lib/server/connections";
import { answerAgentInputWait } from "../../../../../../../agent/lib/input-wait";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;

/**
 * Gives a person's answer to the cards an agent's run is waiting on.
 *
 * A run waiting on a card must continue as the agent, so the answer cannot go to
 * Eve as the person. Puffle records the answer and the runtime hands Eve that
 * exact answer under the agent's own identity. A chat that is not waiting on
 * such a card answers `handled: false`, and the browser answers the card the
 * ordinary way. Only the chat's owner may answer, as for every other turn.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  if (!sameOriginChatMutation(request)) return NextResponse.json({ ok: false, error: "same_origin_required" }, { status: 403 });
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") {
      return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (permission !== "owner") {
      return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
    }
    diagnostics.chat(sessionId, permission);
    const body = await request.json().catch(() => null) as { responses?: unknown } | null;
    const result = await answerAgentInputWait(consoleMemberOrgContext(orgId, caller), { sessionId, responses: body?.responses });
    if (result.status === "invalid") return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    if (result.status === "forbidden") return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    return NextResponse.json({ ok: true, handled: result.status === "answered" });
  }, "/api/chats/[sessionId]/input-responses");
}
