import { NextResponse } from "next/server";
import { getConsoleChatSummary } from "@/lib/server/console";
import { namespacedTurnId } from "@/lib/server/chat-turn-id";
import { readPublishedChatTurns, withPublishedChat } from "@/lib/server/published-chat";

const PUBLIC_HEADERS = { "cache-control": "no-store", "x-robots-tag": "noindex" };

/** A chat its owner published, read-only, for anyone with the link. Nothing else is reachable here. */
export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params;
  const chat = await withPublishedChat(sessionId, async (published) => {
    const [summary, history] = await Promise.all([
      getConsoleChatSummary(published.orgId, published.chat.sessionId),
      readPublishedChatTurns(published)
    ]);
    if (history === null) return null;
    return {
      sessionId,
      title: summary?.title ?? null,
      complete: history.complete,
      truncated: history.truncated,
      turns: history.turns.map((turn) => ({
        id: namespacedTurnId(turn.sourceSessionId, turn.turnId),
        sourceSessionId: turn.sourceSessionId,
        turnId: turn.turnId,
        turnSequence: turn.turnSequence,
        ...(turn.sourceTurnSequence === undefined ? {} : { sourceTurnSequence: turn.sourceTurnSequence }),
        state: turn.state,
        terminalAt: turn.terminalAt?.toISOString() ?? null,
        payload: turn.payload,
        payloadBytes: turn.payloadBytes
      }))
    };
  });
  if (chat === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404, headers: PUBLIC_HEADERS });
  return NextResponse.json({ ok: true, chat }, { headers: PUBLIC_HEADERS });
}
