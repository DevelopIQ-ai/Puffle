import { NextResponse } from "next/server";
import {
  archiveChat,
  deleteChat,
  chatPermission,
  continuedChatId,
  getConsoleChatSummary,
  indexChatSearchText,
  renameChat,
  saveChat,
  settleChatRunStatus,
  withConsoleOrg,
  type ChatPermission
} from "@/lib/server/console";

/**
 * How much of a chat's text is kept for search. A long conversation is searched
 * by what it is about, which is said early and repeatedly, and an unbounded copy
 * of every transcript in a row the sidebar reads on every load costs more than
 * the tail of a long chat is worth.
 */
const SEARCH_TEXT_LIMIT = 20_000;
const OWNERSHIP_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1_600, 2_400, 2_400, 2_400] as const;

const wait = (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs));

/** Waits only for Eve to record the owner of a newly visible session. */
async function waitForClaimedPermission(readPermission: () => Promise<ChatPermission>): Promise<ChatPermission> {
  let permission = await readPermission();
  for (const delay of OWNERSHIP_RETRY_DELAYS_MS) {
    if (permission !== "unclaimed") return permission;
    await wait(delay);
    permission = await readPermission();
  }
  return permission;
}

/** Permission projection for a chat opened directly rather than from the list. */
export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") {
      console.warn("chat access unavailable", { reason: `permission_${permission}` });
      return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    diagnostics.chat(sessionId, permission);
    const chat = await getConsoleChatSummary(orgId, sessionId);
    if (chat === null) {
      // A rollover deletes the retired session's row, so a link that outlives
      // it names nothing the index knows. The chat did not go away, it moved:
      // answer for the id through the row that absorbed it rather than an
      // empty projection a reader cannot tell apart from a deleted chat.
      const continuation = await continuedChatId(orgId, sessionId);
      if (continuation !== null) {
        return NextResponse.redirect(
          new URL(`/api/chats/${encodeURIComponent(continuation)}`, request.url),
          { status: 308, headers: { "cache-control": "no-store" } }
        );
      }
    }
    return NextResponse.json({
      ok: true,
      access: {
        canManage: permission === "owner" || permission === "admin",
        canContinue: permission === "owner"
      },
      chat: chat === null ? null : {
        id: chat.id,
        title: chat.title,
        status: chat.status,
        runSequence: chat.runSequence,
        stopRequested: chat.stopRequested,
        updatedAt: chat.updatedAt,
        messageCount: chat.messageCount,
        ...(permission === "owner" && chat.draftKey !== undefined ? { draftKey: chat.draftKey } : {}),
        priorSessionIds: chat.priorSessionIds,
        origin: chat.origin
      }
    });
  }, "/api/chats/[sessionId]");
}

/**
 * Chat index upsert. The browser owns session creation through eve, so it
 * reports the resulting session id here once, with the title and preview the
 * sidebar renders and the message text its search reads.
 *
 * A request that carries only `content`, with `indexOnly`, is the browser
 * indexing a transcript it replayed because somebody opened the chat. Reading a
 * chat is not activity in it, so that write updates the searchable text and
 * leaves the chat where it is in the list.
 *
 * The session id arrives from the browser, so it is a claim, and an org can
 * only list a session that is not known to be another org's. Ownership is never
 * written here: nothing about this request proves the caller controls the
 * session it names, and a claim written on that basis would hand the first org
 * to guess a session id the ownership the runtime then enforces. Only the
 * runtime records an owner, from the principal that actually ran the turn.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await waitForClaimedPermission(() => chatPermission(orgId, caller, sessionId));
    if (permission === "none" || permission === "unclaimed") {
      return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    diagnostics.chat(sessionId, permission);
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    // A rename is its own request: it is a decision about the name and nothing
    // else, so it does not ride along on the writes a turn makes.
    if ("rename" in body) {
      if (permission === "reader") return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
      const title = typeof body.rename === "string" ? body.rename.trim().slice(0, 120) : "";
      if (title.length === 0) return NextResponse.json({ ok: false, error: "missing_title" }, { status: 400 });
      const renamed = await renameChat(orgId, sessionId, title);
      return NextResponse.json({ ok: true, sessionId, renamed });
    }
    // Archiving is also its own request, and like a rename it is for whoever
    // may manage the chat, not someone it was only shared with.
    if ("archive" in body) {
      if (permission === "reader") return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
      if (typeof body.archive !== "boolean") return NextResponse.json({ ok: false, error: "bad_archive" }, { status: 400 });
      const archived = await archiveChat(orgId, sessionId, body.archive);
      return NextResponse.json({ ok: true, sessionId, archived });
    }
    const content = typeof body.content === "string" ? body.content.slice(0, SEARCH_TEXT_LIMIT) : null;
    if (body.indexOnly === true) {
      if (permission === "reader" || permission === "admin") return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
      if (content === null) return NextResponse.json({ ok: false, error: "missing_content" }, { status: 400 });
      if (!Number.isSafeInteger(body.expectedSequence) || (body.expectedSequence as number) < 0) {
        return NextResponse.json({ ok: false, error: "invalid_sequence" }, { status: 400 });
      }
      const indexed = await indexChatSearchText(orgId, sessionId, content, body.expectedSequence as number);
      return NextResponse.json({ ok: true, sessionId, indexed });
    }
    if (permission === "reader" || permission === "admin") {
      return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
    }
    await saveChat(
      orgId,
      sessionId,
      typeof body.title === "string" ? body.title.slice(0, 120) : null,
      typeof body.preview === "string" ? body.preview.slice(0, 120) : null,
      content,
      caller.userId
    );
    return NextResponse.json({ ok: true, sessionId });
  }, "/api/chats/[sessionId]");
}

/**
 * Repairs the advisory sidebar status from a terminal event the browser read
 * from Eve's durable stream. Only a settled state is accepted, and the turn
 * sequence makes the write monotonic if another turn started in the meantime.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") {
      return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (permission === "reader" || permission === "admin") {
      return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
    }
    diagnostics.chat(sessionId, permission);
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const status = body.status;
    const observedSequence = body.observedSequence;
    const expectedSequence = body.expectedSequence;
    if (status !== "done" && status !== "failed" && status !== "waiting") {
      return NextResponse.json({ ok: false, error: "bad_status" }, { status: 400 });
    }
    if (!Number.isSafeInteger(observedSequence) || (observedSequence as number) < 0) {
      return NextResponse.json({ ok: false, error: "bad_sequence" }, { status: 400 });
    }
    if (!Number.isSafeInteger(expectedSequence) || (expectedSequence as number) < -1) {
      return NextResponse.json({ ok: false, error: "bad_expected_sequence" }, { status: 400 });
    }
    if ((observedSequence as number) < (expectedSequence as number)) {
      return NextResponse.json({ ok: false, error: "stale_observation" }, { status: 400 });
    }
    const updated = await settleChatRunStatus(orgId, sessionId, status, expectedSequence as number);
    return NextResponse.json({ ok: true, updated });
  }, "/api/chats/[sessionId]");
}

/**
 * Takes a chat out of the sidebar's index. The eve session behind it is the
 * durable record of turns that ran and is deliberately not touched: this route
 * decides what the console lists, not what happened.
 */
export async function DELETE(_request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") {
      return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (permission === "reader") return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
    diagnostics.chat(sessionId, permission);
    const deleted = await deleteChat(orgId, sessionId);
    return NextResponse.json({ ok: true, deleted });
  }, "/api/chats/[sessionId]");
}
