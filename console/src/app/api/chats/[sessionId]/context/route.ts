import { readStoredTranscriptContext, TERMINAL_TURN_PROJECTION_VERSION } from "@puffle/memory";
import { NextResponse } from "next/server";
import { chatPermission, continuedChatId, getReadableChatLineage, withConsoleOrg } from "@/lib/server/console";

/** Compact send context never drives display pagination or projection repair. */
export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    const missing = () => NextResponse.json({ ok: false, error: "not_found" }, {
      status: 404, headers: { "cache-control": "no-store" }
    });
    if (permission === "none" || permission === "unclaimed") return missing();
    diagnostics.chat(sessionId, permission);
    const chat = await getReadableChatLineage(orgId, caller, sessionId);
    if (chat === null || chat.sessionId !== sessionId) {
      const continuation = await continuedChatId(orgId, sessionId);
      return continuation === null ? missing() : NextResponse.redirect(
        new URL(`/api/chats/${encodeURIComponent(continuation)}/context${new URL(request.url).search}`, request.url),
        { status: 308, headers: { "cache-control": "no-store" } }
      );
    }
    if (chat.environment === null) {
      return NextResponse.json({ ok: false, error: "environment_unresolved" }, { status: 409 });
    }
    const scope = new URL(request.url).searchParams.get("scope");
    if (scope !== null && scope !== "replacement") {
      return NextResponse.json({ ok: false, error: "bad_scope" }, { status: 400 });
    }
    const context = await readStoredTranscriptContext({
      orgId, environment: chat.environment, chatSessionId: chat.sessionId,
      projectionVersion: TERMINAL_TURN_PROJECTION_VERSION, includeCurrent: scope === "replacement"
    });
    if (context.status === "revoked") return missing();
    return NextResponse.json({ ok: true, ...context }, { headers: { "cache-control": "private, no-store" } });
  }, "/api/chats/[sessionId]/context");
}
