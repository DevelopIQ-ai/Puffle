import { NextResponse } from "next/server";
import {
  getConsoleChatDraftResolutions,
  registerConsoleChatDraft,
  rejectConsoleChatDraft,
  withConsoleOrg
} from "@/lib/server/console";

const DRAFT_KEY = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function draftKeyFromBody(body: Record<string, unknown>): string | null {
  return typeof body.draftKey === "string" && DRAFT_KEY.test(body.draftKey) ? body.draftKey : null;
}

async function requestBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    return await request.json() as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Reads authoritative outcomes for this member's locally persisted drafts. */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const draftKeys = new URL(request.url).searchParams.getAll("draftKey");
    if (draftKeys.length === 0 || draftKeys.length > 32 || draftKeys.some((key) => !DRAFT_KEY.test(key))) {
      return NextResponse.json({ ok: false, error: "bad_draft_keys" }, { status: 400 });
    }
    const drafts = await getConsoleChatDraftResolutions(orgId, caller.userId, draftKeys);
    return NextResponse.json({ ok: true, drafts });
  }, "/api/chats/drafts");
}

/** Registers the server half of a new-chat send before Eve receives it. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await requestBody(request);
    const draftKey = body === null ? null : draftKeyFromBody(body);
    if (draftKey === null) {
      return NextResponse.json({ ok: false, error: body === null ? "invalid_json" : "bad_draft_key" }, { status: 400 });
    }
    const draft = await registerConsoleChatDraft(orgId, caller.userId, draftKey);
    if (draft === null) {
      return NextResponse.json({ ok: false, error: "draft_conflict" }, { status: 409 });
    }
    return NextResponse.json({ ok: true, draft });
  }, "/api/chats/drafts");
}

/** Records a definitive local rejection without overwriting Eve acceptance. */
export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await requestBody(request);
    const draftKey = body === null ? null : draftKeyFromBody(body);
    if (draftKey === null) {
      return NextResponse.json({ ok: false, error: body === null ? "invalid_json" : "bad_draft_key" }, { status: 400 });
    }
    const rejected = await rejectConsoleChatDraft(orgId, caller.userId, draftKey);
    return NextResponse.json({ ok: true, rejected });
  }, "/api/chats/drafts");
}
