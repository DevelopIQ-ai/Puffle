import { getTerminalTranscriptTurn, TERMINAL_TURN_PROJECTION_VERSION } from "@puffle/memory";
import { chatImageFailure, chatImageStorageConfigured, loadChatImage, saveChatImage } from "../../../../../../../../../../agent/lib/chat-images";
import { EveHttpTranscriptEventSource } from "../../../../../../../../../../agent/lib/transcript-turn-backfill";
import { incidentErrorDetail } from "../../../../../../../../../../agent/lib/incident-classification";
import { chatPermission, getReadableChatLineage, withConsoleOrg } from "@/lib/server/console";
import {
  repairTranscriptProjectionGap,
  transcriptProjectionRepairConnection
} from "@/lib/server/transcript-projection-repair";
import { readTranscriptImage } from "@/lib/server/transcript-media";

const ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const notFound = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
const unavailable = () => new Response(null, { status: 503, headers: { "cache-control": "no-store" } });

function imageResponse(image: { bytes: Uint8Array; mediaType: string }): Response {
  return new Response(image.bytes as BodyInit, {
    headers: {
      "cache-control": "private, no-store",
      "content-length": String(image.bytes.byteLength),
      "content-type": image.mediaType,
      "x-content-type-options": "nosniff"
    }
  });
}

/** Serves a private image after verifying the chat lineage, with legacy replay during migration. */
export async function GET(request: Request, { params }: {
  params: Promise<{ sessionId: string; sourceSessionId: string; turnId: string; callId: string }>;
}) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId, sourceSessionId, turnId, callId } = await params;
    if (![sessionId, sourceSessionId, turnId, callId].every((value) => ID.test(value))) return notFound();
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return notFound();
    diagnostics.chat(sessionId, permission);
    const chat = await getReadableChatLineage(orgId, caller, sessionId);
    if (chat === null || chat.environment === null || chat.sessionId !== sessionId) return notFound();
    if (![...chat.priorSessionIds, chat.sessionId].includes(sourceSessionId)) return notFound();
    const environment = chat.environment;
    const identity = { orgId, environment, sourceSessionId, turnId, callId };
    if (chatImageStorageConfigured()) {
      try {
        const stored = await loadChatImage(identity);
        if (stored !== null) return imageResponse(stored);
      } catch (cause) {
        console.warn("chat image read failed", { ...identity, ...chatImageFailure(cause) });
        diagnostics.error(incidentErrorDetail(cause) ?? { code: "chat_image_read_failed" });
        return unavailable();
      }
    }
    const readTurn = () => getTerminalTranscriptTurn({
      orgId,
      environment,
      sourceSessionId,
      turnId,
      projectionVersion: TERMINAL_TURN_PROJECTION_VERSION
    });
    let turn = await readTurn();
    if (turn === null) return notFound();
    if (turn.sourceStartIndex === null || turn.sourceEndIndex === null) {
      try {
        const repair = await repairTranscriptProjectionGap({
          orgId,
          environment,
          chatSessionId: chat.sessionId,
          sourceSessionId,
          request
        });
        if (repair.state === "unavailable") {
          diagnostics.error({ code: repair.reason === "cooldown" ? "repair_cooling_down" : "repair_connection_unavailable" });
          return unavailable();
        }
        turn = await readTurn();
      } catch (cause) {
        diagnostics.error(incidentErrorDetail(cause) ?? { code: "history_repair_failed" });
        return unavailable();
      }
      if (turn === null) {
        diagnostics.error({ code: "transcript_turn_missing_after_repair" });
        return unavailable();
      }
    }
    if (turn.sourceStartIndex === null || turn.sourceEndIndex === null) {
      diagnostics.error({ code: "transcript_turn_range_missing" });
      return unavailable();
    }
    let image;
    try {
      const connection = await transcriptProjectionRepairConnection(process.env, request);
      if (connection === null) {
        diagnostics.error({ code: "repair_connection_unavailable" });
        return unavailable();
      }
      image = await readTranscriptImage({
        source: new EveHttpTranscriptEventSource({ host: connection.host, bearer: connection.bearer, orgId }),
        sourceSessionId,
        sourceStartIndex: turn.sourceStartIndex,
        sourceEndIndex: turn.sourceEndIndex,
        turnId,
        callId
      });
    } catch (cause) {
      diagnostics.error(incidentErrorDetail(cause) ?? { code: "transcript_image_read_failed" });
      return unavailable();
    }
    if (image === null) return notFound();
    if (chatImageStorageConfigured()) {
      try {
        await saveChatImage(identity, image);
      } catch (cause) {
        // The canonical bytes are still valid. A later read or the operator
        // backfill can retry publishing the durable reference.
        console.warn("historical image persistence deferred", { ...identity, ...chatImageFailure(cause) });
      }
    }
    return imageResponse(image);
  }, "/api/chats/[sessionId]/media/[sourceSessionId]/[turnId]/[callId]");
}
