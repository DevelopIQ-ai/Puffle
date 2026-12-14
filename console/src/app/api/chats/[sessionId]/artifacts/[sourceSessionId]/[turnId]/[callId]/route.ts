import { chatArtifactFailure, chatArtifactStorageConfigured, loadChatArtifact } from "../../../../../../../../../../agent/lib/chat-artifacts";
import { chatPermission, getReadableChatLineage, withConsoleOrg } from "@/lib/server/console";

const ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const notFound = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
const unavailable = () => new Response(null, { status: 503, headers: { "cache-control": "no-store" } });

function attachmentResponse(artifact: { body: Uint8Array; filename: string; mediaType: string }): Response {
  const filename = artifact.filename.replace(/["\\\r\n]/g, "_");
  return new Response(artifact.body as BodyInit, {
    headers: {
      "cache-control": "private, no-store",
      "content-disposition": `attachment; filename="${filename}"`,
      "content-length": String(artifact.body.byteLength),
      "content-type": artifact.mediaType,
      "x-content-type-options": "nosniff"
    }
  });
}

/** Serves one delivered file only to a member who can read its chat. */
export async function GET(_request: Request, { params }: {
  params: Promise<{ sessionId: string; sourceSessionId: string; turnId: string; callId: string }>;
}) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId, sourceSessionId, turnId, callId } = await params;
    if (![sessionId, sourceSessionId, turnId, callId].every((value) => ID.test(value))) return notFound();
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return notFound();
    diagnostics.chat(sessionId, permission);
    const chat = await getReadableChatLineage(orgId, caller, sessionId);
    if (chat === null || chat.environment === null || ![...chat.priorSessionIds, chat.sessionId].includes(sourceSessionId)) return notFound();
    if (!chatArtifactStorageConfigured()) return unavailable();
    const identity = { orgId, environment: chat.environment, sourceSessionId, turnId, callId };
    try {
      const artifact = await loadChatArtifact(identity);
      return artifact === null ? notFound() : attachmentResponse(artifact);
    } catch (cause) {
      console.warn("chat artifact read failed", { ...identity, ...chatArtifactFailure(cause) });
      return unavailable();
    }
  }, "/api/chats/[sessionId]/artifacts/[sourceSessionId]/[turnId]/[callId]");
}
