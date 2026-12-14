import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { SHOWN_IMAGE_BYTE_LIMIT } from "./show-image.ts";

const TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_BASE64 = Math.ceil(SHOWN_IMAGE_BYTE_LIMIT / 3) * 4;
const UNSAFE_FILENAME_CHARS = /[^\w.-]+/g;
const EXTENSIONS: Record<string, string> = { "image/gif": ".gif", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };

/** Separate uploaded attachments from model tool-call identities in the image store. */
export function uploadedImageId(url: string): string {
  return `upload:${createHash("sha256").update(url).digest("hex")}`;
}

/** Match Eve's content-addressed attachment path so its history reference resolves here. */
function uploadedImageSandboxPath(bytes: Uint8Array, filename: unknown, mediaType: string): string {
  const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const candidate = typeof filename === "string" ? basename(filename).replace(UNSAFE_FILENAME_CHARS, "_") : "";
  const name = candidate.length > 0 ? candidate : `file-${digest}`;
  const extension = EXTENSIONS[mediaType];
  const safeFilename = extension === undefined || extname(name) !== "" ? name : `${name}${extension}`;
  return `/workspace/.eve/attachments/${digest}/${safeFilename}`;
}

/** Decode only inline images. Never fetch an attachment URL supplied by a caller. */
export function uploadedChatImages(parts: readonly unknown[]): Array<{
  callId: string; bytes: Uint8Array; mediaType: string; sandboxPath: string;
}> {
  const images = [];
  for (const value of parts) {
    if (typeof value !== "object" || value === null) continue;
    const part = value as Record<string, unknown>;
    if (part.type !== "file" || typeof part.url !== "string" || typeof part.mediaType !== "string"
      || !TYPES.has(part.mediaType)) continue;
    const prefix = `data:${part.mediaType};base64,`;
    if (!part.url.startsWith(prefix) || part.url.length > prefix.length + MAX_BASE64) continue;
    const base64 = part.url.slice(prefix.length);
    if (base64.length === 0 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) continue;
    const bytes = Buffer.from(base64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > SHOWN_IMAGE_BYTE_LIMIT || bytes.toString("base64") !== base64) continue;
    images.push({
      callId: uploadedImageId(part.url),
      bytes,
      mediaType: part.mediaType,
      sandboxPath: uploadedImageSandboxPath(bytes, part.filename, part.mediaType)
    });
  }
  return images;
}
