import {
  readStoredTerminalTranscriptTurnPage,
  TERMINAL_TURN_PROJECTION_VERSION
} from "@puffle/memory";
import { NextResponse } from "next/server";
import {
  chatPermission,
  continuedChatId,
  getReadableChatLineage,
  withConsoleOrg
} from "@/lib/server/console";
import {
  decodeChatMessageCursor,
  encodeChatMessageCursor,
  type ChatMessageCursorBinding
} from "@/lib/server/chat-message-cursor";
import { repairTranscriptProjectionGap } from "@/lib/server/transcript-projection-repair";
import { incidentErrorDetail } from "../../../../../../../agent/lib/incident-classification";
import { withChatHistoryTiming } from "@/lib/server/chat-history-timing";
import { queueConsoleChatTrace } from "@/lib/server/chat-trace";
import { namespacedTurnId } from "@/lib/server/chat-turn-id";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const DEFAULT_PAGE_TURNS = 20;
const MAX_PAGE_TURNS = 100;
const PAGE_BYTE_BUDGET = 256 * 1024;

const notFound = (reason: string) => {
  console.warn("chat history unavailable", { reason });
  return NextResponse.json({ ok: false, error: "not_found" }, {
    status: 404,
    headers: { "cache-control": "no-store" }
  });
};

/** Returns authenticated saved history without waiting for derived repair work. */
export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withChatHistoryTiming(request, timing => withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }

    const permission = await timing.measure("permission", () => chatPermission(orgId, caller, sessionId));
    if (permission === "none" || permission === "unclaimed") return notFound(`permission_${permission}`);
    timing.enable();
    diagnostics.chat(sessionId, permission);
    const chat = await timing.measure("lineage", () => getReadableChatLineage(orgId, caller, sessionId));
    if (chat === null || chat.sessionId !== sessionId) {
      // A retired session id keeps working as an address: the rollover that
      // deleted its row recorded it in the continuation's lineage, so history
      // follows the chat to the session it lives on now.
      const continuation = await continuedChatId(orgId, sessionId);
      if (continuation !== null) {
        return NextResponse.redirect(
          new URL(`/api/chats/${encodeURIComponent(continuation)}/messages${new URL(request.url).search}`, request.url),
          { status: 308, headers: { "cache-control": "no-store" } }
        );
      }
      return notFound("lineage_unavailable");
    }
    if (chat.environment === null) {
      return NextResponse.json({ ok: false, error: "environment_unresolved" }, {
        status: 409,
        headers: { "cache-control": "no-store" }
      });
    }
    const environment = chat.environment;

    const url = new URL(request.url);
    const scope = url.searchParams.get("scope");
    if (scope !== null && scope !== "agent-exchanges") {
      return NextResponse.json({ ok: false, error: "bad_scope" }, { status: 400 });
    }
    // Eve supplies native model context separately. Read saved agent exchanges
    // here without paging through native tool results first.
    const lineage = [...chat.priorSessionIds, chat.sessionId];

    const binding: ChatMessageCursorBinding = {
      orgId,
      chatSessionId: chat.sessionId,
      environment,
      projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
      lineage,
      scope: scope ?? undefined
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : decodeChatMessageCursor(cursorValue, binding);
    if (cursorValue !== null && cursor === null) return notFound("cursor_invalid");

    const limit = pageLimit(url.searchParams.get("limit"));
    if (limit === null) {
      return NextResponse.json({ ok: false, error: "bad_limit" }, { status: 400 });
    }
    const readPage = () => timing.measure("history", () => readStoredTerminalTranscriptTurnPage({
      orgId,
      environment,
      chatSessionId: chat.sessionId,
      sourceSessionIds: [...lineage].reverse(),
      projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
      cursor,
      limit,
      byteBudget: PAGE_BYTE_BUDGET,
      agentExchangesOnly: scope === "agent-exchanges",
      requireCurrentAuthority: true
    }));
    const startedAt = Date.now();
    const traceScope = { orgId, userId: caller.userId, clerkOrgId: caller.clerkOrgId, sessionId };
    const traceHistory = (record: Parameters<typeof queueConsoleChatTrace>[1]) => queueConsoleChatTrace(traceScope, {
      ...record, history_request_id: timing.requestId, recorded_at_ms: Date.now(), duration_ms: Date.now() - startedAt
    });
    traceHistory({ phase: "history", status: "started", reason: cursor === null ? "refresh" : "pagination" });
    let page: Awaited<ReturnType<typeof readPage>>;
    try { page = await readPage(); }
    catch (cause) { traceHistory({ phase: "history", status: "failed" }); throw cause; }
    traceHistory({ phase: "history", status: page.complete ? "ready" : "partial", history_complete: page.complete, has_more: page.hasMore,
      projection_version: TERMINAL_TURN_PROJECTION_VERSION, message_count: page.turns.length,
      turn_ids: page.turns.slice(-40).map(turn => namespacedTurnId(turn.sourceSessionId, turn.turnId)),
      truncated: page.turns.length > 40 });
    // Every authorized history read can now be joined, even without a sidebar-open attempt.
    // withChatHistoryTiming also sets this header on instrumented reads.
    if (page.revoked) return notFound("projection_revoked");
    if (!supportsPartialHistory(request) && !page.complete && page.rebuildSourceSessionId !== null) {
      try {
        const repair = await repairTranscriptProjectionGap({
          orgId,
          environment,
          chatSessionId: chat.sessionId,
          sourceSessionId: page.rebuildSourceSessionId,
          request
        });
        if (repair.state === "unavailable") {
          diagnostics.error({ code: repair.reason === "cooldown" ? "repair_cooling_down" : "repair_connection_unavailable" });
          return legacyRepairFailure();
        }
        if (repair.state === "failed") {
          return NextResponse.json({ ok: false, state: "failed", error: "history_unrecoverable" }, {
            status: 410,
            headers: { "cache-control": "no-store" }
          });
        }
        const refreshed = await readPage();
        if (refreshed.revoked) return notFound("projection_revoked");
        if (!refreshed.complete) {
          return NextResponse.json({
            ok: true,
            state: "rebuilding",
            ...(repair.nextEventIndex === null ? {} : { repairProgress: `${page.rebuildSourceSessionId}:${repair.nextEventIndex}` }),
            ...(repair.active ? { repairActive: true } : {}),
            turns: [],
            hasMore: true,
            nextCursor: cursorValue
          }, {
            status: 202,
            headers: {
              "cache-control": "no-store",
              ...(repair.active ? { "retry-after": "2" } : {})
            }
          });
        }
      } catch (error) {
        diagnostics.error(incidentErrorDetail(error) ?? { code: "history_repair_failed" });
        return legacyRepairFailure();
      }
    }

    const nextCursor = page.hasMore && page.nextPosition !== null
      ? encodeChatMessageCursor(binding, page.nextPosition)
      : null;
    const response = NextResponse.json({
      ok: true,
      state: page.complete ? "ready" : "partial",
      complete: page.complete,
      ...(page.complete || page.rebuildSourceSessionId === null
        ? {}
        : { repairSourceSessionId: page.rebuildSourceSessionId }),
      turns: [...page.turns].reverse().map((turn) => ({
        id: namespacedTurnId(turn.sourceSessionId, turn.turnId),
        sourceSessionId: turn.sourceSessionId,
        turnId: turn.turnId,
        turnSequence: turn.turnSequence,
        ...(turn.sourceTurnSequence === undefined ? {} : { sourceTurnSequence: turn.sourceTurnSequence }),
        state: turn.state,
        terminalAt: turn.terminalAt?.toISOString() ?? null,
        ...(turn.authoritativeAt === undefined ? {} : { authoritativeAt: turn.authoritativeAt.toISOString() }),
        payload: turn.payload,
        payloadBytes: turn.payloadBytes
      })),
      hasMore: page.hasMore,
      nextCursor
    }, { headers: { "cache-control": "private, no-store" } });
    response.headers.set("x-puffle-history-request-id", timing.requestId);
    return response;
  }, "/api/chats/[sessionId]/messages", (stage, duration) => timing.record(stage, duration)));
}

function supportsPartialHistory(request: Request): boolean {
  return request.headers.get("accept")?.includes("puffle-history=partial-v1") === true;
}

function legacyRepairFailure() {
  return NextResponse.json({ ok: false, error: "history_repair_failed" }, {
    status: 503,
    headers: { "cache-control": "no-store" }
  });
}

function pageLimit(value: string | null): number | null {
  if (value === null) return DEFAULT_PAGE_TURNS;
  if (!/^\d+$/.test(value)) return null;
  const requested = Number(value);
  if (!Number.isSafeInteger(requested) || requested < 1) return null;
  return Math.min(requested, MAX_PAGE_TURNS);
}
