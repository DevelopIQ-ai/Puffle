import { query } from "./db";
import type { PoolClient } from "pg";

export const AUTOMATION_RUN_ARTIFACT_LIMIT = 10;

export interface ChatArtifactIdentity {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly callId: string;
}

/** A reference is published only after its private object has been written. */
export interface ChatArtifact extends ChatArtifactIdentity {
  readonly objectKey: string;
  readonly digest: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
}

function identityValues(input: ChatArtifactIdentity): string[] {
  const values = [input.orgId, input.environment, input.sourceSessionId, input.turnId, input.callId];
  if (values.some((value) => value.length === 0 || value.length > 256)) throw new Error("invalid chat artifact identity");
  return values;
}

export async function getChatArtifact(input: ChatArtifactIdentity): Promise<ChatArtifact | null> {
  const result = await query<ChatArtifact>(
    `SELECT org_id AS "orgId", environment, source_session_id AS "sourceSessionId",
            turn_id AS "turnId", call_id AS "callId", object_key AS "objectKey",
            digest, filename, media_type AS "mediaType", bytes
       FROM chat_artifacts
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND turn_id = $4 AND call_id = $5`,
    identityValues(input)
  );
  return result[0] ?? null;
}

export async function listChatArtifacts(input: { orgId: string; environment: string; sourceSessionId: string; createdAfter?: Date }, client?: PoolClient): Promise<ChatArtifact[]> {
  if (input.orgId.length === 0 || input.environment.length === 0 || input.sourceSessionId.length === 0) {
    throw new Error("invalid chat artifact scope");
  }
  const read = (sql: string, values: unknown[]): Promise<ChatArtifact[]> => client === undefined
    ? query<ChatArtifact>(sql, values) : client.query<ChatArtifact>(sql, values).then(result => result.rows);
  if (input.createdAfter !== undefined) {
    return read(
      `SELECT org_id AS "orgId", environment, source_session_id AS "sourceSessionId",
              turn_id AS "turnId", call_id AS "callId", object_key AS "objectKey",
              digest, filename, media_type AS "mediaType", bytes
         FROM chat_artifacts
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND created_at >= $4
        ORDER BY created_at, turn_id, call_id`,
      [input.orgId, input.environment, input.sourceSessionId, input.createdAfter]
    );
  }
  return read(
    `SELECT org_id AS "orgId", environment, source_session_id AS "sourceSessionId",
            turn_id AS "turnId", call_id AS "callId", object_key AS "objectKey",
            digest, filename, media_type AS "mediaType", bytes
       FROM chat_artifacts
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
      ORDER BY created_at, turn_id, call_id`,
    [input.orgId, input.environment, input.sourceSessionId]
  );
}

/** Newest delivered copy per filename, across server-verified source sessions. */
export async function listLatestChatArtifacts(input: { orgId: string; environment: string; sourceSessionIds: readonly string[] }): Promise<ChatArtifact[]> {
  if (!input.orgId || !input.environment || input.sourceSessionIds.length === 0
    || input.sourceSessionIds.some(id => typeof id !== "string" || !id || id.length > 256)) throw new Error("invalid chat artifact scope");
  return query<ChatArtifact>(
    `SELECT org_id AS "orgId",environment,source_session_id AS "sourceSessionId",turn_id AS "turnId",call_id AS "callId",
            object_key AS "objectKey",digest,filename,media_type AS "mediaType",bytes
       FROM (SELECT DISTINCT ON (filename) * FROM chat_artifacts
         WHERE org_id=$1 AND environment=$2 AND source_session_id=ANY($3::text[])
         ORDER BY filename,created_at DESC,turn_id DESC,call_id DESC,source_session_id DESC) latest
      ORDER BY created_at,turn_id,call_id,source_session_id`,
    [input.orgId, input.environment, [...new Set(input.sourceSessionIds)]]
  );
}

/** Retries can publish the same object; they cannot replace a completed file. */
export async function writeChatArtifact(input: ChatArtifact): Promise<void> {
  if (input.filename.length === 0 || input.filename.length > 255 || input.mediaType.length === 0 || input.mediaType.length > 255) {
    throw new Error("invalid chat artifact metadata");
  }
  const result = await query(
    `INSERT INTO chat_artifacts (org_id, environment, source_session_id, turn_id, call_id, object_key, digest, filename, media_type, bytes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (org_id, environment, source_session_id, turn_id, call_id) DO UPDATE
       SET object_key = chat_artifacts.object_key
       WHERE chat_artifacts.object_key = EXCLUDED.object_key AND chat_artifacts.digest = EXCLUDED.digest
         AND chat_artifacts.filename = EXCLUDED.filename AND chat_artifacts.media_type = EXCLUDED.media_type
         AND chat_artifacts.bytes = EXCLUDED.bytes
     RETURNING call_id`,
    [...identityValues(input), input.objectKey, input.digest, input.filename, input.mediaType, input.bytes]
  );
  if (result.length === 0) throw new Error("conflicting chat artifact");
}
