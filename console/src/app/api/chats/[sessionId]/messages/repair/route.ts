import {
  getStoredTerminalTranscriptCompleteness,
  settleTurnFromSavedProgress,
  TERMINAL_TURN_PROJECTION_VERSION,
  type SavedProgressSettlement
} from "@puffle/memory";
import { NextResponse } from "next/server";
import {
  chatPermission,
  continuedChatId,
  getReadableChatLineage,
  withConsoleOrg
} from "@/lib/server/console";
import { queueConsoleChatTrace } from "@/lib/server/chat-trace";
import { repairTranscriptProjectionGap, type TranscriptProjectionRepairOutcome } from "@/lib/server/transcript-projection-repair";
import { transcriptRepairDiagnostics } from "@/lib/server/transcript-repair-diagnostics";
import { incidentErrorDetail } from "../../../../../../../../agent/lib/incident-classification";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
/**
 * How long after a run ends its turn may still be waiting on the runtime's
 * own ending before the turn is ended from its saved progress instead.
 */
const SAVED_PROGRESS_GRACE_MS = 60_000;

/** Starts at most one verified, bounded repair slice without delaying saved-history reads. */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none") return notFound();
    if (permission !== "unclaimed") diagnostics.chat(sessionId, permission);
    const chat = await getReadableChatLineage(orgId, caller, sessionId);
    // Ownership and the chat row land on detached writes after the send accepts,
    // so a repair poll can arrive before either exists. That is the same gap a
    // rebuild is for, not a missing chat: answer like an unfinished rebuild and
    // let the client poll until the writes catch up.
    if (permission === "unclaimed") return rebuilding();
    if (chat === null || chat.sessionId !== sessionId) {
      // A retired session's repair poll follows the chat to its continuation,
      // the same address resolution the history read applies.
      const continuation = await continuedChatId(orgId, sessionId);
      if (continuation !== null) {
        return NextResponse.redirect(
          new URL(`/api/chats/${encodeURIComponent(continuation)}/messages/repair`, request.url),
          { status: 308, headers: { "cache-control": "no-store" } }
        );
      }
      return chat === null ? rebuilding() : notFound();
    }
    if (chat.environment === null) {
      return NextResponse.json({ ok: false, error: "environment_unresolved" }, { status: 409 });
    }
    const repairDiagnostics = transcriptRepairDiagnostics(sessionId);
    let started = performance.now();
    const completeness = await getStoredTerminalTranscriptCompleteness({
      orgId,
      environment: chat.environment,
      chatSessionId: chat.sessionId,
      sourceSessionIds: [...chat.priorSessionIds, chat.sessionId].reverse(),
      projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
      requireCurrentAuthority: true
    });
    repairDiagnostics?.record({ phase: "authority_before", outcome: "succeeded", durationMs: performance.now() - started,
      complete: completeness.complete });
    if (completeness.revoked) return notFound();
    if (completeness.complete || completeness.rebuildSourceSessionId === null) {
      return NextResponse.json({ ok: true, state: "ready" }, { headers: { "cache-control": "no-store" } });
    }
    // A run that ended without a saved ending is finished from the progress
    // the runtime saved while it ran. Eve's stream is slow to read on a long
    // session and can be unreadable, so the chat must not depend on it.
    let savedProgress: SavedProgressSettlement = "none";
    if (completeness.rebuildSourceSessionId === chat.sessionId) {
      started = performance.now();
      try {
        savedProgress = await settleTurnFromSavedProgress({
          orgId,
          environment: chat.environment,
          chatSessionId: chat.sessionId,
          projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
          graceMs: SAVED_PROGRESS_GRACE_MS
        });
        repairDiagnostics?.record({ phase: "saved_progress", outcome: "succeeded", durationMs: performance.now() - started });
      } catch {
        repairDiagnostics?.record({ phase: "saved_progress", outcome: "failed", durationMs: performance.now() - started });
      }
      if (savedProgress === "settled") return ready();
    }
    try {
      const repair = await repairTranscriptProjectionGap({
        orgId,
        environment: chat.environment,
        chatSessionId: chat.sessionId,
        sourceSessionId: completeness.rebuildSourceSessionId,
        request,
        diagnostics: repairDiagnostics
      });
      // The current turn already has its ending. Rereading Eve would only
      // confirm it, so a reread that cannot run now does not fail the chat.
      if (repair.state === "unavailable" && savedProgress === "present") return ready();
      if (repair.state === "unavailable") {
        diagnostics.error({ code: repair.reason === "cooldown" ? "repair_cooling_down" : "repair_connection_unavailable" });
        return NextResponse.json({ ok: false, state: "retryable_failure", error: "history_repair_unavailable" }, {
          status: 503,
          headers: { "cache-control": "no-store" }
        });
      }
      traceRepairAnomalies({ orgId, userId: caller.userId, clerkOrgId: caller.clerkOrgId, sessionId }, repair);
      if (repair.state === "failed") {
        return NextResponse.json({ ok: false, state: "failed", error: "history_unrecoverable" }, {
          status: 410,
          headers: { "cache-control": "no-store" }
        });
      }
      started = performance.now();
      const refreshed = repair.ready ? await getStoredTerminalTranscriptCompleteness({
        orgId,
        environment: chat.environment,
        chatSessionId: chat.sessionId,
        sourceSessionIds: [...chat.priorSessionIds, chat.sessionId].reverse(),
        projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
        requireCurrentAuthority: true
      }) : null;
      if (refreshed !== null) repairDiagnostics?.record({ phase: "authority_after", outcome: "succeeded",
        durationMs: performance.now() - started, complete: refreshed.complete });
      if (refreshed?.revoked) return notFound();
      if (repair.ready && refreshed?.complete) {
        return NextResponse.json({
          ok: true,
          state: "ready",
          ...(repair.contentRevision === null ? {} : { contentRevision: repair.contentRevision })
        }, { headers: { "cache-control": "no-store" } });
      }
      const repairProgress = repair.repairProgress
        ?? (repair.nextEventIndex === null ? null : `${completeness.rebuildSourceSessionId}:${repair.nextEventIndex}`);
      return NextResponse.json({
        ok: true,
        state: "rebuilding",
        ...(repairProgress === null ? {} : { repairProgress }),
        ...(repair.contentRevision == null ? {} : { contentRevision: repair.contentRevision }),
        ...(repair.active ? { repairActive: true } : {})
      }, {
        status: 202,
        headers: {
          "cache-control": "no-store",
          ...(repair.active ? { "retry-after": "2" } : {})
        }
      });
    } catch (error) {
      if (savedProgress === "present") {
        console.warn("chat history reread failed after the current turn was saved", {
          cause: error instanceof Error ? error.name : "unknown"
        });
        return ready();
      }
      diagnostics.error(incidentErrorDetail(error) ?? { code: "history_repair_failed" });
      return NextResponse.json({ ok: false, error: "history_repair_failed" }, {
        status: 503,
        headers: { "cache-control": "no-store" }
      });
    }
  }, "/api/chats/[sessionId]/messages/repair");
}

function ready(): NextResponse {
  return NextResponse.json({ ok: true, state: "ready" }, { headers: { "cache-control": "no-store" } });
}

/**
 * Repair keeps going past two known Eve inconsistencies instead of failing the
 * chat. Each one still reaches PostHog as an anomaly so it stays visible.
 */
function traceRepairAnomalies(
  scope: Parameters<typeof queueConsoleChatTrace>[0],
  repair: TranscriptProjectionRepairOutcome
): void {
  if (repair.state !== "attempted") return;
  for (const anomalies of repair.anomalies ?? []) {
    for (const ending of anomalies.ignoredEndings.slice(0, 10)) {
      queueConsoleChatTrace(scope, { phase: "anomaly", reason: "second_ending", turn_id: ending.turnId,
        status: ending.kept, event_type: `turn.${ending.ignored}`, recorded_at_ms: Date.now() });
    }
    const stale = anomalies.staleCoverage;
    if (stale !== undefined) {
      queueConsoleChatTrace(scope, { phase: "anomaly", reason: "stale_coverage", before_count: stale.previousCount,
        after_count: stale.count, source_end_index: stale.sourceEndIndex, recorded_at_ms: Date.now() });
    }
  }
}

function notFound() {
  return NextResponse.json({ ok: false, error: "not_found" }, {
    status: 404,
    headers: { "cache-control": "no-store" }
  });
}

function rebuilding() {
  return NextResponse.json({ ok: true, state: "rebuilding" }, {
    status: 202,
    headers: { "cache-control": "no-store" }
  });
}
