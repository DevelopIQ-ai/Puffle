import { randomUUID } from "node:crypto";
import { importChatCopy, recordSessionOwner, type TerminalTurnPayload } from "@puffle/memory";
import { NextResponse } from "next/server";
import { z } from "zod";
import { loadUploadedChatAttachment, saveUploadedChatAttachment } from "../../../../../../agent/lib/chat-attachments";
import { chatImageStorageConfigured, loadChatImage, saveChatImage } from "../../../../../../agent/lib/chat-images";
import { consoleEnvironment } from "../../../../../../agent/lib/console-store";
import { getConsoleChatSummary, withConsoleOrg } from "@/lib/server/console";
import { attachedImagesInMessage } from "@/lib/chat-image-attachments";
import { CHAT_COPY_TURN_LIMIT, publishedUploadSources, readPublishedChatTurns, withPublishedChat } from "@/lib/server/published-chat";

const copyBody = z.object({ sessionId: z.string().min(1).max(128) }).strict();
/** Saved images copied with one chat; any past this read as unavailable in the copy. */
const COPY_IMAGE_LIMIT = 50;

type Artifact = Record<string, unknown>;
const record = (value: unknown): Artifact | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Artifact : undefined;

/** The call whose saved image this artifact shows, the same tools the transcript renders an image for. */
function imageCall(artifact: Artifact): string | null {
  const output = record(artifact.output);
  if (artifact.kind !== "tool" || artifact.status !== "completed" || typeof artifact.callId !== "string" || output === undefined) return null;
  if (artifact.name === "show_image") return output.imageUnavailable === true ? null : artifact.callId;
  if (artifact.name === "browser") return record(output.screenshot) === undefined ? null : artifact.callId;
  if (artifact.name === "computer") return output.action === "screenshot" ? artifact.callId : null;
  return null;
}

/** The copied payload, with every image it could not carry and every delivered file marked unavailable. */
function copiedPayload(payload: TerminalTurnPayload, copied: (callId: string) => boolean): TerminalTurnPayload {
  return {
    ...payload,
    artifacts: payload.artifacts.map((artifact) => {
      const output = record(artifact.output);
      if (output === undefined) return artifact;
      if (artifact.kind === "tool" && artifact.name === "deliver_file") return { ...artifact, output: { fileUnavailable: true } };
      const callId = imageCall(artifact);
      if (callId === null || copied(callId)) return artifact;
      if (artifact.name === "browser") {
        const { screenshot: _screenshot, ...rest } = output;
        return { ...artifact, output: rest };
      }
      return { ...artifact, output: { imageUnavailable: true } };
    })
  };
}

/**
 * Copies a published chat into the caller's workspace as a new chat they own.
 * Only the saved conversation is copied: the original's computer, files and
 * connections stay with it, and the original never learns of the copy.
 */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const parsed = copyBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid_copy" }, { status: 400 });
    const source = await withPublishedChat(parsed.data.sessionId, async (published) => {
      const [summary, history] = await Promise.all([
        getConsoleChatSummary(published.orgId, published.chat.sessionId),
        readPublishedChatTurns(published, CHAT_COPY_TURN_LIMIT)
      ]);
      if (history === null) return null;
      const images: Array<{ index: number; callId: string; bytes: Uint8Array; mediaType: string }> = [];
      if (chatImageStorageConfigured()) {
        for (const [index, turn] of history.turns.entries()) {
          for (const artifact of turn.payload.artifacts) {
            const callId = imageCall(artifact);
            if (callId === null || images.length >= COPY_IMAGE_LIMIT) continue;
            const image = await loadChatImage({
              orgId: published.orgId, environment: published.chat.environment,
              sourceSessionId: turn.sourceSessionId, turnId: turn.turnId, callId
            }).catch(() => null);
            if (image !== null) images.push({ index, callId, ...image });
          }
        }
      }
      const uploads: Array<{ id: string; bytes: Uint8Array; mediaType: string }> = [];
      if (chatImageStorageConfigured()) {
        const ids = new Set(history.turns.flatMap((turn) => turn.payload.artifacts.flatMap((artifact) =>
          artifact.kind === "user-message" && typeof artifact.text === "string"
            ? attachedImagesInMessage(artifact.text).map(({ id }) => id) : [])));
        const sourceSessionIds = ids.size === 0 ? [] : await publishedUploadSources(published);
        for (const id of ids) {
          if (images.length + uploads.length >= COPY_IMAGE_LIMIT) break;
          const upload = await loadUploadedChatAttachment({
            orgId: published.orgId, environment: published.chat.environment, sourceSessionIds, attachmentId: id
          }).catch(() => null);
          if (upload !== null) uploads.push({ id, ...upload });
        }
      }
      return { summary, history, images, uploads };
    });
    if (source === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    if (!source.history.complete) return NextResponse.json({ ok: false, error: "history_incomplete" }, { status: 409 });
    if (source.history.truncated) return NextResponse.json({ ok: false, error: "chat_too_long" }, { status: 409 });
    if (source.history.turns.length === 0) return NextResponse.json({ ok: false, error: "empty_chat" }, { status: 409 });
    const suffix = randomUUID().replaceAll("-", "");
    const chatSessionId = `copy_${suffix}`;
    const sourceSessionId = `copysrc_${suffix}`;
    await recordSessionOwner(sourceSessionId, orgId, caller.userId);
    await recordSessionOwner(chatSessionId, orgId, caller.userId, { chat: true });
    const environment = consoleEnvironment();
    const copiedImages = new Set<string>();
    for (const image of source.images) {
      const saved = await saveChatImage(
        { orgId, environment, sourceSessionId, turnId: `copy-${image.index}`, callId: image.callId },
        { bytes: image.bytes, mediaType: image.mediaType }
      ).then(() => true, () => false);
      if (saved) copiedImages.add(`${image.index}:${image.callId}`);
    }
    for (const upload of source.uploads) {
      await saveUploadedChatAttachment({
        orgId, environment, sourceSessionId, attachmentId: upload.id, bytes: upload.bytes, mediaType: upload.mediaType
      }).catch(() => undefined);
    }
    await importChatCopy({
      orgId,
      environment,
      chatSessionId,
      sourceSessionId,
      principalId: caller.userId,
      title: source.summary?.title ?? null,
      preview: source.summary?.lastMessagePreview ?? null,
      turns: source.history.turns.map((turn, index) => ({
        state: turn.state,
        terminalAt: turn.terminalAt,
        payload: copiedPayload(turn.payload, (callId) => copiedImages.has(`${index}:${callId}`))
      }))
    });
    return NextResponse.json({ ok: true, sessionId: chatSessionId });
  }, "/api/chats/copy");
}
