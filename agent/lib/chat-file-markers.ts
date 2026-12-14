import type { StoredChatFile } from "./chat-files.ts";

const CHUNK_BYTES = 1024 * 1024;
const MAX_BYTES = 25 * CHUNK_BYTES;
const FILE_MARKER = /<puffle-file id="(upload-file:[a-f0-9]{64}(?::[a-f0-9]{32})?)" bytes="([1-9][0-9]*)" chunks="([1-9][0-9]*)"(?: filename="([^"]*)")?>\nAttached PDF file\.\n<\/puffle-file>/gu;

export function storedChatFileMarker(file: StoredChatFile): string {
  const filename = file.filename === undefined ? "" : ` filename="${encodeURIComponent(file.filename)}"`;
  return `<puffle-file id="${file.id}" bytes="${file.bytes}" chunks="${file.chunks}"${filename}>\n` +
    "Attached PDF file.\n</puffle-file>";
}

export function attachedFilesInMessage(text: string): StoredChatFile[] {
  const files: StoredChatFile[] = [];
  for (const match of text.matchAll(FILE_MARKER)) {
    const [, id, rawBytes, rawChunks, rawFilename] = match;
    if (id === undefined || rawBytes === undefined || rawChunks === undefined) continue;
    const bytes = Number(rawBytes);
    const chunks = Number(rawChunks);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_BYTES || chunks !== Math.ceil(bytes / CHUNK_BYTES)) continue;
    let filename: string | undefined;
    if (rawFilename !== undefined) {
      try { filename = decodeURIComponent(rawFilename); } catch { continue; }
      if (filename.length > 255) continue;
    }
    files.push({ id, mediaType: "application/pdf", bytes, chunks, ...(filename === undefined ? {} : { filename }) });
  }
  return files;
}

export function withoutAttachedFileMarkers(text: string): string {
  return text.replace(FILE_MARKER, "").replace(/\n{3,}/gu, "\n\n").trim();
}
