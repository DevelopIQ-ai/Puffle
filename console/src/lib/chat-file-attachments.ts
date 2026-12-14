import type { StoredChatFile } from "../../../agent/lib/chat-files.ts";
export { storedChatFileMarker, attachedFilesInMessage, withoutAttachedFileMarkers } from "../../../agent/lib/chat-file-markers.ts";
import type { ComposerAttachment } from "./eve-chat";

const CHUNK_BYTES = 1024 * 1024;
const MAX_BYTES = 25 * CHUNK_BYTES;

/** A PDF is uploaded before send; only its small durable reference enters Eve. */
export async function storeChatFileAttachments(input: {
  readonly attachments: readonly ComposerAttachment[];
  readonly draftKey: string;
  readonly sessionId?: string;
}): Promise<StoredChatFile[]> {
  const prepared: StoredChatFile[] = [];
  try {
    for (const attachment of input.attachments) {
      if (attachment.mediaType !== "application/pdf") throw new Error("This file type is not supported.");
      const prefix = "data:application/pdf;base64,";
      if (!attachment.url.startsWith(prefix)) throw new Error("Your PDF could not be read. Try again.");
      const data = attachment.url.slice(prefix.length);
      if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        throw new Error("Your PDF could not be read. Try again.");
      }
      const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES || !new TextDecoder().decode(bytes.subarray(0, 5)).startsWith("%PDF-")) {
        throw new Error("Your PDF is invalid or too large. Try one under 25 MiB.");
      }
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
        .map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const file: StoredChatFile = {
        id: `upload-file:${digest}:${crypto.randomUUID().replaceAll("-", "")}`,
        mediaType: "application/pdf",
        bytes: bytes.byteLength,
        chunks: Math.ceil(bytes.byteLength / CHUNK_BYTES),
        ...(attachment.filename === undefined ? {} : { filename: attachment.filename })
      };
      prepared.push(file);
      for (let index = 0; index < file.chunks; index += 1) {
        const chunk = bytes.subarray(index * CHUNK_BYTES, Math.min((index + 1) * CHUNK_BYTES, bytes.byteLength));
        let encoded = "";
        for (let offset = 0; offset < chunk.length; offset += 0x8000) {
          encoded += String.fromCharCode(...chunk.subarray(offset, offset + 0x8000));
        }
        const response = await fetch("/api/chats/attachment-chunks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...file, index, data: btoa(encoded),
            ...(input.sessionId === undefined ? { draftKey: input.draftKey } : { sessionId: input.sessionId }) })
        });
        if (!response.ok) throw new Error("Your PDF could not be saved. Try again.");
      }
    }
    return prepared;
  } catch (cause) {
    await discardChatFileAttachments({ ...input, files: prepared });
    throw cause;
  }
}

export async function discardChatFileAttachments(input: {
  readonly files: readonly StoredChatFile[];
  readonly draftKey: string;
  readonly sessionId?: string;
}): Promise<void> {
  const cleanup = await Promise.allSettled(input.files.map(async (file) => {
    const response = await fetch("/api/chats/attachment-chunks", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: file.id,
        ...(input.sessionId === undefined ? { draftKey: input.draftKey } : { sessionId: input.sessionId }) })
    });
    if (!response.ok) throw new Error("chat file cleanup was not accepted");
  }));
  if (cleanup.some((result) => result.status === "rejected")) console.warn("chat file upload cleanup could not finish");
}

export async function finalizeChatFileAttachments(input: {
  readonly files: readonly StoredChatFile[];
  readonly draftKey: string;
  readonly sessionId?: string;
}): Promise<void> {
  if (input.files.length === 0) return;
  const response = await fetch("/api/chats/attachment-chunks", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ files: input.files,
      ...(input.sessionId === undefined ? { draftKey: input.draftKey } : { sessionId: input.sessionId }) })
  });
  if (!response.ok) throw new Error("Your PDF could not be attached. Try again.");
}
