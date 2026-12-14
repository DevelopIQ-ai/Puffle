import { NextResponse } from "next/server";
import * as memory from "@puffle/memory";
import { sameOriginChatMutation } from "@/lib/server/chat-mutation-origin";
import {
  chatPermission,
  getConsoleChatSummary,
  recordChatSenders,
  storedSlackChatSenders,
  withConsoleOrg
} from "@/lib/server/console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const MAX_SENDERS = 32;

const notFound = (reason: string) => {
  console.warn("chat senders unavailable", { reason });
  return NextResponse.json({ ok: false, error: "not_found" }, {
    status: 404,
    headers: { "cache-control": "no-store" }
  });
};

/**
 * Names the Slack people who wrote in a Slack chat and records them on the
 * chat. Chats stored before the runtime kept a name per sender have one author
 * for the whole thread, so the transcript asks here once.
 *
 * Nothing about who to name comes from the request: the sender ids are read
 * from the chat's own stored turns, and the names come only from this
 * organization's approved Slack member registry, the mapping that let those
 * people's messages into the console. Recording them is a repair of the chat
 * index, like indexing its search text on open, so any member who can read the
 * chat may trigger it and the chat keeps its place in the list.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  if (!sameOriginChatMutation(request)) return NextResponse.json({ ok: false, error: "same_origin_required" }, { status: 403 });
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return notFound(`permission_${permission}`);
    diagnostics.chat(sessionId, permission);
    const chat = await getConsoleChatSummary(orgId, sessionId);
    if (chat?.origin.channel !== "slack") return notFound("not_slack");

    const stored = await storedSlackChatSenders(orgId, sessionId);
    const known = chat.origin.senders ?? {};
    // A chat keeps at most 32 senders; name only as many as it has room for.
    const room = Math.max(0, MAX_SENDERS - Object.keys(known).length);
    const missing = new Set(stored.senderIds.filter((id) => known[id] === undefined).slice(0, room));
    const senders: Record<string, string> = {};
    if (stored.teamId !== null && missing.size > 0) {
      for (const member of await memory.listSlackMemberRegistry(orgId, stored.teamId)) {
        const name = member.displayName?.trim();
        if (member.state === "approved" && missing.has(member.slackUserId) && name) senders[member.slackUserId] = name;
      }
    }
    const recorded = Object.keys(senders).length > 0 && await recordChatSenders(orgId, sessionId, senders);
    return NextResponse.json(
      // `senderIds` is everyone the stored messages show writing, so the browser
      // can tell whether a loaded page of history holds every sender.
      { ok: true, senders: { ...senders, ...known }, recorded, senderIds: stored.senderIds, complete: stored.complete },
      { headers: { "cache-control": "no-store" } }
    );
  }, "/api/chats/[sessionId]/senders");
}
