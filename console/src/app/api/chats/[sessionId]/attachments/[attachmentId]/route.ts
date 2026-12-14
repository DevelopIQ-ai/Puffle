import { loadUploadedChatAttachment } from "../../../../../../../../agent/lib/chat-attachments";
import { chatImageFailure, chatImageStorageConfigured } from "../../../../../../../../agent/lib/chat-images";
import { getConsoleChatDraftSession } from "../../../../../../../../agent/lib/console-store";
import {
  chatPermission,
  getConsoleChatSummary,
  getReadableChatLineage,
  withConsoleOrg,
  type ConsoleCaller,
  type ConsoleIncidentDiagnostics
} from "@/lib/server/console";

const ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const ATTACHMENT_ID = /^upload:[a-f0-9]{64}$/;
const RESOLVE_RETRY_DELAYS_MS = [150, 300, 600, 1_200, 2_000, 2_500, 2_500, 2_500] as const;

const notFound = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
const unavailable = () => new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
const wait = (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs));

type AttachmentRead =
  | { readonly state: "ready"; readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly state: "pending" }
  | { readonly state: "refused" }
  | { readonly state: "error" };

/**
 * Everything this route needs can still be landing when the browser asks for
 * it: a rolled-over chat's owner claim, index row and lineage are written by
 * detached runtime writes that arrive after the send answer itself. Anything
 * short of proof that the session belongs to another org counts as pending and
 * earns another look instead of a refusal that sticks.
 */
async function readUploadedAttachment(
  orgId: string,
  caller: ConsoleCaller,
  sessionId: string,
  attachmentId: string,
  diagnostics: ConsoleIncidentDiagnostics
): Promise<AttachmentRead> {
  const permission = await chatPermission(orgId, caller, sessionId);
  if (permission === "none") {
    console.warn("chat attachment refused", { reason: "permission_none", orgId, sessionId });
    return { state: "refused" };
  }
  if (permission === "unclaimed") return { state: "pending" };
  diagnostics.chat(sessionId, permission);
  // Storage that is not configured can never hold the upload; no poll will
  // change that answer, so stop rather than making the browser wait it out.
  if (!chatImageStorageConfigured()) {
    console.warn("chat attachment refused", { reason: "storage_unconfigured", orgId, sessionId });
    return { state: "refused" };
  }
  const [chat, summary] = await Promise.all([
    getReadableChatLineage(orgId, caller, sessionId),
    getConsoleChatSummary(orgId, sessionId)
  ]);
  if (chat === null || chat.environment === null || summary === null) return { state: "pending" };
  // The draft key on the row covers uploads written before a session claimed
  // the draft, but a late or stolen draft claim can re-key those rows onto the
  // claiming session instead. Searching that session keeps the upload readable
  // even while the chat's own lineage has not linked its prior session yet.
  const draftSessionId = summary.draftKey === undefined ? null : await getConsoleChatDraftSession(orgId, summary.draftKey);
  const sourceSessionIds = [
    ...chat.priorSessionIds,
    chat.sessionId,
    ...(summary.draftKey === undefined ? [] : [summary.draftKey]),
    ...(draftSessionId === null || draftSessionId === chat.sessionId ? [] : [draftSessionId])
  ];
  try {
    const image = await loadUploadedChatAttachment({
      orgId,
      environment: chat.environment,
      sourceSessionIds,
      attachmentId
    });
    return image === null
      ? { state: "pending" }
      : { state: "ready", bytes: image.bytes, mediaType: image.mediaType };
  } catch (cause) {
    console.warn("chat attachment read failed", { orgId, sessionId, attachmentId, ...chatImageFailure(cause) });
    return { state: "error" };
  }
}

/** Serves a durable user upload after proving the current chat owns its lineage. */
export async function GET(_request: Request, { params }: {
  params: Promise<{ sessionId: string; attachmentId: string }>;
}) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId, attachmentId } = await params;
    if (!ID.test(sessionId) || !ATTACHMENT_ID.test(attachmentId)) return notFound();
    let read = await readUploadedAttachment(orgId, caller, sessionId, attachmentId, diagnostics);
    for (const delay of RESOLVE_RETRY_DELAYS_MS) {
      if (read.state !== "pending") break;
      await wait(delay);
      read = await readUploadedAttachment(orgId, caller, sessionId, attachmentId, diagnostics);
    }
    if (read.state === "ready") {
      return new Response(read.bytes as BodyInit, {
        headers: {
          "cache-control": "private, no-store",
          "content-length": String(read.bytes.byteLength),
          "content-type": read.mediaType,
          "x-content-type-options": "nosniff"
        }
      });
    }
    if (read.state !== "error") return notFound();
    return unavailable();
  }, "/api/chats/[sessionId]/attachments/[attachmentId]");
}
