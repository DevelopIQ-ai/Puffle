import { createHash } from "node:crypto";
import {
  acknowledgeFileUploadCleanup,
  beginFileUpload as persistFileUpload,
  canDeleteFileUploadObject,
  expireUnboundFileUploads,
  getFileUpload,
  listFileUploadChunks,
  listFileUploadCleanup,
  markFileUploadComplete,
  queueFileUploadCleanup,
  recordFileUploadChunk,
  recordFileUploadCleanupFailure,
  FileUploadQuotaError,
  type FileUploadChunk,
  type FileUploadMetadata,
  type FileUploadScope,
  type StoredFileUploadChunk,
  type UploadedFile
} from "@puffle/memory";
import { signedBlobRequest } from "./drive-blobs";
import { captureFileAttachmentTelemetry, measureAttachmentStage } from "./file-upload-telemetry.ts";
import { forEachConcurrent } from "./bounded-concurrency.ts";

const CHUNK_BYTES = 1024 * 1024;
const FILE_BYTES = 25 * 1024 * 1024;

export type FileUploadStorageErrorCode =
  | "attachment_not_found"
  | "attachment_incomplete"
  | "attachment_conflict"
  | "attachment_integrity_mismatch"
  | "attachment_expired"
  | "attachment_quota_exceeded"
  | "attachment_storage_unavailable";

export class FileUploadStorageError extends Error {
  constructor(readonly code: FileUploadStorageErrorCode) {
    super(code);
    this.name = "FileUploadStorageError";
  }
}

export interface FileUploadBlobStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
}

const privateBlobStore: FileUploadBlobStore = {
  async put(key, bytes) {
    const response = await signedBlobRequest("PUT", key, bytes, "application/octet-stream", "chat-image");
    if (!response.ok) {
      await response.body?.cancel();
      throw new FileUploadStorageError("attachment_storage_unavailable");
    }
    await response.body?.cancel();
  },
  async get(key) {
    const response = await signedBlobRequest("GET", key, undefined, undefined, "chat-image");
    if (!response.ok) {
      await response.body?.cancel();
      throw new FileUploadStorageError("attachment_storage_unavailable");
    }
    if (response.body === null) throw new FileUploadStorageError("attachment_storage_unavailable");
    return await readBoundedBody(response.body, FILE_BYTES);
  },
  async delete(key) {
    const response = await signedBlobRequest("DELETE", key, undefined, undefined, "chat-image");
    if (!response.ok && response.status !== 404) {
      await response.body?.cancel();
      throw new FileUploadStorageError("attachment_storage_unavailable");
    }
    await response.body?.cancel();
  }
};

export async function beginFileUpload(
  scope: FileUploadScope,
  metadata: FileUploadMetadata,
  idempotencyKey: string
): Promise<UploadedFile> {
  try {
    return await persistFileUpload(scope, metadata, idempotencyKey);
  } catch (cause) {
    if (cause instanceof FileUploadQuotaError) throw new FileUploadStorageError("attachment_quota_exceeded");
    if (cause instanceof TypeError) throw cause;
    if (cause instanceof Error && cause.message.includes("conflict")) throw new FileUploadStorageError("attachment_conflict");
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
}

export async function storeFileUploadChunk(
  scope: FileUploadScope,
  attachmentId: string,
  index: number,
  inputBytes: Uint8Array,
  blobs: FileUploadBlobStore = privateBlobStore
): Promise<void> {
  let file: UploadedFile | null;
  try {
    file = await getFileUpload(scope, attachmentId);
  } catch {
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  if (file === null) throw new FileUploadStorageError("attachment_not_found");
  if (file.state === "expired") throw new FileUploadStorageError("attachment_expired");
  if (file.state !== "uploading") throw new FileUploadStorageError("attachment_conflict");
  if (!Number.isSafeInteger(index) || index < 0 || index >= 25 || inputBytes.byteLength < 1 || inputBytes.byteLength > CHUNK_BYTES) {
    throw new TypeError("invalid file upload chunk");
  }
  const bytes = Uint8Array.from(inputBytes);
  const chunkDigest = sha256UploadBytes(bytes);
  const objectKey = `orgs/${encodeURIComponent(scope.orgId)}/attachments/${attachmentId}/chunks/${index}-${chunkDigest}`;
  try {
    await blobs.put(objectKey, bytes);
  } catch {
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  try {
    const chunk: FileUploadChunk = { index, objectKey, bytes: bytes.byteLength, sha256: chunkDigest };
    await recordFileUploadChunk(scope, attachmentId, chunk);
  } catch (cause) {
    try {
      await queueFileUploadCleanup({ ...scope, objectKey, reason: "orphan" });
    } catch {
      // A transient metadata outage gets one immediate compensating delete.
      await blobs.delete(objectKey).catch(() => undefined);
    }
    if (cause instanceof Error && cause.message.includes("conflict")) throw new FileUploadStorageError("attachment_conflict");
    if (cause instanceof Error && cause.message.includes("unavailable")) throw new FileUploadStorageError("attachment_not_found");
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
}

export async function completeFileUpload(
  scope: FileUploadScope,
  attachmentId: string,
  blobs: FileUploadBlobStore = privateBlobStore
): Promise<UploadedFile> {
  const startedAt = Date.now();
  let file: UploadedFile | null;
  try {
    file = await getFileUpload(scope, attachmentId);
  } catch {
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  if (file === null) throw new FileUploadStorageError("attachment_not_found");
  if (file.state === "expired") throw new FileUploadStorageError("attachment_expired");
  if (file.state === "deleted") throw new FileUploadStorageError("attachment_not_found");
  if (file.state === "uploaded") return file;
  let chunks: StoredFileUploadChunk[];
  try {
    chunks = await listFileUploadChunks(scope, attachmentId);
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("unavailable")) throw new FileUploadStorageError("attachment_not_found");
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  const expectedCount = Math.ceil(file.bytes / CHUNK_BYTES);
  if (chunks.length !== expectedCount) throw new FileUploadStorageError("attachment_incomplete");
  await measureAttachmentStage({ orgId: scope.orgId, memberId: scope.owner.kind === "member" ? scope.owner.principalId : undefined, attachmentId, bytes: file.bytes, stage: "upload_verify" }, async () => {
    const assembled = await assembleAndVerify(file, chunks, blobs);
    if (sha256UploadBytes(assembled) !== file.sha256) throw new FileUploadStorageError("attachment_integrity_mismatch");
  });
  try {
    const completed = await markFileUploadComplete(scope, attachmentId);
    captureFileAttachmentTelemetry({
      event: "file_upload_completed", orgId: scope.orgId, memberId: scope.owner.kind === "member" ? scope.owner.principalId : undefined, attachmentId,
      bytes: completed.bytes, durationMs: Date.now() - startedAt, attempt: 1,
      providerCategory: "private_blob"
    });
    return completed;
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("expired")) throw new FileUploadStorageError("attachment_expired");
    if (cause instanceof Error && cause.message.includes("unavailable")) throw new FileUploadStorageError("attachment_not_found");
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
}

/** Returns verified original bytes only after uploader or chat-lineage access has been checked. */
export async function readUploadedFile(
  scope: FileUploadScope,
  attachmentId: string,
  blobs: FileUploadBlobStore = privateBlobStore,
  sourceSessionIds: readonly string[] = []
): Promise<Uint8Array> {
  let file: UploadedFile | null;
  try {
    file = await getFileUpload(scope, attachmentId, sourceSessionIds);
  } catch {
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  if (file === null || file.state !== "uploaded") throw new FileUploadStorageError("attachment_not_found");
  let chunks: StoredFileUploadChunk[];
  try {
    chunks = await listFileUploadChunks(scope, attachmentId, sourceSessionIds);
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("unavailable")) throw new FileUploadStorageError("attachment_not_found");
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  const bytes = await assembleAndVerify(file, chunks, blobs);
  if (sha256UploadBytes(bytes) !== file.sha256) throw new FileUploadStorageError("attachment_integrity_mismatch");
  return bytes;
}

/** One HTTP byte range: start/end are inclusive; suffix asks for the last N bytes. */
export interface UploadedFileRange {
  readonly start?: number;
  readonly end?: number;
  readonly suffix?: number;
}

export interface UploadedFileRangeResult {
  /** Total file size, needed for the `content-range` header on refusal. */
  readonly size: number;
  /** Resolved slice, or null when the range cannot be satisfied. */
  readonly bytes: Uint8Array | null;
  readonly start: number;
  readonly end: number;
}

/**
 * Verified byte-range read: fetches and per-chunk-verifies only the chunks the
 * range overlaps, so playback seeking does not re-read the whole object per
 * request. The whole-file digest cannot be checked from a partial read; every
 * served byte is still authenticated by its chunk receipt.
 */
export async function readUploadedFileRange(
  scope: FileUploadScope,
  attachmentId: string,
  byteRange: UploadedFileRange,
  blobs: FileUploadBlobStore = privateBlobStore,
  sourceSessionIds: readonly string[] = []
): Promise<UploadedFileRangeResult> {
  let file: UploadedFile | null;
  try {
    file = await getFileUpload(scope, attachmentId, sourceSessionIds);
  } catch {
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  if (file === null || file.state !== "uploaded") throw new FileUploadStorageError("attachment_not_found");
  const size = file.bytes;
  let start: number;
  let end: number;
  if (byteRange.suffix !== undefined) {
    if (!Number.isSafeInteger(byteRange.suffix) || byteRange.suffix < 1) {
      return { size, bytes: null, start: 0, end: -1 };
    }
    start = Math.max(0, size - byteRange.suffix);
    end = size - 1;
  } else {
    start = byteRange.start ?? 0;
    end = Math.min(size - 1, byteRange.end ?? size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) {
    return { size, bytes: null, start, end };
  }
  let chunks: StoredFileUploadChunk[];
  try {
    chunks = await listFileUploadChunks(scope, attachmentId, sourceSessionIds);
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("unavailable")) throw new FileUploadStorageError("attachment_not_found");
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  const firstChunk = Math.floor(start / CHUNK_BYTES);
  const lastChunk = Math.floor(end / CHUNK_BYTES);
  const needed: StoredFileUploadChunk[] = [];
  for (let index = firstChunk; index <= lastChunk; index += 1) {
    const receipt = chunks[index];
    const expectedBytes = Math.min(CHUNK_BYTES, size - index * CHUNK_BYTES);
    if (receipt === undefined || receipt.index !== index || receipt.bytes !== expectedBytes) {
      throw new FileUploadStorageError("attachment_incomplete");
    }
    needed.push(receipt);
  }
  const lastExpectedBytes = Math.min(CHUNK_BYTES, size - lastChunk * CHUNK_BYTES);
  const part = Buffer.alloc((lastChunk - firstChunk) * CHUNK_BYTES + lastExpectedBytes);
  await forEachConcurrent(needed, 3, async (receipt, offset) => {
    let chunk: Uint8Array;
    try {
      chunk = await blobs.get(receipt.objectKey);
    } catch {
      throw new FileUploadStorageError("attachment_storage_unavailable");
    }
    if (chunk.byteLength !== receipt.bytes || sha256UploadBytes(chunk) !== receipt.sha256) {
      throw new FileUploadStorageError("attachment_integrity_mismatch");
    }
    part.set(chunk, offset * CHUNK_BYTES);
  });
  return { size, bytes: part.subarray(start - firstChunk * CHUNK_BYTES, end - firstChunk * CHUNK_BYTES + 1), start, end };
}

/** Deletes bounded pending records; callers recheck live bindings before this is used for originals. */
export async function deleteFileUploadObject(
  identity: { readonly orgId: string; readonly environment: string; readonly objectKey: string },
  blobs: FileUploadBlobStore = privateBlobStore
): Promise<void> {
  try {
    if (!(await canDeleteFileUploadObject(identity.orgId, identity.environment, identity.objectKey))) {
      throw new FileUploadStorageError("attachment_conflict");
    }
    await blobs.delete(identity.objectKey);
    await acknowledgeFileUploadCleanup(identity);
  } catch {
    await recordFileUploadCleanupFailure({ ...identity, code: "provider_delete_failed" }).catch(() => undefined);
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
}

/** Bounded tenant-local cleanup. Each object is rechecked immediately before provider deletion. */
export async function sweepFileUploadCleanup(options: {
  readonly orgId: string;
  readonly limit?: number;
  readonly budgetMs?: number;
  readonly now?: () => number;
  readonly blobs?: FileUploadBlobStore;
}): Promise<{ expired: number; deleted: number; failed: number; deferred: number }> {
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("invalid cleanup batch size");
  const started = (options.now ?? Date.now)();
  const deadline = started + Math.min(options.budgetMs ?? 60_000, 60_000);
  const expired = await expireUnboundFileUploads(options.orgId, limit);
  let deleted = 0;
  let failed = 0;
  let deferred = 0;
  for (const record of (await listFileUploadCleanup(limit)).filter(item => item.orgId === options.orgId)) {
    if ((options.now ?? Date.now)() >= deadline) break;
    if (!(await canDeleteFileUploadObject(record.orgId, record.environment, record.objectKey))) {
      deferred += 1;
      continue;
    }
    try {
      await deleteFileUploadObject(record, options.blobs);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }
  return { expired, deleted, failed, deferred };
}

export async function pendingFileUploadCleanup(limit = 100) {
  return await listFileUploadCleanup(limit);
}

async function assembleAndVerify(
  file: UploadedFile,
  chunks: readonly StoredFileUploadChunk[],
  blobs: FileUploadBlobStore
): Promise<Uint8Array> {
  if (file.bytes > FILE_BYTES) throw new FileUploadStorageError("attachment_integrity_mismatch");
  const expectedCount = Math.ceil(file.bytes / CHUNK_BYTES);
  if (chunks.length !== expectedCount) throw new FileUploadStorageError("attachment_incomplete");
  const output = Buffer.alloc(file.bytes);
  for (let index = 0; index < expectedCount; index += 1) {
    const receipt = chunks[index];
    if (receipt === undefined || receipt.index !== index) throw new FileUploadStorageError("attachment_incomplete");
    const expectedBytes = Math.min(CHUNK_BYTES, file.bytes - index * CHUNK_BYTES);
    if (receipt.bytes !== expectedBytes) throw new FileUploadStorageError("attachment_incomplete");
  }
  await forEachConcurrent(chunks, 3, async (receipt, index) => {
    let chunk: Uint8Array;
    try {
      chunk = await blobs.get(receipt.objectKey);
    } catch {
      throw new FileUploadStorageError("attachment_storage_unavailable");
    }
    if (chunk.byteLength !== receipt.bytes || sha256UploadBytes(chunk) !== receipt.sha256) {
      throw new FileUploadStorageError("attachment_integrity_mismatch");
    }
    output.set(chunk, index * CHUNK_BYTES);
  });
  return output;
}

export function sha256UploadBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readBoundedBody(body: ReadableStream<Uint8Array>, maximum: number): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximum) throw new FileUploadStorageError("attachment_integrity_mismatch");
      chunks.push(next.value);
    }
  } catch (cause) {
    await reader.cancel().catch(() => undefined);
    if (cause instanceof FileUploadStorageError) throw cause;
    throw new FileUploadStorageError("attachment_storage_unavailable");
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
}
