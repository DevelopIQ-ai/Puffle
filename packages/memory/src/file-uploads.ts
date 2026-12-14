import { randomUUID } from "node:crypto";
import { query, transaction } from "./db";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_CHUNK_BYTES = 1024 * 1024;
const MAX_ATTACHMENTS = 4;
const MAX_STAGED_BYTES_PER_OWNER = 100 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const ATTACHMENT_ID = /^att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface FileUploadScope {
  readonly orgId: string;
  readonly environment: string;
  readonly owner: { readonly kind: "member" | "service"; readonly principalId: string };
}

export interface AttachmentTurnScope extends FileUploadScope {
  readonly sessionId: string;
  readonly messageId: string;
  readonly sourceSessionIds: readonly string[];
}

export interface FileUploadMetadata {
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface UploadedFile extends FileUploadMetadata {
  readonly id: `att_${string}`;
  readonly state: "uploading" | "uploaded" | "expired" | "deleted";
}

export interface FileUploadChunk {
  readonly index: number;
  readonly objectKey: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface StoredFileUploadChunk extends FileUploadChunk {
  readonly objectKey: string;
}

export interface FileUploadCleanupRecord {
  readonly orgId: string;
  readonly environment: string;
  readonly objectKey: string;
  readonly reason: "orphan" | "aborted" | "expired" | "chat_deleted";
  readonly attempts: number;
  readonly lastErrorCode: string | null;
}

export interface FileAttachmentCopy {
  readonly attachmentId: string;
  readonly sessionId: string;
  readonly ownerGeneration: string;
  readonly computerIdentity: string;
  readonly relativePath: string;
  readonly state: "copying" | "ready" | "failed";
  readonly leaseToken: string;
  readonly leaseExpiresAt: Date;
}

export interface FileAttachmentBinding {
  readonly attachmentId: string;
  readonly sessionId: string;
  readonly messageId: string;
}

export type FileAttachmentCopyClaim =
  | { readonly kind: "ready"; readonly copy: FileAttachmentCopy }
  | { readonly kind: "busy"; readonly copy: FileAttachmentCopy }
  | { readonly kind: "claimed"; readonly copy: FileAttachmentCopy };

type UploadRow = {
  id: string;
  filename: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  state: UploadedFile["state"];
} & Record<string, unknown>;

function validScope(scope: FileUploadScope): void {
  const values = [scope.orgId, scope.environment, scope.owner.principalId];
  if (values.some((value) => typeof value !== "string" || value.length === 0 || value.length > 256)) {
    throw new TypeError("invalid file upload scope");
  }
}

function validId(id: string): asserts id is `att_${string}` {
  if (!ATTACHMENT_ID.test(id)) throw new TypeError("invalid attachment id");
}

function validObjectKey(orgId: string, objectKey: string): boolean {
  const prefix = `orgs/${encodeURIComponent(orgId)}/attachments/`;
  if (!objectKey.startsWith(prefix) || objectKey.length > 1024) return false;
  return /^att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/chunks\/(?:0|[1-9][0-9]?)-[a-f0-9]{64}$/i
    .test(objectKey.slice(prefix.length));
}

function validMetadata(metadata: FileUploadMetadata): FileUploadMetadata {
  if (typeof metadata.filename !== "string" || metadata.filename.trim().length === 0 || Buffer.byteLength(metadata.filename) > 255) {
    throw new TypeError("invalid file upload filename");
  }
  if (typeof metadata.mediaType !== "string" || metadata.mediaType.length === 0 || metadata.mediaType.length > 255) {
    throw new TypeError("invalid file upload media type");
  }
  if (!Number.isSafeInteger(metadata.bytes) || metadata.bytes < 0 || metadata.bytes > MAX_FILE_BYTES) {
    throw new TypeError("invalid file upload size");
  }
  if (!SHA256.test(metadata.sha256)) throw new TypeError("invalid file upload digest");
  return { ...metadata, sha256: metadata.sha256.toLowerCase() };
}

function fromRow(row: UploadRow): UploadedFile {
  return {
    id: row.id as `att_${string}`,
    filename: row.filename,
    mediaType: row.mediaType,
    bytes: Number(row.bytes),
    sha256: row.sha256,
    state: row.state
  };
}

const SELECT_UPLOAD = `SELECT attachment_id AS id, filename, media_type AS "mediaType", bytes, sha256,
  CASE WHEN state = 'uploading' AND expires_at <= now() THEN 'expired' ELSE state END AS state
  FROM file_uploads`;

export async function beginFileUpload(
  scope: FileUploadScope,
  metadata: FileUploadMetadata,
  idempotencyKey: string
): Promise<UploadedFile> {
  validScope(scope);
  const safeMetadata = validMetadata(metadata);
  if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 256) {
    throw new TypeError("invalid file upload idempotency key");
  }
  return await transaction(async () => {
    // Serialize reservations for one verified owner while leaving other tenants independent.
    await query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
      `${scope.orgId}:${scope.environment}:${scope.owner.kind}`,
      scope.owner.principalId
    ]);
    const inserted = await query<{ attachment_id: string }>(
      `INSERT INTO file_uploads
         (org_id, environment, attachment_id, owner_kind, owner_id, filename, media_type, bytes, sha256,
          state, idempotency_key, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'uploading', $10, now() + interval '24 hours')
       ON CONFLICT (org_id, environment, owner_kind, owner_id, idempotency_key) DO NOTHING
       RETURNING attachment_id`,
      [scope.orgId, scope.environment, `att_${randomUUID()}`, scope.owner.kind, scope.owner.principalId,
        safeMetadata.filename, safeMetadata.mediaType, safeMetadata.bytes, safeMetadata.sha256, idempotencyKey]
    );
    const rows = await query<UploadRow>(
      `SELECT attachment_id AS id, filename, media_type AS "mediaType", bytes, sha256,
              CASE WHEN state = 'uploading' AND expires_at <= now() THEN 'expired' ELSE state END AS state
         FROM file_uploads
        WHERE org_id = $1 AND environment = $2 AND owner_kind = $3 AND owner_id = $4 AND idempotency_key = $5
        FOR UPDATE`,
      [scope.orgId, scope.environment, scope.owner.kind, scope.owner.principalId, idempotencyKey]
    );
    const row = rows[0];
    if (row === undefined) throw new Error("file upload initialization failed");
    const result = fromRow(row);
    if (
      result.filename !== safeMetadata.filename || result.mediaType !== safeMetadata.mediaType
      || result.bytes !== safeMetadata.bytes || result.sha256 !== safeMetadata.sha256
    ) throw new Error("file upload idempotency conflict");
    if (inserted.length > 0) {
      const staged = await query<{ bytes: number | string }>(
        `SELECT COALESCE(sum(u.bytes), 0) AS bytes
           FROM file_uploads u
          WHERE u.org_id = $1 AND u.environment = $2 AND u.owner_kind = $3 AND u.owner_id = $4
            AND u.state IN ('uploading', 'uploaded') AND u.expires_at > now()
            AND NOT EXISTS (
              SELECT 1 FROM file_attachment_bindings b
               WHERE b.org_id = u.org_id AND b.environment = u.environment
                 AND b.attachment_id = u.attachment_id
            )`,
        [scope.orgId, scope.environment, scope.owner.kind, scope.owner.principalId]
      );
      if (Number(staged[0]?.bytes ?? 0) > MAX_STAGED_BYTES_PER_OWNER) {
        throw new FileUploadQuotaError();
      }
    }
    return result;
  });
}

export class FileUploadQuotaError extends Error {
  constructor() {
    super("staged file upload quota exceeded");
    this.name = "FileUploadQuotaError";
  }
}

export async function getFileUpload(
  scope: FileUploadScope,
  attachmentId: string,
  sourceSessionIds: readonly string[] = []
): Promise<UploadedFile | null> {
  validScope(scope);
  validId(attachmentId);
  const lineage = [...new Set(sourceSessionIds)];
  if (lineage.some((id) => id.length === 0 || id.length > 256)) throw new TypeError("invalid attachment lineage");
  const rows = await query<UploadRow>(
    `${SELECT_UPLOAD}
      WHERE org_id = $1 AND environment = $2 AND attachment_id = $3
        AND ((owner_kind = $4 AND owner_id = $5) OR EXISTS (
          SELECT 1 FROM file_attachment_bindings b
           WHERE b.org_id = file_uploads.org_id AND b.environment = file_uploads.environment
             AND b.attachment_id = file_uploads.attachment_id AND b.session_id = ANY($6::text[])
        ))`,
    [scope.orgId, scope.environment, attachmentId, scope.owner.kind, scope.owner.principalId, lineage]
  );
  return rows[0] === undefined ? null : fromRow(rows[0]);
}

/** Stores only the immutable chunk receipt; byte transfer belongs to the runtime blob adapter. */
export async function recordFileUploadChunk(scope: FileUploadScope, attachmentId: string, chunk: FileUploadChunk): Promise<void> {
  validScope(scope);
  validId(attachmentId);
  if (!Number.isSafeInteger(chunk.index) || chunk.index < 0 || chunk.index >= 25) throw new TypeError("invalid file chunk index");
  if (!Number.isSafeInteger(chunk.bytes) || chunk.bytes <= 0 || chunk.bytes > MAX_CHUNK_BYTES) throw new TypeError("invalid file chunk size");
  if (!SHA256.test(chunk.sha256)) throw new TypeError("invalid file chunk digest");
  if (!validObjectKey(scope.orgId, chunk.objectKey)
    || !chunk.objectKey.startsWith(`orgs/${encodeURIComponent(scope.orgId)}/attachments/${attachmentId}/chunks/`)) {
    throw new TypeError("invalid file chunk object key");
  }
  await transaction(async () => {
    const uploads = await query<{ attachment_id: string }>(
      `SELECT attachment_id FROM file_uploads
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3
          AND owner_kind = $4 AND owner_id = $5 AND state = 'uploading' AND expires_at > now()
        FOR UPDATE`,
      [scope.orgId, scope.environment, attachmentId, scope.owner.kind, scope.owner.principalId]
    );
    if (uploads.length === 0) throw new Error("file upload unavailable");
    const rows = await query<{ chunk_index: number }>(
      `INSERT INTO file_upload_chunks (org_id, environment, attachment_id, chunk_index, object_key, bytes, sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (org_id, environment, attachment_id, chunk_index) DO UPDATE
         SET object_key = file_upload_chunks.object_key
         WHERE file_upload_chunks.object_key = EXCLUDED.object_key
           AND file_upload_chunks.bytes = EXCLUDED.bytes AND file_upload_chunks.sha256 = EXCLUDED.sha256
       RETURNING chunk_index`,
      [scope.orgId, scope.environment, attachmentId, chunk.index, chunk.objectKey, chunk.bytes, chunk.sha256.toLowerCase()]
    );
    if (rows.length === 0) throw new Error("file chunk conflict");
  });
}

export async function listFileUploadChunks(
  scope: FileUploadScope,
  attachmentId: string,
  sourceSessionIds: readonly string[] = []
): Promise<StoredFileUploadChunk[]> {
  validScope(scope);
  validId(attachmentId);
  const lineage = [...new Set(sourceSessionIds)];
  if (lineage.some((id) => id.length === 0 || id.length > 256)) throw new TypeError("invalid attachment lineage");
  const accessible = await query(
    `SELECT 1 FROM file_uploads
      WHERE org_id = $1 AND environment = $2 AND attachment_id = $3
        AND state IN ('uploading', 'uploaded')
        AND ((owner_kind = $4 AND owner_id = $5) OR EXISTS (
          SELECT 1 FROM file_attachment_bindings b
           WHERE b.org_id = file_uploads.org_id AND b.environment = file_uploads.environment
             AND b.attachment_id = file_uploads.attachment_id AND b.session_id = ANY($6::text[])
        ))`,
    [scope.orgId, scope.environment, attachmentId, scope.owner.kind, scope.owner.principalId, lineage]
  );
  if (accessible.length === 0) throw new Error("file upload unavailable");
  return await query<StoredFileUploadChunk & Record<string, unknown>>(
    `SELECT chunk_index AS "index", object_key AS "objectKey", bytes, sha256
       FROM file_upload_chunks
      WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 ORDER BY chunk_index`,
    [scope.orgId, scope.environment, attachmentId]
  );
}

/** Only the runtime completion path calls this after verifying every stored byte. */
export async function markFileUploadComplete(scope: FileUploadScope, attachmentId: string): Promise<UploadedFile> {
  validScope(scope);
  validId(attachmentId);
  return await transaction(async () => {
    const rows = await query<UploadRow>(
      `SELECT attachment_id AS id, filename, media_type AS "mediaType", bytes, sha256,
              CASE WHEN state = 'uploading' AND expires_at <= now() THEN 'expired' ELSE state END AS state
         FROM file_uploads
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3
          AND owner_kind = $4 AND owner_id = $5 FOR UPDATE`,
      [scope.orgId, scope.environment, attachmentId, scope.owner.kind, scope.owner.principalId]
    );
    const upload = rows[0];
    if (upload === undefined) throw new Error("file upload unavailable");
    if (upload.state === "uploaded") return fromRow(upload);
    if (upload.state !== "uploading") throw new Error("file upload unavailable");
    const updated = await query<UploadRow>(
      `UPDATE file_uploads SET state = 'uploaded', updated_at = now()
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3
          AND owner_kind = $4 AND owner_id = $5 AND state = 'uploading' AND expires_at > now()
        RETURNING attachment_id AS id, filename, media_type AS "mediaType", bytes, sha256, state`,
      [scope.orgId, scope.environment, attachmentId, scope.owner.kind, scope.owner.principalId]
    );
    if (updated[0] === undefined) throw new Error("file upload expired");
    return fromRow(updated[0]);
  });
}

export async function queueFileUploadCleanup(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly objectKey: string;
  readonly reason: FileUploadCleanupRecord["reason"];
}): Promise<void> {
  if ([input.orgId, input.environment].some((value) => value.length === 0 || value.length > 1024)
    || !validObjectKey(input.orgId, input.objectKey)) {
    throw new TypeError("invalid file cleanup identity");
  }
  await query(
    `INSERT INTO file_upload_cleanup (org_id, environment, object_key, reason)
     VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, environment, object_key) DO NOTHING`,
    [input.orgId, input.environment, input.objectKey, input.reason]
  );
}

/** Tombstones expired unbound originals transactionally; accepted bindings win the row lock race. */
export async function expireUnboundFileUploads(orgId: string, limit = 100): Promise<number> {
  if (orgId.length === 0 || orgId.length > 256) throw new TypeError("invalid file cleanup organization");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("invalid cleanup batch size");
  return await transaction(async () => {
    const expired = await query<{ org_id: string; environment: string; attachment_id: string }>(
      `SELECT u.org_id, u.environment, u.attachment_id
         FROM file_uploads u
        WHERE u.org_id = $2 AND u.state IN ('uploading', 'uploaded') AND u.expires_at <= now()
          AND NOT EXISTS (
            SELECT 1 FROM file_attachment_bindings b
             WHERE b.org_id = u.org_id AND b.environment = u.environment AND b.attachment_id = u.attachment_id
          )
        ORDER BY u.expires_at LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit, orgId]
    );
    for (const upload of expired) {
      const binding = await query<{ attachment_id: string }>(
        `SELECT attachment_id FROM file_attachment_bindings
          WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 LIMIT 1`,
        [upload.org_id, upload.environment, upload.attachment_id]
      );
      if (binding.length > 0) continue;
      await query(
        `INSERT INTO file_upload_cleanup (org_id, environment, object_key, reason)
         SELECT c.org_id, c.environment, c.object_key, 'expired'
           FROM file_upload_chunks c
          WHERE c.org_id = $1 AND c.environment = $2 AND c.attachment_id = $3
         ON CONFLICT (org_id, environment, object_key) DO NOTHING`,
        [upload.org_id, upload.environment, upload.attachment_id]
      );
      await query(
        `UPDATE file_uploads SET state = 'deleted', updated_at = now()
          WHERE org_id = $1 AND environment = $2 AND attachment_id = $3`,
        [upload.org_id, upload.environment, upload.attachment_id]
      );
    }
    return expired.length;
  });
}

/** Last-second guard for a leased-independent blob delete worker. */
export async function canDeleteFileUploadObject(orgId: string, environment: string, objectKey: string): Promise<boolean> {
  if (!validObjectKey(orgId, objectKey)) return false;
  const rows = await query<{ allowed: boolean }>(
    `SELECT CASE
       WHEN u.attachment_id IS NULL THEN true
       WHEN EXISTS (SELECT 1 FROM file_attachment_bindings b
         WHERE b.org_id = u.org_id AND b.environment = u.environment AND b.attachment_id = u.attachment_id) THEN false
       WHEN u.state = 'deleted' OR u.expires_at <= now() THEN true
       ELSE false END AS allowed
       FROM (SELECT $1::text AS org_id, $2::text AS environment, $3::text AS object_key) target
       LEFT JOIN file_upload_chunks c
         ON c.org_id = target.org_id AND c.environment = target.environment AND c.object_key = target.object_key
       LEFT JOIN file_uploads u
         ON u.org_id = c.org_id AND u.environment = c.environment AND u.attachment_id = c.attachment_id`,
    [orgId, environment, objectKey]
  );
  return rows[0]?.allowed === true;
}

export async function listFileUploadCleanup(limit = 100): Promise<FileUploadCleanupRecord[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("invalid cleanup batch size");
  return await query<FileUploadCleanupRecord & Record<string, unknown>>(
    `SELECT org_id AS "orgId", environment, object_key AS "objectKey", reason, attempts,
            last_error_code AS "lastErrorCode"
       FROM file_upload_cleanup cleanup
      WHERE NOT EXISTS (
        SELECT 1 FROM file_upload_chunks c
        JOIN file_uploads u ON u.org_id = c.org_id AND u.environment = c.environment
          AND u.attachment_id = c.attachment_id
        WHERE c.org_id = cleanup.org_id AND c.environment = cleanup.environment AND c.object_key = cleanup.object_key
          AND ((u.state <> 'deleted' AND u.expires_at > now()) OR EXISTS (
            SELECT 1 FROM file_attachment_bindings b
            WHERE b.org_id = u.org_id AND b.environment = u.environment AND b.attachment_id = u.attachment_id
          ))
      )
      ORDER BY cleanup.created_at, cleanup.org_id, cleanup.object_key LIMIT $1`,
    [limit]
  );
}

export async function recordFileUploadCleanupFailure(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly objectKey: string;
  readonly code: string;
}): Promise<void> {
  await query(
    `UPDATE file_upload_cleanup SET attempts = attempts + 1, last_error_code = $4, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND object_key = $3`,
    [input.orgId, input.environment, input.objectKey, input.code.slice(0, 128)]
  );
}

export async function acknowledgeFileUploadCleanup(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly objectKey: string;
}): Promise<void> {
  await query(
    `DELETE FROM file_upload_cleanup WHERE org_id = $1 AND environment = $2 AND object_key = $3`,
    [input.orgId, input.environment, input.objectKey]
  );
}

export async function abortFileUpload(scope: FileUploadScope, attachmentId: string): Promise<boolean> {
  validScope(scope);
  validId(attachmentId);
  return await transaction(async () => {
    const rows = await query<{ state: string }>(
      `SELECT state FROM file_uploads
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3
          AND owner_kind = $4 AND owner_id = $5 FOR UPDATE`,
      [scope.orgId, scope.environment, attachmentId, scope.owner.kind, scope.owner.principalId]
    );
    if (rows[0] === undefined || rows[0].state === "deleted") return false;
    const bindings = await query<{ attachment_id: string }>(
      `SELECT attachment_id FROM file_attachment_bindings
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 LIMIT 1`,
      [scope.orgId, scope.environment, attachmentId]
    );
    if (bindings.length > 0) return false;
    const chunks = await query<{ object_key: string }>(
      `SELECT object_key FROM file_upload_chunks
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3`,
      [scope.orgId, scope.environment, attachmentId]
    );
    for (const chunk of chunks) {
      await query(
        `INSERT INTO file_upload_cleanup (org_id, environment, object_key, reason)
         VALUES ($1, $2, $3, 'aborted') ON CONFLICT DO NOTHING`,
        [scope.orgId, scope.environment, chunk.object_key]
      );
    }
    await query(
      `UPDATE file_uploads SET state = 'deleted', updated_at = now()
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3`,
      [scope.orgId, scope.environment, attachmentId]
    );
    return true;
  });
}

export async function bindAcceptedAttachments(
  scope: AttachmentTurnScope,
  references: readonly { readonly id: string }[]
): Promise<void> {
  validScope(scope);
  if ([scope.sessionId, scope.messageId].some((value) => value.length === 0 || value.length > 256)) throw new TypeError("invalid attachment binding identity");
  const ids = references.map(({ id }) => id);
  if (ids.length > MAX_ATTACHMENTS || new Set(ids).size !== ids.length) throw new TypeError("invalid attachment references");
  ids.forEach(validId);
  const lineage = [...new Set(scope.sourceSessionIds)];
  if (lineage.some((id) => id.length === 0 || id.length > 256)) throw new TypeError("invalid attachment lineage");
  await transaction(async () => {
    for (const attachmentId of [...ids].sort()) {
      const uploads = await query<UploadRow & { ownerKind: string; ownerId: string; expired: boolean }>(
        `SELECT attachment_id AS id, filename, media_type AS "mediaType", bytes, sha256, state,
                owner_kind AS "ownerKind", owner_id AS "ownerId", expires_at <= now() AS expired
           FROM file_uploads
          WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 FOR UPDATE`,
        [scope.orgId, scope.environment, attachmentId]
      );
      const upload = uploads[0];
      if (upload === undefined || upload.state !== "uploaded") throw new Error("attachment not available");
      const owned = upload.ownerKind === scope.owner.kind && upload.ownerId === scope.owner.principalId;
      const prior = !owned && lineage.length > 0 && (await query(
        `SELECT 1 FROM file_attachment_bindings
          WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 AND session_id = ANY($4::text[])
          LIMIT 1`,
        [scope.orgId, scope.environment, attachmentId, lineage]
      )).length > 0;
      const priorOwnerBinding = owned && upload.expired && lineage.length > 0 && (await query(
        `SELECT 1 FROM file_attachment_bindings
          WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 AND session_id = ANY($4::text[])
          LIMIT 1`,
        [scope.orgId, scope.environment, attachmentId, lineage]
      )).length > 0;
      if (owned && upload.expired && !priorOwnerBinding) throw new Error("attachment expired");
      if (!owned && !prior) throw new Error("attachment not available");
      await query(
        `INSERT INTO file_attachment_bindings (org_id, environment, attachment_id, session_id, message_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [scope.orgId, scope.environment, attachmentId, scope.sessionId, scope.messageId]
      );
    }
  });
}

/** Atomically fences a copy worker to one accepted attachment and computer generation. */
export async function claimFileAttachmentCopy(input: {
  readonly scope: FileUploadScope;
  readonly attachmentId: string;
  readonly sessionId: string;
  readonly acceptedSessionIds: readonly string[];
  readonly ownerGeneration: string;
  readonly computerIdentity: string;
  readonly relativePath: string;
  readonly leaseMs?: number;
  readonly force?: boolean;
}): Promise<FileAttachmentCopyClaim> {
  validScope(input.scope);
  validId(input.attachmentId);
  for (const value of [input.sessionId, input.ownerGeneration, input.computerIdentity, input.relativePath]) {
    if (typeof value !== "string" || value.length === 0 || value.length > 1024) throw new TypeError("invalid attachment copy identity");
  }
  const sessionIds = [...new Set(input.acceptedSessionIds)];
  if (!sessionIds.includes(input.sessionId) || sessionIds.some((id) => id.length === 0 || id.length > 256)) {
    throw new TypeError("invalid attachment copy lineage");
  }
  const leaseMs = input.leaseMs ?? 60_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 60_000) throw new TypeError("invalid attachment copy lease");
  return await transaction(async () => {
    const bindings = await query(
      `SELECT 1 FROM file_attachment_bindings
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 AND session_id = ANY($4::text[])
        LIMIT 1`,
      [input.scope.orgId, input.scope.environment, input.attachmentId, sessionIds]
    );
    if (bindings.length === 0) throw new Error("attachment binding unavailable");
    const token = randomUUID();
    const rows = await query<Record<string, unknown> & {
      attachment_id: string; session_id: string; owner_generation: string; computer_identity: string;
      relative_path: string; state: FileAttachmentCopy["state"]; lease_token: string; lease_expires_at: Date;
    }>(
      `INSERT INTO file_attachment_copies
         (org_id, environment, attachment_id, session_id, owner_generation, computer_identity,
          relative_path, state, lease_token, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'copying', $8, now() + ($9::int * interval '1 millisecond'))
       ON CONFLICT (org_id, environment, attachment_id, session_id) DO UPDATE SET
         owner_generation = EXCLUDED.owner_generation, computer_identity = EXCLUDED.computer_identity,
         relative_path = EXCLUDED.relative_path, state = 'copying', lease_token = EXCLUDED.lease_token,
         lease_expires_at = EXCLUDED.lease_expires_at, last_error_code = NULL, updated_at = now()
       WHERE file_attachment_copies.state = 'failed'
          OR file_attachment_copies.owner_generation <> EXCLUDED.owner_generation
          OR file_attachment_copies.computer_identity <> EXCLUDED.computer_identity
          OR file_attachment_copies.state = 'failed'
          OR (file_attachment_copies.state = 'copying' AND file_attachment_copies.lease_expires_at <= now())
          OR $10::boolean
       RETURNING attachment_id, session_id, owner_generation, computer_identity, relative_path, state,
                 lease_token, lease_expires_at`,
      [input.scope.orgId, input.scope.environment, input.attachmentId, input.sessionId, input.ownerGeneration,
        input.computerIdentity, input.relativePath, token, leaseMs, input.force === true]
    );
    if (rows.length > 0) return { kind: "claimed", copy: copyFromRow(rows[0]!) };
    const existing = await query<Record<string, unknown> & {
      attachment_id: string; session_id: string; owner_generation: string; computer_identity: string;
      relative_path: string; state: FileAttachmentCopy["state"]; lease_token: string; lease_expires_at: Date;
    }>(
      `SELECT attachment_id, session_id, owner_generation, computer_identity, relative_path, state,
              lease_token, lease_expires_at FROM file_attachment_copies
        WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 AND session_id = $4 FOR UPDATE`,
      [input.scope.orgId, input.scope.environment, input.attachmentId, input.sessionId]
    );
    const copy = existing[0];
    if (copy === undefined) throw new Error("attachment copy claim failed");
    return { kind: copy.state === "ready" ? "ready" : "busy", copy: copyFromRow(copy) };
  });
}

export async function listFileAttachmentBindings(
  scope: FileUploadScope,
  sessionIds: readonly string[]
): Promise<FileAttachmentBinding[]> {
  validScope(scope);
  const lineage = [...new Set(sessionIds)];
  if (lineage.length === 0 || lineage.some((id) => id.length === 0 || id.length > 256)) return [];
  return await query<FileAttachmentBinding & Record<string, unknown>>(
    `SELECT b.attachment_id AS "attachmentId", b.session_id AS "sessionId", b.message_id AS "messageId"
       FROM file_attachment_bindings b JOIN file_uploads u
         ON u.org_id = b.org_id AND u.environment = b.environment AND u.attachment_id = b.attachment_id
      WHERE b.org_id = $1 AND b.environment = $2 AND b.session_id = ANY($3::text[])
        AND u.state = 'uploaded' ORDER BY b.accepted_at, b.attachment_id`,
    [scope.orgId, scope.environment, lineage]
  );
}

/** The binding join proves lineage access and returns immutable upload metadata in the same snapshot. */
export async function listFileAttachmentUploads(
  scope: FileUploadScope,
  sessionIds: readonly string[]
): Promise<UploadedFile[]> {
  validScope(scope);
  const lineage = [...new Set(sessionIds)];
  if (lineage.length === 0 || lineage.some((id) => id.length === 0 || id.length > 256)) return [];
  const rows = await query<UploadRow>(
    `SELECT u.attachment_id AS id, u.filename, u.media_type AS "mediaType", u.bytes, u.sha256, u.state
       FROM file_attachment_bindings b JOIN file_uploads u
         ON u.org_id = b.org_id AND u.environment = b.environment AND u.attachment_id = b.attachment_id
      WHERE b.org_id = $1 AND b.environment = $2 AND b.session_id = ANY($3::text[])
        AND u.state = 'uploaded' ORDER BY b.accepted_at, b.attachment_id`,
    [scope.orgId, scope.environment, lineage]
  );
  for (const row of rows) validId(row.id);
  return rows.map(fromRow);
}

export async function getFileAttachmentCopy(
  scope: FileUploadScope,
  attachmentId: string,
  sessionId: string
): Promise<FileAttachmentCopy | null> {
  validScope(scope);
  validId(attachmentId);
  if (sessionId.length === 0 || sessionId.length > 256) throw new TypeError("invalid attachment copy session");
  const rows = await query<Record<string, unknown> & {
    attachment_id: string; session_id: string; owner_generation: string; computer_identity: string;
    relative_path: string; state: FileAttachmentCopy["state"]; lease_token: string; lease_expires_at: Date;
  }>(
    `SELECT attachment_id, session_id, owner_generation, computer_identity, relative_path, state,
            lease_token, lease_expires_at FROM file_attachment_copies
      WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 AND session_id = $4`,
    [scope.orgId, scope.environment, attachmentId, sessionId]
  );
  return rows[0] === undefined ? null : copyFromRow(rows[0]);
}

/** A stale worker cannot publish readiness after lease replacement or owner change. */
export async function completeFileAttachmentCopy(input: {
  readonly scope: FileUploadScope;
  readonly attachmentId: string;
  readonly sessionId: string;
  readonly ownerGeneration: string;
  readonly computerIdentity: string;
  readonly leaseToken: string;
  readonly relativePath: string;
}): Promise<boolean> {
  validScope(input.scope);
  validId(input.attachmentId);
  const rows = await query(
    `UPDATE file_attachment_copies SET state = 'ready', relative_path = $7, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 AND session_id = $4
        AND owner_generation = $5 AND computer_identity = $6 AND lease_token = $8
        AND state = 'copying' AND lease_expires_at > now()
      RETURNING true AS updated`,
    [input.scope.orgId, input.scope.environment, input.attachmentId, input.sessionId, input.ownerGeneration,
      input.computerIdentity, input.relativePath, input.leaseToken]
  );
  return rows.length > 0;
}

export async function failFileAttachmentCopy(input: {
  readonly scope: FileUploadScope;
  readonly attachmentId: string;
  readonly sessionId: string;
  readonly leaseToken: string;
  readonly code: string;
}): Promise<void> {
  validScope(input.scope);
  validId(input.attachmentId);
  await query(
    `UPDATE file_attachment_copies SET state = 'failed', last_error_code = $6, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 AND session_id = $4
        AND lease_token = $5 AND state = 'copying'`,
    [input.scope.orgId, input.scope.environment, input.attachmentId, input.sessionId, input.leaseToken, input.code.slice(0, 128)]
  );
}

function copyFromRow(row: Record<string, unknown> & {
  attachment_id: string; session_id: string; owner_generation: string; computer_identity: string;
  relative_path: string; state: FileAttachmentCopy["state"]; lease_token: string; lease_expires_at: Date;
}): FileAttachmentCopy {
  return {
    attachmentId: row.attachment_id, sessionId: row.session_id, ownerGeneration: row.owner_generation,
    computerIdentity: row.computer_identity, relativePath: row.relative_path, state: row.state,
    leaseToken: row.lease_token, leaseExpiresAt: row.lease_expires_at
  };
}
