import { randomUUID } from "node:crypto";
import { query, transaction } from "@puffle/memory";

const MAX_FILE_ID_BYTES = 512;
const MAX_SESSION_ID_BYTES = 256;

export interface ChatFileCopyScope {
  readonly orgId: string;
  readonly environment: string;
}

export interface ChatFileCopy {
  readonly fileId: string;
  readonly sessionId: string;
  readonly ownerGeneration: string;
  readonly computerIdentity: string;
  readonly relativePath: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly digest: string;
  readonly state: "copying" | "ready" | "failed";
  readonly leaseToken: string;
  readonly leaseExpiresAt: Date;
  /** lease_expires_at > now() on the database clock that owns lease decisions. */
  readonly leaseLive: boolean;
  readonly updatedAt: Date;
}

export interface ChatFileCopyClaim {
  readonly kind: "claimed" | "ready" | "busy";
  readonly copy: ChatFileCopy;
}

function validScope(scope: ChatFileCopyScope): void {
  if (scope.orgId.length === 0 || scope.orgId.length > 128) throw new TypeError("invalid copy org");
  if (scope.environment.length === 0 || scope.environment.length > 64) throw new TypeError("invalid copy environment");
}

function validFileId(fileId: string): void {
  if (fileId.length === 0 || fileId.length > MAX_FILE_ID_BYTES) throw new TypeError("invalid copy file id");
}

function validSessionId(sessionId: string): void {
  if (sessionId.length === 0 || sessionId.length > MAX_SESSION_ID_BYTES) throw new TypeError("invalid copy session");
}

interface CopyRow {
  file_id: string;
  session_id: string;
  owner_generation: string;
  computer_identity: string;
  relative_path: string;
  filename: string;
  media_type: string;
  bytes: number;
  digest: string;
  state: ChatFileCopy["state"];
  lease_token: string;
  lease_expires_at: Date;
  lease_live: boolean;
  updated_at: Date;
}

const COPY_COLUMNS = `file_id, session_id, owner_generation, computer_identity, relative_path,
  filename, media_type, bytes, digest, state, lease_token, lease_expires_at, updated_at`;

function copyFromRow(row: CopyRow): ChatFileCopy {
  return {
    fileId: row.file_id,
    sessionId: row.session_id,
    ownerGeneration: row.owner_generation,
    computerIdentity: row.computer_identity,
    relativePath: row.relative_path,
    filename: row.filename,
    mediaType: row.media_type,
    bytes: Number(row.bytes),
    digest: row.digest,
    state: row.state,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at,
    leaseLive: row.lease_live,
    updatedAt: row.updated_at
  };
}

/**
 * Atomically claim a chat file working copy. Unlike file_attachment_copies the
 * accepted chat message itself is the binding, so there is no separate binding
 * row to consult; a fresh claim always replaces a failed, stale-identity, or
 * expired-lease row, and `force` re-claims a missing file on the same computer.
 */
export async function claimChatFileCopy(input: {
  readonly scope: ChatFileCopyScope;
  readonly fileId: string;
  readonly sessionId: string;
  readonly ownerGeneration: string;
  readonly computerIdentity: string;
  readonly relativePath: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly digest: string;
  readonly leaseMs: number;
  readonly force?: boolean;
}): Promise<ChatFileCopyClaim> {
  validScope(input.scope);
  validFileId(input.fileId);
  validSessionId(input.sessionId);
  const leaseMs = input.leaseMs;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 60_000) {
    throw new TypeError("invalid chat file copy lease");
  }
  const token = randomUUID();
  return await transaction(async () => {
    const rows = await query<CopyRow>(
      `INSERT INTO chat_file_copies
         (org_id, environment, file_id, session_id, owner_generation, computer_identity,
          relative_path, filename, media_type, bytes, digest, state, lease_token, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'copying', $12,
               now() + ($13::int * interval '1 millisecond'))
       ON CONFLICT (org_id, environment, file_id, session_id) DO UPDATE SET
         owner_generation = EXCLUDED.owner_generation, computer_identity = EXCLUDED.computer_identity,
         relative_path = EXCLUDED.relative_path, filename = EXCLUDED.filename,
         media_type = EXCLUDED.media_type, bytes = EXCLUDED.bytes, digest = EXCLUDED.digest,
         state = 'copying', lease_token = EXCLUDED.lease_token,
         lease_expires_at = EXCLUDED.lease_expires_at, last_error_code = NULL, updated_at = now()
       WHERE chat_file_copies.state = 'failed'
          OR chat_file_copies.owner_generation <> EXCLUDED.owner_generation
          OR chat_file_copies.computer_identity <> EXCLUDED.computer_identity
          OR (chat_file_copies.state = 'copying' AND chat_file_copies.lease_expires_at <= now())
          OR $14::boolean
       RETURNING ${COPY_COLUMNS}, lease_expires_at > now() AS lease_live`,
      [input.scope.orgId, input.scope.environment, input.fileId, input.sessionId,
        input.ownerGeneration, input.computerIdentity, input.relativePath, input.filename,
        input.mediaType, input.bytes, input.digest, token, leaseMs, input.force === true]
    );
    if (rows.length > 0) return { kind: "claimed", copy: copyFromRow(rows[0]!) };
    const existing = await query<CopyRow>(
      `SELECT ${COPY_COLUMNS}, lease_expires_at > now() AS lease_live FROM chat_file_copies
        WHERE org_id = $1 AND environment = $2 AND file_id = $3 AND session_id = $4 FOR UPDATE`,
      [input.scope.orgId, input.scope.environment, input.fileId, input.sessionId]
    );
    const copy = existing[0];
    if (copy === undefined) throw new Error("chat file copy claim failed");
    return { kind: copy.state === "ready" ? "ready" : "busy", copy: copyFromRow(copy) };
  });
}

/** A stale worker cannot publish readiness after lease replacement or owner change. */
export async function completeChatFileCopy(input: {
  readonly scope: ChatFileCopyScope;
  readonly fileId: string;
  readonly sessionId: string;
  readonly ownerGeneration: string;
  readonly computerIdentity: string;
  readonly leaseToken: string;
  readonly relativePath: string;
}): Promise<boolean> {
  validScope(input.scope);
  validFileId(input.fileId);
  validSessionId(input.sessionId);
  const rows = await query(
    `UPDATE chat_file_copies SET state = 'ready', relative_path = $7, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND file_id = $3 AND session_id = $4
        AND owner_generation = $5 AND computer_identity = $6 AND lease_token = $8
        AND state = 'copying' AND lease_expires_at > now()
      RETURNING true AS updated`,
    [input.scope.orgId, input.scope.environment, input.fileId, input.sessionId,
      input.ownerGeneration, input.computerIdentity, input.relativePath, input.leaseToken]
  );
  return rows.length > 0;
}

/** Advance fair review order only for the ready copy the worker just verified. */
export async function reviewChatFileCopy(input: {
  readonly scope: ChatFileCopyScope;
  readonly fileId: string;
  readonly sessionId: string;
  readonly ownerGeneration: string;
  readonly computerIdentity: string;
  readonly leaseToken: string;
}): Promise<boolean> {
  validScope(input.scope);
  validFileId(input.fileId);
  validSessionId(input.sessionId);
  const rows = await query(
    `UPDATE chat_file_copies SET updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND file_id = $3 AND session_id = $4
        AND owner_generation = $5 AND computer_identity = $6 AND lease_token = $7
        AND state = 'ready'
      RETURNING true AS updated`,
    [input.scope.orgId, input.scope.environment, input.fileId, input.sessionId,
      input.ownerGeneration, input.computerIdentity, input.leaseToken]
  );
  return rows.length > 0;
}

export async function failChatFileCopy(input: {
  readonly scope: ChatFileCopyScope;
  readonly fileId: string;
  readonly sessionId: string;
  readonly leaseToken: string;
  readonly code: string;
}): Promise<void> {
  validScope(input.scope);
  validFileId(input.fileId);
  validSessionId(input.sessionId);
  await query(
    `UPDATE chat_file_copies SET state = 'failed', last_error_code = $6, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND file_id = $3 AND session_id = $4
        AND lease_token = $5 AND state = 'copying'`,
    [input.scope.orgId, input.scope.environment, input.fileId, input.sessionId, input.leaseToken,
      input.code.slice(0, 128)]
  );
}

export async function getChatFileCopy(
  scope: ChatFileCopyScope,
  fileId: string,
  sessionId: string
): Promise<ChatFileCopy | null> {
  validScope(scope);
  validFileId(fileId);
  validSessionId(sessionId);
  const rows = await query<CopyRow>(
    `SELECT ${COPY_COLUMNS}, lease_expires_at > now() AS lease_live FROM chat_file_copies
      WHERE org_id = $1 AND environment = $2 AND file_id = $3 AND session_id = $4`,
    [scope.orgId, scope.environment, fileId, sessionId]
  );
  return rows[0] === undefined ? null : copyFromRow(rows[0]);
}

/** Copies made for any session in a chat lineage, newest first per file. */
export async function listChatFileCopies(
  scope: ChatFileCopyScope,
  sessionIds: readonly string[]
): Promise<ChatFileCopy[]> {
  validScope(scope);
  const lineage = [...new Set(sessionIds)];
  if (lineage.length === 0 || lineage.some((id) => id.length === 0 || id.length > MAX_SESSION_ID_BYTES)) {
    return [];
  }
  const rows = await query<CopyRow>(
    `SELECT ${COPY_COLUMNS}, lease_expires_at > now() AS lease_live FROM chat_file_copies
      WHERE org_id = $1 AND environment = $2 AND session_id = ANY($3::text[])
      ORDER BY updated_at`,
    [scope.orgId, scope.environment, lineage]
  );
  return rows.map(copyFromRow);
}
