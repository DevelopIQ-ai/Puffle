import { query, transaction } from "./db";

export interface ChatImageIdentity {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly callId: string;
}

/** A reference is published only after its private object has been written. */
export interface ChatImage extends ChatImageIdentity {
  readonly objectKey: string;
  readonly digest: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sandboxPath?: string;
}

export interface ChatImageOcrKey {
  readonly orgId: string;
  readonly environment: string;
  readonly digest: string;
  readonly version: string;
}

function ocrKeyValues(input: ChatImageOcrKey): string[] {
  if (input.orgId.length === 0 || input.orgId.length > 256 || input.environment.length === 0 || input.environment.length > 256
    || !/^[a-f0-9]{64}$/.test(input.digest) || !/^[a-zA-Z0-9_.-]{1,64}$/.test(input.version)) {
    throw new Error("invalid chat image OCR key");
  }
  return [input.orgId, input.environment, input.digest, input.version];
}

/** Derived OCR is read only after the runtime authorizes and verifies the image bytes. */
export async function getChatImageOcr(input: ChatImageOcrKey): Promise<{ text: string | null } | null> {
  const rows = await query<{ text: string | null } & Record<string, unknown>>(
    `SELECT ocr_text AS text FROM chat_images
      WHERE org_id = $1 AND environment = $2 AND digest = $3 AND ocr_version = $4
        AND media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp') LIMIT 1`, ocrKeyValues(input)
  );
  return rows[0] ?? null;
}

/** Updates existing immutable images only; deletion cannot resurrect cached customer content. */
export async function writeChatImageOcr(input: ChatImageOcrKey & { readonly text: string | null }): Promise<boolean> {
  if (input.text !== null && (typeof input.text !== "string" || input.text.length > 12000)) throw new Error("invalid chat image OCR text");
  const rows = await query<{ digest: string } & Record<string, unknown>>(
    `UPDATE chat_images SET ocr_version = $4, ocr_text = $5
      WHERE org_id = $1 AND environment = $2 AND digest = $3
        AND media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp') RETURNING digest`,
    [...ocrKeyValues(input), input.text]
  );
  return rows.length > 0;
}

function identityValues(input: ChatImageIdentity): string[] {
  const values = [input.orgId, input.environment, input.sourceSessionId, input.turnId, input.callId];
  if (values.some((value) => value.length === 0 || value.length > 256)) throw new Error("invalid chat image identity");
  return values;
}

export async function getChatImage(input: ChatImageIdentity): Promise<ChatImage | null> {
  const result = await query<ChatImage & Record<string, unknown>>(
    `SELECT org_id AS "orgId", environment, source_session_id AS "sourceSessionId",
            turn_id AS "turnId", call_id AS "callId", object_key AS "objectKey",
            digest, media_type AS "mediaType", bytes, sandbox_path AS "sandboxPath"
       FROM chat_images
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND turn_id = $4 AND call_id = $5`,
    identityValues(input)
  );
  const image = result[0];
  if (image === undefined) return null;
  if (image.sandboxPath === null) {
    const { sandboxPath: _sandboxPath, ...withoutSandboxPath } = image;
    return withoutSandboxPath;
  }
  return image;
}

/** Finds one durable generated image only inside the caller's already-trusted chat lineage. */
export async function findChatImageByCallId(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
  readonly callId: string;
}): Promise<ChatImage | null> {
  const sourceSessionIds = [...new Set(input.sourceSessionIds)];
  if (
    input.orgId.length === 0 || input.orgId.length > 256
    || input.environment.length === 0 || input.environment.length > 256
    || input.callId.length === 0 || input.callId.length > 256
    || sourceSessionIds.length === 0 || sourceSessionIds.some((value) => value.length === 0 || value.length > 256)
  ) throw new Error("invalid chat image identity");
  const result = await query<ChatImage & Record<string, unknown>>(
    `SELECT org_id AS "orgId", environment, source_session_id AS "sourceSessionId",
            turn_id AS "turnId", call_id AS "callId", object_key AS "objectKey",
            digest, media_type AS "mediaType", bytes, sandbox_path AS "sandboxPath"
       FROM chat_images
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[]) AND call_id = $4
      ORDER BY created_at DESC, turn_id DESC
      LIMIT 1`,
    [input.orgId, input.environment, sourceSessionIds, input.callId]
  );
  const image = result[0];
  if (image === undefined) return null;
  if (image.sandboxPath === null) {
    const { sandboxPath: _sandboxPath, ...withoutSandboxPath } = image;
    return withoutSandboxPath;
  }
  return image;
}

export async function listRestorableChatImages(input: Pick<ChatImageIdentity,
  "orgId" | "environment" | "sourceSessionId">): Promise<ChatImage[]> {
  const values = [input.orgId, input.environment, input.sourceSessionId];
  if (values.some((value) => value.length === 0 || value.length > 256)) throw new Error("invalid chat image identity");
  return await query<ChatImage & Record<string, unknown>>(
    `SELECT DISTINCT ON (sandbox_path)
            org_id AS "orgId", environment, source_session_id AS "sourceSessionId",
            turn_id AS "turnId", call_id AS "callId", object_key AS "objectKey",
            digest, media_type AS "mediaType", bytes, sandbox_path AS "sandboxPath"
       FROM chat_images
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
        AND sandbox_path IS NOT NULL
      ORDER BY sandbox_path, created_at DESC, turn_id DESC, call_id DESC`,
    values
  );
}

/**
 * A browser may upload an image while its first chat is still known only by a
 * draft key. Once Eve gives that chat its durable session id, keep the same
 * immutable image record but bind it to the chat that actually owns it.
 */
export async function moveChatImagesToSession(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly draftKey: string;
  readonly sessionId: string;
}): Promise<void> {
  const values = [input.orgId, input.environment, input.draftKey, input.sessionId];
  if (values.some((value) => value.length === 0 || value.length > 256)) {
    throw new Error("invalid chat image identity");
  }
  await transaction(async () => {
    await lockChatImageDraft({ ...input, sourceSessionId: input.draftKey });
    await query(
      `UPDATE chat_images
          SET source_session_id = $4
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3`,
      values
    );
  });
}

/** Removes uploads only while the verified member's draft has no accepted chat. */
export async function removeUnclaimedUploadedChatImages(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly draftKey: string;
  readonly principalId: string;
}): Promise<string[] | null> {
  const { orgId, environment, draftKey, principalId } = input;
  if ([orgId, environment, draftKey, principalId].some((value) => value.length === 0 || value.length > 256)) {
    throw new Error("invalid chat image draft");
  }
  return await transaction(async () => {
    const drafts = await query<{ state: string; session_id: string | null }>(
      `SELECT state, session_id FROM console_chat_drafts
        WHERE org_id = $1 AND draft_key = $2 AND principal_id = $3 FOR UPDATE`,
      [orgId, draftKey, principalId]
    );
    if (drafts[0] === undefined || drafts[0].session_id !== null || drafts[0].state === "accepted") return null;
    // Chat acceptance locks the draft row before taking the image lock too.
    await lockChatImageDraft({ orgId, environment, sourceSessionId: draftKey });
    const claimed = await query<{ session_id: string }>(
      `SELECT session_id FROM console_chats
        WHERE org_id = $1 AND environment = $2 AND draft_key = $3 LIMIT 1`,
      [orgId, environment, draftKey]
    );
    if (claimed.length > 0) return null;
    await query(
      `UPDATE console_chat_drafts SET state = 'rejected', updated_at = now()
        WHERE org_id = $1 AND draft_key = $2 AND principal_id = $3`,
      [orgId, draftKey, principalId]
    );
    const removed = await query<{ object_key: string }>(
      `DELETE FROM chat_images
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
          AND turn_id IN ('uploaded-attachment', 'uploaded-file-chunk')
        RETURNING object_key`,
      [orgId, environment, draftKey]
    );
    for (const row of removed) {
      await query(
        `INSERT INTO chat_image_blob_cleanup (org_id, environment, draft_key, principal_id, object_key)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [orgId, environment, draftKey, principalId, row.object_key]
      );
    }
    const pending = await query<{ object_key: string }>(
      `SELECT object_key FROM chat_image_blob_cleanup
        WHERE org_id = $1 AND environment = $2 AND draft_key = $3 AND principal_id = $4`,
      [orgId, environment, draftKey, principalId]
    );
    return pending.map((row) => row.object_key);
  });
}

/** Acknowledge only the blob whose delete succeeded; failures keep their durable retry key. */
export async function acknowledgeCleanedChatImageBlob(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly draftKey: string;
  readonly objectKey: string;
}): Promise<void> {
  await query(
    `DELETE FROM chat_image_blob_cleanup
      WHERE org_id = $1 AND environment = $2 AND draft_key = $3 AND object_key = $4`,
    [input.orgId, input.environment, input.draftKey, input.objectKey]
  );
}

function draftLockKey(input: Pick<ChatImageIdentity, "orgId" | "environment" | "sourceSessionId">): string {
  return JSON.stringify([input.orgId, input.environment, input.sourceSessionId]);
}

/** Promotion and late registration share this lock so no attachment is stranded on a draft key. */
async function lockChatImageDraft(input: Pick<ChatImageIdentity, "orgId" | "environment" | "sourceSessionId">): Promise<void> {
  await query("SELECT pg_advisory_xact_lock(hashtext($1))", [draftLockKey(input)]);
}

async function resolvedChatImageSourceSessionId(input: ChatImageIdentity): Promise<string> {
  const chats = await query<{ sessionId: string }>(
    `SELECT session_id AS "sessionId"
       FROM console_chats
      WHERE org_id = $1 AND environment = $2 AND draft_key = $3
      LIMIT 1`,
    [input.orgId, input.environment, input.sourceSessionId]
  );
  return chats[0]?.sessionId ?? input.sourceSessionId;
}

/** Retries can publish the same object; they cannot replace a completed image. */
export async function writeChatImage(input: ChatImage): Promise<void> {
  identityValues(input);
  if (input.sandboxPath !== undefined && (input.sandboxPath.length === 0 || input.sandboxPath.length > 1000)) {
    throw new Error("invalid chat image sandbox path");
  }
  await transaction(async () => {
    await lockChatImageDraft(input);
    const sourceSessionId = await resolvedChatImageSourceSessionId(input);
    if ((input.turnId === "uploaded-attachment" || input.turnId === "uploaded-file-chunk") && sourceSessionId === input.sourceSessionId
      && input.sourceSessionId.startsWith("draft-")) {
      const drafts = await query<{ state: string }>(
        `SELECT state FROM console_chat_drafts WHERE org_id = $1 AND draft_key = $2`,
        [input.orgId, input.sourceSessionId]
      );
      if (drafts[0]?.state === "rejected" || drafts[0]?.state === "expired") {
        throw new Error("chat image draft unavailable");
      }
    }
    const result = await query(
      `INSERT INTO chat_images (org_id, environment, source_session_id, turn_id, call_id, object_key, digest, media_type, bytes, sandbox_path)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (org_id, environment, source_session_id, turn_id, call_id) DO UPDATE
         SET object_key = chat_images.object_key
         WHERE chat_images.object_key = EXCLUDED.object_key AND chat_images.digest = EXCLUDED.digest
           AND chat_images.media_type = EXCLUDED.media_type AND chat_images.bytes = EXCLUDED.bytes
           AND chat_images.sandbox_path IS NOT DISTINCT FROM EXCLUDED.sandbox_path
       RETURNING call_id`,
      [input.orgId, input.environment, sourceSessionId, input.turnId, input.callId,
        input.objectKey, input.digest, input.mediaType, input.bytes, input.sandboxPath ?? null]
    );
    if (result.length === 0) throw new Error("conflicting chat image");
  });
}

type BackfillIdentity = Pick<ChatImageIdentity, "orgId" | "environment" | "sourceSessionId">;

export async function getChatImageBackfillPosition(input: BackfillIdentity): Promise<number> {
  const rows = await query<{ next_event_index: string }>(
    `SELECT next_event_index FROM chat_image_backfill_progress
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3`,
    [input.orgId, input.environment, input.sourceSessionId]
  );
  return Number(rows[0]?.next_event_index ?? 0);
}

/** Advance only after every image in the scanned slice has been published. */
export async function advanceChatImageBackfill(input: BackfillIdentity, nextEventIndex: number): Promise<void> {
  if (!Number.isSafeInteger(nextEventIndex) || nextEventIndex < 0) throw new Error("invalid image backfill position");
  await query(
    `INSERT INTO chat_image_backfill_progress (org_id, environment, source_session_id, next_event_index)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (org_id, environment, source_session_id) DO UPDATE
       SET next_event_index = GREATEST(chat_image_backfill_progress.next_event_index, EXCLUDED.next_event_index),
           updated_at = now()`,
    [input.orgId, input.environment, input.sourceSessionId, nextEventIndex]
  );
}
