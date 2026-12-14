import { createHash } from "node:crypto";
import { acknowledgeCleanedChatImageBlob, getChatImage, query, transaction } from "@puffle/memory";
import { loadChatImage, saveChatFileChunk } from "./chat-images.ts";
import { signedBlobRequest } from "./drive-blobs.ts";

export const CHAT_FILE_CHUNK_BYTES = 1024 * 1024;
export const MAX_CHAT_FILE_BYTES = 25 * CHAT_FILE_CHUNK_BYTES;
const CHAT_FILE_READ_CONCURRENCY = 3;
export const UPLOADED_CHAT_FILE_TURN = "uploaded-file-chunk";
export const UPLOADED_CHAT_FILE_ID = /^upload-file:([a-f0-9]{64}):[a-f0-9]{32}$/;
export const STORED_CHAT_FILE_ID = /^upload-file:([a-f0-9]{64})(?::[a-f0-9]{32})?$/;

/** A private pre-send location scoped to the verified member and one attempt. */
export function chatFileUploadStagingId(principalId: string, fileId: string): string {
  if (principalId.length === 0 || !UPLOADED_CHAT_FILE_ID.test(fileId)) throw new Error("invalid chat file owner");
  return `file-staging:${createHash("sha256").update(principalId).update("\0").update(fileId).digest("hex")}`;
}

export interface StoredChatFile {
  readonly id: string;
  readonly filename?: string;
  readonly mediaType: "application/pdf";
  readonly bytes: number;
  readonly chunks: number;
}

/** Validates one small upload body before any blob or database write. */
export function parseChatFileChunk(value: unknown): { file: StoredChatFile; index: number; data: Uint8Array } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.id !== "string" || !UPLOADED_CHAT_FILE_ID.test(body.id)
    || body.mediaType !== "application/pdf"
    || !Number.isSafeInteger(body.bytes) || (body.bytes as number) <= 0 || (body.bytes as number) > MAX_CHAT_FILE_BYTES
    || !Number.isSafeInteger(body.chunks) || body.chunks !== Math.ceil((body.bytes as number) / CHAT_FILE_CHUNK_BYTES)
    || !Number.isSafeInteger(body.index) || (body.index as number) < 0 || (body.index as number) >= (body.chunks as number)
    || (body.filename !== undefined && (typeof body.filename !== "string" || body.filename.length > 255))
    || typeof body.data !== "string" || body.data.length > Math.ceil(CHAT_FILE_CHUNK_BYTES / 3) * 4
    || body.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.data)) return null;
  const data = Buffer.from(body.data, "base64");
  const index = body.index as number;
  const expected = Math.min(CHAT_FILE_CHUNK_BYTES, (body.bytes as number) - index * CHAT_FILE_CHUNK_BYTES);
  if (data.byteLength !== expected || data.toString("base64") !== body.data) return null;
  return {
    file: {
      id: body.id,
      mediaType: "application/pdf",
      bytes: body.bytes as number,
      chunks: body.chunks as number,
      ...(typeof body.filename === "string" ? { filename: body.filename } : {})
    },
    index,
    data
  };
}

export async function saveUploadedChatFileChunk(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly file: StoredChatFile;
  readonly index: number;
  readonly data: Uint8Array;
}): Promise<void> {
  if (!UPLOADED_CHAT_FILE_ID.test(input.file.id) || input.file.mediaType !== "application/pdf"
    || input.file.bytes <= 0 || input.file.bytes > MAX_CHAT_FILE_BYTES
    || input.file.chunks !== Math.ceil(input.file.bytes / CHAT_FILE_CHUNK_BYTES)
    || !Number.isInteger(input.index) || input.index < 0 || input.index >= input.file.chunks
    || input.data.byteLength !== Math.min(CHAT_FILE_CHUNK_BYTES, input.file.bytes - input.index * CHAT_FILE_CHUNK_BYTES)) {
    throw new Error("invalid chat file chunk");
  }
  await saveChatFileChunk({
    orgId: input.orgId,
    environment: input.environment,
    sourceSessionId: input.sourceSessionId,
    turnId: UPLOADED_CHAT_FILE_TURN,
    callId: `${input.file.id}:${input.index}`
  }, input.data);
}

type StagedChatFiles = {
  readonly orgId: string;
  readonly environment: string;
  readonly principalId: string;
  readonly files: readonly StoredChatFile[];
};

function validStagedChatFiles(input: StagedChatFiles): string[] {
  const ids = input.files.map((file) => file.id);
  if (ids.length === 0 || ids.length > 8 || new Set(ids).size !== ids.length ||
    input.files.some((file) => !UPLOADED_CHAT_FILE_ID.test(file.id) || file.mediaType !== "application/pdf"
      || file.bytes <= 0 || file.bytes > MAX_CHAT_FILE_BYTES
      || file.chunks !== Math.ceil(file.bytes / CHAT_FILE_CHUNK_BYTES))) {
    throw new Error("invalid chat files");
  }
  return input.files.map((file) => chatFileUploadStagingId(input.principalId, file.id));
}

function assertCompleteStagedChatFiles(
  input: StagedChatFiles,
  rows: readonly { source_session_id: string; call_id: string }[]
): void {
  const actual = new Set(rows.map((row) => `${row.source_session_id}|${row.call_id}`));
  for (const file of input.files) {
    const stage = chatFileUploadStagingId(input.principalId, file.id);
    for (let index = 0; index < file.chunks; index += 1) {
      if (!actual.delete(`${stage}|${file.id}:${index}`)) throw new Error("chat file upload incomplete");
    }
  }
  if (actual.size > 0) throw new Error("chat file upload contains unexpected chunks");
}

/** Confirms every chunk exists while keeping a rejected send privately staged. */
export async function verifyUploadedChatFileChunks(input: StagedChatFiles): Promise<void> {
  const stages = validStagedChatFiles(input);
  const rows = await query<{ source_session_id: string; call_id: string }>(
    `SELECT source_session_id, call_id FROM chat_images
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])
        AND turn_id = $4`,
    [input.orgId, input.environment, stages, UPLOADED_CHAT_FILE_TURN]
  );
  assertCompleteStagedChatFiles(input, rows);
}

/** Claims a complete staged PDF only after Eve accepts the message containing its marker. */
export async function finalizeUploadedChatFileChunks(input: StagedChatFiles & {
  readonly sourceSessionId: string;
}): Promise<void> {
  const stages = validStagedChatFiles(input);
  await transaction(async () => {
    const rows = await query<{ source_session_id: string; call_id: string }>(
      `SELECT source_session_id, call_id FROM chat_images
        WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])
          AND turn_id = $4 FOR UPDATE`,
      [input.orgId, input.environment, stages, UPLOADED_CHAT_FILE_TURN]
    );
    if (rows.length === 0) {
      const expected = input.files.flatMap((file) => Array.from({ length: file.chunks }, (_, index) => `${file.id}:${index}`));
      const committed = await query<{ call_id: string }>(
        `SELECT call_id FROM chat_images WHERE org_id = $1 AND environment = $2
          AND source_session_id = $3 AND turn_id = $4 AND call_id = ANY($5::text[])`,
        [input.orgId, input.environment, input.sourceSessionId, UPLOADED_CHAT_FILE_TURN, expected]
      );
      if (committed.length === expected.length) return;
      throw new Error("chat file upload incomplete");
    }
    assertCompleteStagedChatFiles(input, rows);
    await query(
      `UPDATE chat_images SET source_session_id = $4
        WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])
          AND turn_id = $5`,
      [input.orgId, input.environment, stages, input.sourceSessionId, UPLOADED_CHAT_FILE_TURN]
    );
  });
}

/** Takes only staged chunks, so a completed send can never be deleted here. */
export async function deleteUploadedChatFileChunks(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly principalId: string;
  readonly fileId: string;
}): Promise<void> {
  if (!UPLOADED_CHAT_FILE_ID.test(input.fileId)) throw new Error("invalid chat file id");
  const stage = chatFileUploadStagingId(input.principalId, input.fileId);
  const pending = await transaction(async () => {
    const removed = await query<{ object_key: string }>(
      `DELETE FROM chat_images WHERE org_id = $1 AND environment = $2
        AND source_session_id = $3 AND turn_id = $4
        RETURNING object_key`,
      [input.orgId, input.environment, stage, UPLOADED_CHAT_FILE_TURN]
    );
    for (const chunk of removed) {
      await query(
        `INSERT INTO chat_image_blob_cleanup (org_id, environment, draft_key, principal_id, object_key)
          VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [input.orgId, input.environment, stage, input.principalId, chunk.object_key]
      );
    }
    return query<{ object_key: string }>(
      `SELECT object_key FROM chat_image_blob_cleanup
        WHERE org_id = $1 AND environment = $2 AND draft_key = $3 AND principal_id = $4`,
      [input.orgId, input.environment, stage, input.principalId]
    );
  });
  for (const chunk of pending) {
    const response = await signedBlobRequest("DELETE", chunk.object_key, undefined, undefined, "chat-image");
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) throw new Error("chat file cleanup failed");
    await acknowledgeCleanedChatImageBlob({
      orgId: input.orgId, environment: input.environment, draftKey: stage, objectKey: chunk.object_key
    });
  }
}

/**
 * Rebuilds every committed upload-file in a chat's lineage from the chunk
 * ledger, so files that predate copy records or whose markers scrolled out of
 * the current message are still discovered. Each file's chunks live under one
 * session after finalization; per-session grouping keeps a file re-sent in a
 * later session from double counting, and prefers a complete chunk set.
 */
export async function listStoredUploadedChatFiles(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
}): Promise<StoredChatFile[]> {
  if (input.sourceSessionIds.length === 0) return [];
  const rows = await query<{ call_id: string; bytes: number; source_session_id: string; created_at: Date }>(
    `SELECT call_id, bytes, source_session_id, created_at FROM chat_images
      WHERE org_id = $1 AND environment = $2 AND turn_id = $3
        AND source_session_id = ANY($4::text[])`,
    [input.orgId, input.environment, UPLOADED_CHAT_FILE_TURN, input.sourceSessionIds]
  );
  const byFile = new Map<string, { newest: number; sessions: Map<string, { bytes: number; chunks: number }> }>();
  for (const row of rows) {
    const separator = row.call_id.lastIndexOf(":");
    const index = Number(row.call_id.slice(separator + 1));
    const id = row.call_id.slice(0, separator);
    if (!STORED_CHAT_FILE_ID.test(id) || !Number.isInteger(index) || index < 0) continue;
    const entry = byFile.get(id) ?? { newest: 0, sessions: new Map<string, { bytes: number; chunks: number }>() };
    entry.newest = Math.max(entry.newest, row.created_at.getTime());
    const file = entry.sessions.get(row.source_session_id) ?? { bytes: 0, chunks: 0 };
    file.bytes += row.bytes;
    file.chunks = Math.max(file.chunks, index + 1);
    entry.sessions.set(row.source_session_id, file);
    byFile.set(id, entry);
  }
  // Newest first: callers bound how much lineage work one turn performs, and
  // the most recently uploaded files are the likeliest to be referenced.
  return [...byFile].sort((a, b) => b[1].newest - a[1].newest).map(([id, entry]) => {
    const sets = [...entry.sessions.values()].sort((a, b) => b.chunks - a.chunks || b.bytes - a.bytes);
    const file = sets.find((set) => set.chunks === Math.ceil(set.bytes / CHAT_FILE_CHUNK_BYTES)) ?? sets[0]!;
    return { id, mediaType: "application/pdf" as const, bytes: file.bytes, chunks: file.chunks };
  });
}

/** Fresh accepted chunk identity, without downloading content or retaining authorization. */
export async function uploadedChatFileVersion(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
  readonly file: StoredChatFile;
}): Promise<string | null> {
  const { file } = input;
  if (!STORED_CHAT_FILE_ID.test(file.id) || file.mediaType !== "application/pdf"
    || file.bytes <= 0 || file.bytes > MAX_CHAT_FILE_BYTES
    || file.chunks !== Math.ceil(file.bytes / CHAT_FILE_CHUNK_BYTES)) return null;
  const rows = await query<{ source_session_id: string; call_id: string; object_key: string; digest: string; media_type: string; bytes: number }>(
    `SELECT source_session_id, call_id, object_key, digest, media_type, bytes FROM chat_images
      WHERE org_id=$1 AND environment=$2 AND source_session_id=ANY($3::text[])
        AND turn_id=$4 AND call_id=ANY($5::text[])`,
    [input.orgId, input.environment, input.sourceSessionIds, UPLOADED_CHAT_FILE_TURN,
      Array.from({ length: file.chunks }, (_, index) => `${file.id}:${index}`)]
  );
  for (const sessionId of input.sourceSessionIds) {
    const chunks = new Map(rows.filter(row => row.source_session_id === sessionId).map(row => [row.call_id, row]));
    if (!chunks.has(`${file.id}:0`)) continue;
    const version = [];
    for (let index = 0; index < file.chunks; index += 1) {
      const chunk = chunks.get(`${file.id}:${index}`);
      if (chunk === undefined || chunk.media_type !== "application/octet-stream"
        || chunk.bytes !== Math.min(CHAT_FILE_CHUNK_BYTES, file.bytes - index * CHAT_FILE_CHUNK_BYTES)) {
        throw new Error("chat file incomplete");
      }
      version.push([chunk.object_key, chunk.digest, chunk.bytes]);
    }
    return createHash("sha256").update(JSON.stringify([sessionId, version])).digest("hex");
  }
  return null;
}

/** Reads only one complete file from the caller's verified chat lineage. */
export async function loadUploadedChatFile(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
  readonly file: StoredChatFile;
}): Promise<Uint8Array | null> {
  const match = STORED_CHAT_FILE_ID.exec(input.file.id);
  if (match?.[1] === undefined || input.file.mediaType !== "application/pdf"
    || input.file.bytes <= 0 || input.file.bytes > MAX_CHAT_FILE_BYTES
    || input.file.chunks !== Math.ceil(input.file.bytes / CHAT_FILE_CHUNK_BYTES)) return null;
  for (const sourceSessionId of input.sourceSessionIds) {
    const identity = { orgId: input.orgId, environment: input.environment, sourceSessionId,
      turnId: UPLOADED_CHAT_FILE_TURN, callId: `${input.file.id}:0` };
    if (await getChatImage(identity) === null) continue;
    const parts: Uint8Array[] = [];
    for (let start = 0; start < input.file.chunks; start += CHAT_FILE_READ_CONCURRENCY) {
      // Settle the bounded batch before rejecting, keeping errors and bytes in
      // chunk order without leaving reads behind after a failed hydration.
      const batch = await Promise.allSettled(Array.from({
        length: Math.min(CHAT_FILE_READ_CONCURRENCY, input.file.chunks - start)
      }, (_, offset) => loadChatImage({ ...identity, callId: `${input.file.id}:${start + offset}` })));
      for (const [offset, result] of batch.entries()) {
        if (result.status === "rejected") throw result.reason;
        const part = result.value;
        const expected = Math.min(CHAT_FILE_CHUNK_BYTES, input.file.bytes - (start + offset) * CHAT_FILE_CHUNK_BYTES);
        if (part === null || part.mediaType !== "application/octet-stream" || part.bytes.byteLength !== expected) {
          throw new Error("chat file incomplete");
        }
        parts.push(part.bytes);
      }
    }
    const bytes = Buffer.concat(parts);
    if (bytes.byteLength !== input.file.bytes || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
      || createHash("sha256").update(bytes).digest("hex") !== match[1]) {
      throw new Error("chat file integrity mismatch");
    }
    return bytes;
  }
  return null;
}
