import { NextResponse } from "next/server";
import { z } from "zod";
import { chatPermission, ownChatSharing, shareOwnChat, withConsoleOrg } from "@/lib/server/console";
import { organizationMembers } from "@/lib/server/organization";

const sharingBody = z.object({
  members: z.array(z.string().min(1).max(200)).max(200).default([]),
  orgWide: z.boolean().default(false),
  public: z.boolean().default(false)
}).strict();

function validSessionId(sessionId: string): boolean {
  return sessionId.length > 0 && sessionId.length <= 200;
}

/** Who the caller's own chat is shared with. Nobody else may read this. */
export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params;
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    if (!validSessionId(sessionId)) return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    diagnostics.chat(sessionId, permission);
    if (permission !== "owner") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    const sharing = await ownChatSharing(orgId, caller, sessionId);
    if (sharing === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    return NextResponse.json({ ok: true, sharing });
  }, "/api/chats/[sessionId]/sharing");
}

/**
 * Replaces who the caller's own chat is shared with. A chat is private to its
 * owner until they share it with named members or the whole workspace.
 */
export async function PUT(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params;
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    if (!validSessionId(sessionId)) return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    diagnostics.chat(sessionId, permission);
    if (permission !== "owner") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    const parsed = sharingBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid_sharing" }, { status: 400 });
    const current = await ownChatSharing(orgId, caller, sessionId);
    if (current === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    if (current.privateContent) return NextResponse.json({ ok: false, error: "private_content" }, { status: 409 });
    const memberIds = new Set((await organizationMembers(caller)).map((member) => member.userId));
    if (parsed.data.members.some((member) => !memberIds.has(member))) {
      return NextResponse.json({ ok: false, error: "unknown_member" }, { status: 400 });
    }
    if (!await shareOwnChat(orgId, caller, sessionId, parsed.data)) {
      return NextResponse.json({ ok: false, error: "not_shared" }, { status: 409 });
    }
    return NextResponse.json({ ok: true, sharing: await ownChatSharing(orgId, caller, sessionId) });
  }, "/api/chats/[sessionId]/sharing");
}
