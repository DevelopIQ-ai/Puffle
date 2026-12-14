import { NextResponse } from "next/server";
import { chatDefaultVisibility, setChatDefaultVisibility } from "@puffle/memory";
import { withConsoleOrg, withConsoleOrgAdmin } from "@/lib/server/console";

/**
 * Who a new chat is readable by when it starts: only the person who started
 * it, or everyone in the workspace. Any member may read the default; only an
 * admin may change it. Existing chats keep their sharing, and a chat that read
 * its owner's private content stays private whatever the default says.
 */
export async function GET() {
  return withConsoleOrg(async (orgId) =>
    NextResponse.json({ ok: true, visibility: await chatDefaultVisibility(orgId) }), "/api/organization/chat-visibility");
}

export async function PUT(request: Request) {
  return withConsoleOrgAdmin(async (orgId) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const visibility = (body as { visibility?: unknown } | null)?.visibility;
    if (visibility !== "private" && visibility !== "workspace") {
      return NextResponse.json({ ok: false, error: "bad_visibility" }, { status: 400 });
    }
    await setChatDefaultVisibility(orgId, visibility);
    return NextResponse.json({ ok: true, visibility: await chatDefaultVisibility(orgId) });
  }, "/api/organization/chat-visibility");
}
