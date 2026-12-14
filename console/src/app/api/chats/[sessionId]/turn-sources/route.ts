import { NextResponse } from "next/server";
import { turnShowsSources } from "../../../../../../../agent/lib/sources-turn-intent";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const MAX_TEXT_BYTES = 8 * 1024;

const notFound = (reason: string) => {
  console.warn("chat turn sources unavailable", { reason });
  return NextResponse.json({ ok: false, error: "not_found" }, {
    status: 404,
    headers: { "cache-control": "no-store" }
  });
};

/**
 * the classifier's read on one user turn: does its answer belong to a question that the
 * sources row helps answer, or to an action where those links are noise? The
 * transcript asks once per settled turn and caches the verdict.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return notFound(`permission_${permission}`);
    diagnostics.chat(sessionId, permission);

    const body = await request.json().catch(() => null);
    const text = typeof body?.text === "string" && body.text.length <= MAX_TEXT_BYTES
      ? body.text
      : null;
    if (text === null) {
      return NextResponse.json({ ok: false, error: "bad_text" }, { status: 400 });
    }
    return NextResponse.json(
      { ok: true, showSources: await turnShowsSources(text) },
      { headers: { "cache-control": "no-store" } }
    );
  }, "/api/chats/[sessionId]/turn-sources");
}
