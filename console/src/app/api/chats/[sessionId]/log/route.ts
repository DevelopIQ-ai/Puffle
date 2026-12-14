import { chatLogEntryKey, readChatLogChanges, readChatLogEntries, readChatLogSkeleton } from "@puffle/memory";
import { NextResponse } from "next/server";
import { withChatHistoryTiming } from "@/lib/server/chat-history-timing";
import { withConsoleOrg } from "@/lib/server/console";
import {
  authorizeChatLog,
  chatLogCurrentTurn,
  chatLogEntryJson,
  chatLogSkeletonJson,
  NO_STORE,
  withinByteBudget
} from "@/lib/server/chat-log-route";

const CHANGES_LIMIT = 200;
const CHANGES_BYTE_BUDGET = 512 * 1024;
const OPEN_ENTRY_LIMIT = 40;
const OPEN_BYTE_BUDGET = 256 * 1024;

/**
 * The chat's one ordered log. Without `since` it returns every entry's place
 * plus the newest bodies; with `since` it returns entries changed after that
 * change number. A log read is complete by definition.
 */
export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withChatHistoryTiming(request, timing => withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    const since = new URL(request.url).searchParams.get("since");
    if (since !== null && (!/^\d{1,16}$/.test(since) || !Number.isSafeInteger(Number(since)))) {
      return NextResponse.json({ ok: false, error: "bad_since" }, { status: 400 });
    }
    const log = await authorizeChatLog({
      request, orgId, caller, sessionId, path: "log", attachChat: permission => diagnostics.chat(sessionId, permission), timing
    });
    if (log instanceof Response) return log;
    const readScope = { ...log, includeProgress: request.headers.get("x-puffle-chat-log-progress") === "1" };
    const current = await timing.measure("history", () => chatLogCurrentTurn(log));
    // A proven current turn whose body this response does not carry is named, so the tab can load it once.
    const currentProof = current === null ? null : {
      entryKey: chatLogEntryKey(current.sessionId, current.turnId),
      sourceTurnSequence: current.sequence,
      authoritativeAt: current.at.toISOString()
    };

    if (since !== null) {
      const changes = await timing.measure("history", () => readChatLogChanges({
        ...readScope, since: Number(since), limit: CHANGES_LIMIT, byteBudget: CHANGES_BYTE_BUDGET
      }));
      return NextResponse.json({
        ok: true,
        chatKey: log.chatKey,
        headSeq: changes.headSeq,
        entries: changes.entries.map(entry => chatLogEntryJson(entry, current)),
        hasMore: changes.hasMore,
        current: currentProof
      }, { headers: NO_STORE });
    }

    const skeleton = await timing.measure("history", () => readChatLogSkeleton(readScope));
    const newest = withinByteBudget(skeleton.entries.slice(-OPEN_ENTRY_LIMIT).reverse(), OPEN_BYTE_BUDGET);
    const fetched = await timing.measure("history", () =>
      readChatLogEntries({ ...readScope, entryKeys: newest.map((entry) => entry.entryKey) }));
    // Repair can store a larger body between the two reads, so the budget is
    // applied again to what was fetched, newest first. Older bodies load later.
    const entries = withinByteBudget([...fetched].reverse(), OPEN_BYTE_BUDGET).reverse();
    return NextResponse.json({
      ok: true,
      chatKey: log.chatKey,
      headSeq: skeleton.headSeq,
      skeleton: skeleton.entries.map(chatLogSkeletonJson),
      entries: entries.map(entry => chatLogEntryJson(entry, current)),
      current: currentProof
    }, { headers: NO_STORE });
  }, "/api/chats/[sessionId]/log", (stage, duration) => timing.record(stage, duration)), "/api/chats/[sessionId]/log");
}
