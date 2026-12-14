import { createHash } from "node:crypto";
import {
  getChatImage, listRestorableChatImages, writeChatImage,
  type ChatImage, type ChatImageIdentity
} from "@puffle/memory";
import { localBlobStore, signedBlobRequest } from "./drive-blobs.ts";
import { SHOWN_IMAGE_BYTE_LIMIT } from "./show-image.ts";

export class ChatImageStorageError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
    this.name = "ChatImageStorageError";
  }
}

function validRestorableSandboxPath(value: string): boolean {
  if (value.length === 0 || value.length > 1000 || value.includes("\0")) return false;
  const relative = value.startsWith("/workspace/") ? value.slice("/workspace/".length) : value;
  if (relative.startsWith("/")) return false;
  return relative.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** Make a canonical sandbox file portable across replacement machines with different home paths. */
export function restorableChatImagePath(value: string, root?: string): string | undefined {
  const normalizedRoot = root?.replace(/\/+$/, "");
  const candidate = normalizedRoot !== undefined && normalizedRoot.length > 0 && value.startsWith(`${normalizedRoot}/`)
    ? value.slice(normalizedRoot.length + 1)
    : value;
  return validRestorableSandboxPath(candidate) ? candidate : undefined;
}

export function chatImageFailure(cause: unknown): { code: string; status?: number } {
  return cause instanceof ChatImageStorageError
    ? { code: cause.code, ...(cause.status === undefined ? {} : { status: cause.status }) }
    : { code: cause instanceof Error && cause.name === "TimeoutError" ? "storage_timeout" : "storage_unavailable" };
}

export function chatImageStorageConfigured(): boolean {
  return localBlobStore() !== null || Boolean(
    process.env.PUFFLE_CHAT_IMAGE_BUCKET &&
    process.env.PUFFLE_CHAT_IMAGE_S3_ACCESS_KEY_ID &&
    process.env.PUFFLE_CHAT_IMAGE_S3_SECRET_ACCESS_KEY
  );
}

export async function saveChatImage(
  identity: ChatImageIdentity,
  image: { readonly bytes: Uint8Array; readonly mediaType: string; readonly sandboxPath?: string }
): Promise<void> {
  if (image.bytes.byteLength === 0 || image.bytes.byteLength > SHOWN_IMAGE_BYTE_LIMIT
    || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.mediaType)) {
    throw new Error("invalid chat image");
  }
  if (image.sandboxPath !== undefined && !validRestorableSandboxPath(image.sandboxPath)) {
    throw new Error("invalid chat image sandbox path");
  }
  await publishChatBlob(identity, image);
}

/** Bounded opaque chunks use the same private store and scoped chat identity. */
export async function saveChatFileChunk(
  identity: ChatImageIdentity,
  bytes: Uint8Array
): Promise<void> {
  if (identity.turnId !== "uploaded-file-chunk" || bytes.byteLength === 0 || bytes.byteLength > 1024 * 1024) {
    throw new Error("invalid chat file chunk");
  }
  await publishChatBlob(identity, { bytes, mediaType: "application/octet-stream" });
}

async function publishChatBlob(
  identity: ChatImageIdentity,
  image: { readonly bytes: Uint8Array; readonly mediaType: string; readonly sandboxPath?: string }
): Promise<void> {
  const digest = createHash("sha256").update(image.bytes).digest("hex");
  const existing = await getChatImage(identity);
  if (existing !== null) {
    if (existing.digest !== digest || existing.mediaType !== image.mediaType || existing.bytes !== image.bytes.byteLength) {
      throw new Error("conflicting chat image");
    }
    return;
  }
  // Content-addressing prevents a concurrent retry from overwriting another
  // result before the database arbitrates the immutable tool-call identity.
  const scope = createHash("sha256").update(JSON.stringify([
    identity.orgId, identity.environment, identity.sourceSessionId, identity.turnId, identity.callId
  ])).digest("hex");
  const objectKey = `orgs/${encodeURIComponent(identity.orgId)}/chat-images/${scope}/${digest}`;
  const response = await signedBlobRequest("PUT", objectKey, image.bytes, image.mediaType, "chat-image");
  if (!response.ok) {
    await response.body?.cancel();
    throw new ChatImageStorageError("upload_failed", response.status);
  }
  await response.body?.cancel();
  await writeChatImage({
    ...identity, objectKey, digest, mediaType: image.mediaType, bytes: image.bytes.byteLength,
    ...(image.sandboxPath === undefined ? {} : { sandboxPath: image.sandboxPath })
  });
}

async function downloadChatImage(image: ChatImage): Promise<{ bytes: Uint8Array; mediaType: string }> {
  const response = await signedBlobRequest("GET", image.objectKey, undefined, undefined, "chat-image");
  if (!response.ok) {
    await response.body?.cancel();
    throw new ChatImageStorageError("download_failed", response.status);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) throw new ChatImageStorageError("body_missing");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > image.bytes) throw new ChatImageStorageError("size_mismatch");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.byteLength !== image.bytes || createHash("sha256").update(bytes).digest("hex") !== image.digest) {
    throw new ChatImageStorageError("integrity_mismatch");
  }
  return { bytes, mediaType: image.mediaType };
}

/** Call only after the route has verified membership and the chat lineage. */
export async function loadChatImage(identity: ChatImageIdentity): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  const image = await getChatImage(identity);
  return image === null ? null : await downloadChatImage(image);
}

/** List only canonical sandbox image paths for this verified org and session. */
export async function restorableChatImages(input: Pick<ChatImageIdentity,
  "orgId" | "environment" | "sourceSessionId">): Promise<Array<{ identity: ChatImageIdentity; path: string }>> {
  if (!chatImageStorageConfigured()) return [];
  const images = await listRestorableChatImages(input);
  return images.map((image) => {
    if (image.sandboxPath === undefined || !validRestorableSandboxPath(image.sandboxPath)) {
      throw new Error("invalid restorable chat image path");
    }
    const { orgId, environment, sourceSessionId, turnId, callId } = image;
    return { identity: { orgId, environment, sourceSessionId, turnId, callId }, path: image.sandboxPath };
  });
}
