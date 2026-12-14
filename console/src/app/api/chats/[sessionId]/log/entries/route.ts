import { readChatLogEntries } from "@puffle/memory";
import { NextResponse } from "next/server";
import { withChatHistoryTiming } from "@/lib/server/chat-history-timing";
import { withConsoleOrg } from "@/lib/server/console";
import { authorizeChatLog, chatLogCurrentTurn, chatLogEntryJson, NO_STORE, withinByteBudget } from "@/lib/server/chat-log-route";

const MAX_KEYS = 100;
const MAX_KEY_LENGTH = 512;
const BYTE_BUDGET = 512 * 1024;

/** Bodies for named entries of this chat's log. Keys outside the log are simply absent. */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withChatHistoryTiming(request, timing => withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    let body: unknown;
    try { body = await request.json(); } catch { body = null; }
    const keys = (body as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_KEYS
      || !keys.every((key) => typeof key === "string" && key.length > 0 && key.length <= MAX_KEY_LENGTH)) {
      return NextResponse.json({ ok: false, error: "bad_keys" }, { status: 400 });
    }
    const log = await authorizeChatLog({
      request, orgId, caller, sessionId, path: "log/entries", attachChat: permission => diagnostics.chat(sessionId, permission), timing
    });
    if (log instanceof Response) return log;
    const current = await timing.measure("history", () => chatLogCurrentTurn(log));
    const entries = await timing.measure("history", () => readChatLogEntries({ ...log, entryKeys: keys as string[],
      includeProgress: request.headers.get("x-puffle-chat-log-progress") === "1" }));
    return NextResponse.json({ ok: true, entries: withinByteBudget(entries, BYTE_BUDGET).map(entry => chatLogEntryJson(entry, current)) },
      { headers: NO_STORE });
  }, "/api/chats/[sessionId]/log/entries", (stage, duration) => timing.record(stage, duration)),
  "/api/chats/[sessionId]/log/entries");
}
