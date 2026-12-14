import { NextResponse } from "next/server";
import { chatImageFailure, chatImageStorageConfigured } from "../../../../../../agent/lib/chat-images";
import { chatFileUploadStagingId, deleteUploadedChatFileChunks, parseChatFileChunk, saveUploadedChatFileChunk, UPLOADED_CHAT_FILE_ID, verifyUploadedChatFileChunks, type StoredChatFile } from "../../../../../../agent/lib/chat-files";
import { consoleEnvironment, registerConsoleChatDraft } from "../../../../../../agent/lib/console-store";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const DRAFT_KEY = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function uploadedFiles(value: unknown): StoredChatFile[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return null;
  const files: StoredChatFile[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const file = item as Record<string, unknown>;
    if (typeof file.id !== "string" || !UPLOADED_CHAT_FILE_ID.test(file.id)
      || file.mediaType !== "application/pdf" || !Number.isSafeInteger(file.bytes)
      || !Number.isSafeInteger(file.chunks)
      || (file.filename !== undefined && (typeof file.filename !== "string" || file.filename.length > 255))) return null;
    files.push(file as unknown as StoredChatFile);
  }
  return files;
}

/** Stores one PDF chunk per request so the edge never receives the full file. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    if (Number(request.headers.get("content-length")) > 1_500_000) {
      return NextResponse.json({ ok: false, error: "invalid_chunk" }, { status: 413 });
    }
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const chunk = parseChatFileChunk(body);
    if (chunk === null) return NextResponse.json({ ok: false, error: "invalid_chunk" }, { status: 400 });
    if (!chatImageStorageConfigured()) {
      return NextResponse.json({ ok: false, error: "file_storage_unavailable" }, { status: 503 });
    }
    let sourceSessionId: string;
    if (typeof body?.sessionId === "string" && SESSION_ID.test(body.sessionId)) {
      const permission = await chatPermission(orgId, caller, body.sessionId);
      if (permission !== "owner") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
      sourceSessionId = body.sessionId;
      diagnostics.chat(sourceSessionId, permission);
    } else if (typeof body?.draftKey === "string" && DRAFT_KEY.test(body.draftKey)) {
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
      await saveUploadedChatFileChunk({
        orgId, environment: consoleEnvironment(), sourceSessionId: chatFileUploadStagingId(caller.userId, chunk.file.id),
        file: chunk.file, index: chunk.index, data: chunk.data
      });
    } catch (cause) {
      console.warn("chat file chunk save failed", { orgId, sourceSessionId, ...chatImageFailure(cause) });
      return NextResponse.json({ ok: false, error: "file_storage_unavailable" }, { status: 503 });
    }
    return NextResponse.json({ ok: true });
  }, "/api/chats/attachment-chunks");
}

/** Checks completeness before the send; Eve claims the PDF after acceptance. */
export async function PATCH(request: Request) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const files = uploadedFiles(body?.files);
    if (files === null) return NextResponse.json({ ok: false, error: "invalid_files" }, { status: 400 });
    let sourceSessionId: string;
    if (typeof body?.sessionId === "string" && SESSION_ID.test(body.sessionId)) {
      const permission = await chatPermission(orgId, caller, body.sessionId);
      if (permission !== "owner") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
      sourceSessionId = body.sessionId;
      diagnostics.chat(sourceSessionId, permission);
    } else if (typeof body?.draftKey === "string" && DRAFT_KEY.test(body.draftKey)) {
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
      await verifyUploadedChatFileChunks({ orgId, environment: consoleEnvironment(), principalId: caller.userId, files });
    } catch (cause) {
      console.warn("chat file finalization failed", { orgId, sourceSessionId, ...chatImageFailure(cause) });
      return NextResponse.json({ ok: false, error: "file_upload_incomplete" }, { status: 409 });
    }
    return NextResponse.json({ ok: true });
  }, "/api/chats/attachment-chunks");
}

/** A failed pre-send upload may discard its own attempt in any owned chat. */
export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (typeof body?.id !== "string" || !UPLOADED_CHAT_FILE_ID.test(body.id)) {
      return NextResponse.json({ ok: false, error: "invalid_file" }, { status: 400 });
    }
    let sourceSessionId: string;
    if (typeof body.sessionId === "string" && SESSION_ID.test(body.sessionId)) {
      const permission = await chatPermission(orgId, caller, body.sessionId);
      if (permission !== "owner") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
      sourceSessionId = body.sessionId;
      diagnostics.chat(sourceSessionId, permission);
    } else if (typeof body.draftKey === "string" && DRAFT_KEY.test(body.draftKey)) {
      const draft = await registerConsoleChatDraft(orgId, caller.userId, body.draftKey);
      if (draft === null) return NextResponse.json({ ok: false, error: "draft_unavailable" }, { status: 409 });
      sourceSessionId = draft.sessionId ?? body.draftKey;
      if (typeof draft.sessionId === "string") diagnostics.chat(draft.sessionId, "owner");
    } else {
      return NextResponse.json({ ok: false, error: "invalid_chat" }, { status: 400 });
    }
    try {
      await deleteUploadedChatFileChunks({
        orgId, environment: consoleEnvironment(), principalId: caller.userId, fileId: body.id
      });
    } catch (cause) {
      console.warn("chat file chunk cleanup failed", { orgId, sourceSessionId, ...chatImageFailure(cause) });
      return NextResponse.json({ ok: false, error: "file_cleanup_unavailable" }, { status: 503 });
    }
    return NextResponse.json({ ok: true });
  }, "/api/chats/attachment-chunks");
}
