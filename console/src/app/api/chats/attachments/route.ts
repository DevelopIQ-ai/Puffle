import { after, NextResponse } from "next/server";
import { recognizeCachedImageText } from "../../../../../../agent/lib/cached-image-ocr";
import { measureAttachmentStage } from "../../../../../../agent/lib/file-upload-telemetry";
import { discardUnclaimedUploadedChatAttachments, saveUploadedChatAttachment } from "../../../../../../agent/lib/chat-attachments";
import { chatImageFailure, chatImageStorageConfigured } from "../../../../../../agent/lib/chat-images";
import { consoleEnvironment, registerConsoleChatDraft } from "../../../../../../agent/lib/console-store";
import { uploadedChatImages } from "../../../../../../agent/lib/uploaded-chat-images";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const DRAFT_KEY = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ATTACHMENTS = 8;

type IncomingAttachment = { readonly filename?: unknown; readonly mediaType?: unknown; readonly url?: unknown };

function attachmentMetadata(value: unknown): { filename?: string; mediaType: string; url: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const attachment = value as IncomingAttachment;
  if (typeof attachment.mediaType !== "string" || typeof attachment.url !== "string") return null;
  if (attachment.filename !== undefined && (typeof attachment.filename !== "string" || attachment.filename.length > 255)) return null;
  return {
    mediaType: attachment.mediaType,
    url: attachment.url,
    ...(typeof attachment.filename === "string" ? { filename: attachment.filename } : {})
  };
}

/** Stores browser images before an Eve send. A sandbox never owns these bytes. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (body === null || !Array.isArray(body.attachments) || body.attachments.length === 0 || body.attachments.length > MAX_ATTACHMENTS) {
      return NextResponse.json({ ok: false, error: "invalid_attachments" }, { status: 400 });
    }
    const attachments = body.attachments.map(attachmentMetadata);
    if (attachments.some((attachment) => attachment === null)) {
      return NextResponse.json({ ok: false, error: "invalid_attachments" }, { status: 400 });
    }
    const images = uploadedChatImages(attachments.map((attachment) => ({
      type: "file",
      filename: attachment!.filename,
      mediaType: attachment!.mediaType,
      url: attachment!.url
    })));
    if (images.length !== attachments.length) {
      return NextResponse.json({ ok: false, error: "invalid_attachments" }, { status: 400 });
    }
    if (!chatImageStorageConfigured()) {
      return NextResponse.json({ ok: false, error: "image_storage_unavailable" }, { status: 503 });
    }
    let sourceSessionId: string;
    if (typeof body.sessionId === "string" && SESSION_ID.test(body.sessionId)) {
      const permission = await chatPermission(orgId, caller, body.sessionId);
      if (permission !== "owner") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
      sourceSessionId = body.sessionId;
      diagnostics.chat(sourceSessionId, permission);
    } else if (typeof body.draftKey === "string" && DRAFT_KEY.test(body.draftKey)) {
      const draft = await registerConsoleChatDraft(orgId, caller.userId, body.draftKey);
      if (draft === null || draft.state === "rejected" || draft.state === "expired") {
        return NextResponse.json({ ok: false, error: "draft_unavailable" }, { status: 409 });
      }
      sourceSessionId = draft.sessionId ?? body.draftKey;
      if (typeof draft.sessionId === "string") diagnostics.chat(draft.sessionId, "owner");
    } else {
      return NextResponse.json({ ok: false, error: "invalid_chat" }, { status: 400 });
    }
    try {
      for (const image of images) {
        await measureAttachmentStage({ orgId, sessionId: sourceSessionId, attachmentId: image.callId, stage: "image_save", bytes: image.bytes.byteLength }, () => saveUploadedChatAttachment({
          orgId,
          environment: consoleEnvironment(),
          sourceSessionId,
          attachmentId: image.callId,
          bytes: image.bytes,
          mediaType: image.mediaType
        }));
      }
    } catch (cause) {
      console.warn("chat attachment save failed", { orgId, sourceSessionId, ...chatImageFailure(cause) });
      return NextResponse.json({ ok: false, error: "image_storage_unavailable" }, { status: 503 });
    }
    // Extend the function lifetime without delaying the upload response or Eve send.
    after(async () => {
      try {
        await withConsoleOrg(async (currentOrgId, currentCaller) => {
          if (currentOrgId !== orgId || currentCaller.userId !== caller.userId) return new Response(null, { status: 403 });
          if (typeof body.sessionId === "string" && await chatPermission(currentOrgId, currentCaller, body.sessionId) !== "owner") {
            return new Response(null, { status: 403 });
          }
          await Promise.allSettled(images.map((image) => recognizeCachedImageText({
            orgId: currentOrgId, environment: consoleEnvironment(), bytes: image.bytes, sessionId: sourceSessionId
          })));
          return new Response(null, { status: 204 });
        }, "/api/chats/attachments");
      } catch {
        // chat_image retries recognition if this optional warmup was interrupted.
        console.warn("chat image OCR warmup deferred", { orgId, sourceSessionId });
      }
    });
    return NextResponse.json({
      ok: true,
      images: images.map((image, index) => ({
        id: image.callId,
        mediaType: image.mediaType,
        ...(attachments[index]?.filename === undefined ? {} : { filename: attachments[index].filename })
      }))
    });
  }, "/api/chats/attachments");
}

/** A failed first-send batch can discard only its own unclaimed draft images. */
export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (typeof body?.draftKey !== "string" || !DRAFT_KEY.test(body.draftKey)) {
      return NextResponse.json({ ok: false, error: "invalid_chat" }, { status: 400 });
    }
    try {
      const removed = await discardUnclaimedUploadedChatAttachments({
        orgId, environment: consoleEnvironment(), draftKey: body.draftKey, principalId: caller.userId
      });
      return removed
        ? NextResponse.json({ ok: true })
        : NextResponse.json({ ok: false, error: "draft_unavailable" }, { status: 409 });
    } catch (cause) {
      console.warn("chat attachment cleanup failed", { orgId, ...chatImageFailure(cause) });
      return NextResponse.json({ ok: false, error: "image_storage_unavailable" }, { status: 503 });
    }
  }, "/api/chats/attachments");
}
