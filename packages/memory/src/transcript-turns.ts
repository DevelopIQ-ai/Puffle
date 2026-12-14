import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import { appendChatLogEntry, appendStoredTurnsToChatLog, chatLogEntryKey, deleteChatLog, resolveChatKey } from "./chat-log";
import { query, transaction } from "./db";
import { agentAvatarPath, agentAvatarShape, agentAvatarTone } from "./agent-avatar-tone";

// Keep existing history readable. Reducer changes must not force every stored
// chat into a new projection namespace without an explicit migration.
export const TERMINAL_TURN_PROJECTION_VERSION = 1;
export const TERMINAL_TURN_PAYLOAD_SCHEMA = "puffle-terminal-turn/v1" as const;
/** Envelopes written before the rename. Still readable, never written again. */
export const LEGACY_TERMINAL_TURN_PAYLOAD_SCHEMA = "grell-terminal-turn/v1" as const;
/** Coverage marker for a source with no Eve events; a later real turn may replace it. */
const EMPTY_TRANSCRIPT_COVERAGE_TURN_ID = "__empty_transcript__";

export type TerminalTurnPayloadSchema =
  | typeof TERMINAL_TURN_PAYLOAD_SCHEMA
  | typeof LEGACY_TERMINAL_TURN_PAYLOAD_SCHEMA;

export type TerminalTurnState = "completed" | "failed" | "cancelled";

export interface TerminalTurnPayload {
  readonly schema: TerminalTurnPayloadSchema;
  /** Monotone compact progress revision; absent once the turn has ended. */
  readonly progressRevision?: number;
  /** Set when the turn was synthesized rather than projected from a stream,
   * like an agent's reply delivered into a chat it did not run in. */
  readonly agentReply?: boolean;
  readonly agentAvatarPath?: string;
  readonly artifacts: readonly Record<string, unknown>[];
}

export interface TerminalTurnWrite {
  readonly orgId: string;
  readonly environment: string;
  /** The current chat whose server-owned lineage contains `sourceSessionId`. */
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly projectionVersion: number;
  readonly turnSequence: number;
  readonly state: TerminalTurnState;
  readonly terminalAt: Date | null;
  readonly sourceStartIndex: number | null;
  readonly sourceEndIndex: number | null;
  readonly payload: TerminalTurnPayload;
}

export interface TranscriptTurnCoverageAdvance {
  readonly sourceEndIndex: number;
  readonly turnSequence: number;
  readonly turnId: string;
  readonly terminalTurnCount: number;
  readonly payloadBytes: number;
}

export interface TerminalTurnWriteOptions {
  readonly coverage?: TranscriptTurnCoverageAdvance;
  /**
   * The saved progress revision this ending was built from. When the turn's
   * saved progress has a different revision by the time the ending is
   * written, nothing is written and the outcome is `stale_progress`.
   */
  readonly savedProgressRevision?: number;
}

export type TerminalTurnWriteOutcome =
  | { readonly status: "written" | "duplicate"; readonly payloadBytes: number }
  | { readonly status: "missing_chat" | "revoked" | "stale_progress"; readonly payloadBytes: 0 };

export interface TerminalTurnRow {
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly projectionVersion: number;
  readonly turnSequence: number;
  readonly sourceTurnSequence?: number;
  readonly state: TerminalTurnState;
  readonly terminalAt: Date | null;
  readonly sourceStartIndex: number | null;
  readonly sourceEndIndex: number | null;
  readonly payload: TerminalTurnPayload;
  readonly payloadHash: string;
  readonly payloadBytes: number;
  /** The current chat revision whose settled turn this row proves. */
  readonly authoritativeAt?: Date;
}

export interface TranscriptTurnCoverage {
  readonly sourceEndIndex: number;
  readonly turnSequence: number;
  readonly turnId: string;
  readonly terminalTurnCount: number;
  readonly payloadBytes: number;
  readonly readiness: TranscriptTurnReadiness;
}

export interface TranscriptProjectionRecoveryClaim {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly runSequence: number;
  readonly runStatus?: string;
  readonly attemptCount: number;
  readonly leaseToken: string;
  /**
   * The one raw read credential of this claim, held only by the claimant. It
   * admits exactly GET /eve/v1/session/<sourceSessionId>/stream while the
   * lease is active; the row stores only its hash. It is never persisted,
   * logged, or checkpointed.
   */
  readonly capabilityToken: string;
}

export type TranscriptTurnReadiness = "partial" | "ready" | "retryable_failure";

export interface TerminalTurnPageCursor {
  readonly lineageIndex: number;
  readonly turnSequence: number;
  readonly turnId: string;
}

export interface TerminalTranscriptTurnPage {
  readonly readiness: TranscriptTurnReadiness | "revoked";
  /** One trusted lineage source whose bounded reconciliation can advance this page. */
  readonly rebuildSourceSessionId: string | null;
  readonly coverage: {
    readonly coveredSessions: number;
    readonly totalSessions: number;
  };
  readonly turns: readonly (TerminalTurnRow & { readonly lineageIndex: number })[];
  readonly hasMore: boolean;
  readonly nextPosition: TerminalTurnPageCursor | null;
}

export interface StoredTerminalTranscriptTurnPage {
  readonly revoked: boolean;
  /** False while a source has unverified legacy history or missing expected turns. */
  readonly complete: boolean;
  readonly rebuildSourceSessionId: string | null;
  readonly turns: TerminalTranscriptTurnPage["turns"];
  readonly hasMore: boolean;
  readonly nextPosition: TerminalTurnPageCursor | null;
}

/** Authorization-safe stored-history availability without reading terminal payloads. */
export interface StoredTerminalTranscriptCompleteness {
  readonly revoked: boolean;
  readonly complete: boolean;
  readonly rebuildSourceSessionId: string | null;
}

export interface TranscriptTurnBackfillProgress {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly capturedTailIndex: number;
  readonly nextEventIndex: number;
  readonly recoveryGeneration: number;
  readonly recoveryAlgorithm: number;
  readonly publicationCursor: number;
  readonly reducerState: unknown;
  readonly readiness: TranscriptTurnReadiness;
  readonly lastTerminalEndIndex: number | null;
  readonly lastTerminalSequence: number | null;
  readonly lastTerminalTurnId: string | null;
  readonly terminalTurnCount: number;
  readonly payloadBytes: number;
  readonly leaseToken: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: Date | null;
  readonly lastErrorCode: string | null;
  readonly updatedAt: Date;
}

export type TranscriptTurnBackfillStatus = Pick<
  TranscriptTurnBackfillProgress,
  | "capturedTailIndex"
  | "nextEventIndex"
  | "recoveryGeneration"
  | "recoveryAlgorithm"
  | "publicationCursor"
  | "readiness"
  | "terminalTurnCount"
  | "payloadBytes"
  | "lastErrorCode"
  | "updatedAt"
>;

export type TranscriptTurnBackfillClaim =
  | ({ readonly status: "claimed"; readonly phase: "scanning" | "publishing" } & TranscriptTurnBackfillProgress & {
    readonly leaseToken: string;
    readonly leaseExpiresAt: Date;
  })
  | { readonly status: "busy" | "ready" | "missing_chat" | "revoked" };

export type TranscriptTurnBackfillCommitOutcome =
  | "partial"
  | "ready"
  | "lease_lost"
  | "missing_chat"
  | "revoked";

export type TranscriptTurnBackfillStagedTurn = Omit<
  TerminalTurnWrite,
  | "orgId"
  | "environment"
  | "chatSessionId"
  | "sourceSessionId"
  | "projectionVersion"
  | "sourceStartIndex"
  | "sourceEndIndex"
> & {
  readonly sourceStartIndex: number;
  readonly sourceEndIndex: number;
};

export type TranscriptTurnWriteHookPoint = "after_scope_validation" | "after_turn_write" | "after_commit";
type TranscriptTurnWriteHook = (point: TranscriptTurnWriteHookPoint) => void | Promise<void>;
let writeHookForTest: TranscriptTurnWriteHook | undefined;
type TranscriptTurnReadHook = () => void | Promise<void>;
let readHookForTest: TranscriptTurnReadHook | undefined;

const MAX_TRANSCRIPT_RECOVERY_LEASE_SECONDS = 5 * 60;
const MAX_TRANSCRIPT_RECOVERY_DELAY_SECONDS = 60 * 60;

/** Claims overdue history, or one verified terminal chat before its sweep deadline. */
export async function claimTranscriptProjectionRecovery(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly projectionVersion: number;
  readonly leaseSeconds: number;
  readonly chatSessionId?: string;
  /** Canonical terminal event observed before advisory run-status persistence. */
  readonly terminalSequence?: number;
}): Promise<TranscriptProjectionRecoveryClaim | null> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  if (input.chatSessionId !== undefined) requireText("chatSessionId", input.chatSessionId);
  if (input.terminalSequence !== undefined) {
    requireNonnegativeInteger("terminalSequence", input.terminalSequence);
    if (input.chatSessionId === undefined) throw new Error("terminalSequence requires chatSessionId");
  }
  if (!Number.isSafeInteger(input.projectionVersion) || input.projectionVersion < 1) {
    throw new Error("projectionVersion must be a positive safe integer");
  }
  if (!Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 1
    || input.leaseSeconds > MAX_TRANSCRIPT_RECOVERY_LEASE_SECONDS) {
    throw new Error(`leaseSeconds must be between 1 and ${MAX_TRANSCRIPT_RECOVERY_LEASE_SECONDS}`);
  }
  const leaseToken = randomUUID();
  const capabilityToken = `ptr_${randomBytes(32).toString("base64url")}`;
  const capabilityHash = createHash("sha256").update(capabilityToken).digest("hex");
  const claimCandidate = () => transaction(async (client) => {
    const rows = await client.query<{
      org_id: string;
      environment: string;
      session_id: string;
      prior_session_ids: unknown;
      prior_session_run_sequences: unknown;
      transcript_projection_version: number | null;
      run_status: string;
      run_sequence: string;
      stop_requested_sequence: string | null;
      transcript_recovery_attempts: number;
    }>(
      `WITH candidate AS (
       SELECT session_id
         FROM console_chats
        WHERE org_id = $1
          AND environment = $2
          AND ($6::text IS NULL OR session_id = $6)
          AND (
            ($6::text IS NOT NULL AND (transcript_projection_version = $3 OR transcript_projection_version IS NULL))
            OR
            (transcript_projection_version = $3 AND transcript_recovery_due_at <= now())
            OR (transcript_projection_version IS NULL AND run_status IN ('done', 'failed', 'waiting')
                AND (transcript_recovery_due_at IS NULL OR transcript_recovery_due_at <= now()))
          )
          AND (
            transcript_recovery_lease_token IS NULL
            OR transcript_recovery_lease_expires_at <= now()
          )
          AND NOT EXISTS (
            SELECT 1 FROM transcript_turn_projection_revocations revoked
             WHERE revoked.org_id = console_chats.org_id
               AND revoked.environment = console_chats.environment
               AND revoked.source_session_id = console_chats.session_id
          )
        ORDER BY COALESCE(transcript_recovery_due_at, created_at), session_id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE console_chats chat SET
       transcript_recovery_due_at = COALESCE(chat.transcript_recovery_due_at, now()),
       transcript_recovery_lease_token = $4,
       transcript_recovery_lease_expires_at = now() + ($5 * interval '1 second')
      FROM candidate
     WHERE chat.org_id = $1 AND chat.session_id = candidate.session_id
     RETURNING chat.org_id, chat.environment, chat.session_id, chat.prior_session_ids,
               chat.prior_session_run_sequences, chat.transcript_projection_version,
               chat.run_status, chat.run_sequence, chat.stop_requested_sequence,
               chat.transcript_recovery_attempts`,
      [input.orgId, input.environment, input.projectionVersion, leaseToken, input.leaseSeconds, input.chatSessionId ?? null]
    );
    const row = rows.rows[0];
    if (row === undefined) return null;
    let sourceSessionId = row.session_id;
    const priorSessionIds = Array.isArray(row.prior_session_ids)
      && row.prior_session_ids.every((entry): entry is string => typeof entry === "string")
      ? [...row.prior_session_ids]
      : null;
    const priorSequences = priorSessionIds === null
      ? null
      : storedPriorRunSequences(row.prior_session_run_sequences, priorSessionIds.length);
    const runSequence = safeInteger(row.run_sequence);
    const advisoryExpectedSequence = row.run_status === "running"
      ? runSequence === null ? null : row.stop_requested_sequence !== null && Number(row.stop_requested_sequence) === runSequence
        ? runSequence : runSequence - 1
      : row.run_status === "waiting"
        ? runSequence === null ? null : await waitingExpectedSequence(client, {
            orgId: row.org_id,
            environment: row.environment,
            projectionVersion: input.projectionVersion,
            sessionId: row.session_id,
            runSequence
          })
        : row.run_status === "done" || row.run_status === "failed"
          ? runSequence
          : null;
    const currentExpectedSequence = input.terminalSequence === undefined
      ? advisoryExpectedSequence
      : Math.max(input.terminalSequence, advisoryExpectedSequence ?? -1);
    if (row.transcript_projection_version === null && priorSessionIds !== null) {
      const sourceSessionIds = [row.session_id, ...priorSessionIds.slice().reverse()];
      const coverage = await canonicalSequenceCoverage(client, { ...input, sourceSessionIds, chatSessionId: row.session_id });
      const terminalCovered = input.terminalSequence === undefined || (await terminalSequenceCompleteness(client, {
        ...input, sourceSessionIds: [row.session_id], expectedSequences: [input.terminalSequence]
      }))[0] === true;
      if (terminalCovered && coverage[0]?.complete && !coverage[0].pendingMissing
        && await promoteLegacyTranscript(client, { ...input, chatSessionId: row.session_id })) {
        return undefined;
      }
      sourceSessionId = !terminalCovered ? row.session_id
        : sourceSessionIds[coverage.findIndex(entry => !entry.complete || entry.pendingMissing)] ?? row.session_id;
    } else if (priorSessionIds !== null && priorSequences !== null && currentExpectedSequence !== null) {
      const sourceSessionIds = [row.session_id, ...priorSessionIds.reverse()];
      const complete = await terminalSequenceCompleteness(client, {
        orgId: row.org_id,
        environment: row.environment,
        projectionVersion: input.projectionVersion,
        sourceSessionIds,
        expectedSequences: [currentExpectedSequence, ...priorSequences.reverse()]
      });
      if (row.run_status !== "running" && complete.every(Boolean)) {
        await client.query(
          `UPDATE console_chats SET
             transcript_recovery_due_at = NULL,
             transcript_recovery_attempts = 0,
             transcript_recovery_lease_token = NULL,
             transcript_recovery_lease_expires_at = NULL,
             transcript_recovery_capability_hash = NULL,
             transcript_recovery_capability_session_id = NULL
           WHERE org_id = $1 AND environment = $2 AND session_id = $3
             AND transcript_recovery_lease_token = $4`,
          [row.org_id, row.environment, row.session_id, leaseToken]
        );
        return undefined;
      }
      sourceSessionId = sourceSessionIds[complete.findIndex((entry) => !entry)] ?? row.session_id;
    }
    const bound = await client.query<{ session_id: string }>(
      `UPDATE console_chats SET
         transcript_recovery_capability_hash = $4,
         transcript_recovery_capability_session_id = $5
       WHERE org_id = $1 AND environment = $2 AND session_id = $3
         AND transcript_recovery_lease_token = $6
       RETURNING session_id`,
      [row.org_id, row.environment, row.session_id, capabilityHash, sourceSessionId, leaseToken]
    );
    if (bound.rows.length === 0) return null;
    return {
      orgId: row.org_id,
      environment: row.environment,
      chatSessionId: row.session_id,
      sourceSessionId,
      projectionVersion: input.projectionVersion,
      runSequence: Number(row.run_sequence),
      runStatus: row.run_status,
      attemptCount: row.transcript_recovery_attempts,
      leaseToken,
      capabilityToken
    };
  });
  for (let checked = 0; checked < 32; checked += 1) {
    const next = await claimCandidate();
    if (next !== undefined) return next;
    if (input.chatSessionId !== undefined) return null;
  }
  return null;
}

/** Releases an owned recovery marker with a bounded delay before another claim. */
export async function rescheduleTranscriptProjectionRecovery(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly leaseToken: string;
  readonly retryAfterSeconds: number;
  readonly failed: boolean;
}): Promise<boolean> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("leaseToken", input.leaseToken);
  if (!Number.isSafeInteger(input.retryAfterSeconds) || input.retryAfterSeconds < 1
    || input.retryAfterSeconds > MAX_TRANSCRIPT_RECOVERY_DELAY_SECONDS) {
    throw new Error(`retryAfterSeconds must be between 1 and ${MAX_TRANSCRIPT_RECOVERY_DELAY_SECONDS}`);
  }
  const rows = await query<{ session_id: string }>(
    `UPDATE console_chats SET
       transcript_recovery_due_at = now() + ($5 * interval '1 second'),
       transcript_recovery_attempts = transcript_recovery_attempts + CASE WHEN $6 THEN 1 ELSE 0 END,
       transcript_recovery_lease_token = NULL,
       transcript_recovery_lease_expires_at = NULL,
       transcript_recovery_capability_hash = NULL,
       transcript_recovery_capability_session_id = NULL
     WHERE org_id = $1 AND environment = $2 AND session_id = $3
       AND transcript_recovery_lease_token = $4
     RETURNING session_id`,
    [
      input.orgId,
      input.environment,
      input.chatSessionId,
      input.leaseToken,
      input.retryAfterSeconds,
      input.failed
    ]
  );
  return rows.length === 1;
}

/** Drops a claimed marker whose source was revoked or removed. */
export async function clearTranscriptProjectionRecovery(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly leaseToken: string;
}): Promise<boolean> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("leaseToken", input.leaseToken);
  const rows = await query<{ session_id: string }>(
    `UPDATE console_chats SET
       transcript_recovery_due_at = NULL,
       transcript_recovery_attempts = 0,
       transcript_recovery_lease_token = NULL,
       transcript_recovery_lease_expires_at = NULL,
       transcript_recovery_capability_hash = NULL,
       transcript_recovery_capability_session_id = NULL
     WHERE org_id = $1 AND environment = $2 AND session_id = $3
       AND transcript_recovery_lease_token = $4
     RETURNING session_id`,
    [input.orgId, input.environment, input.chatSessionId, input.leaseToken]
  );
  return rows.length === 1;
}

export interface TranscriptRecoveryCapabilityGrant {
  readonly orgId: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
}

/**
 * Resolves the claim an issued read credential still belongs to, or null when
 * it names none: unknown hash, a claim that already released (rescheduled,
 * cleared, or superseded), or a lease that expired. The caller hashes the raw
 * token; the raw value is never stored.
 */
export async function findTranscriptRecoveryCapability(input: {
  readonly orgId: string;
  readonly capabilityHash: string;
}): Promise<TranscriptRecoveryCapabilityGrant | null> {
  requireText("orgId", input.orgId);
  requireText("capabilityHash", input.capabilityHash);
  const rows = await query<{
    org_id: string;
    session_id: string;
    transcript_recovery_capability_session_id: string;
  }>(
    `SELECT org_id, session_id, transcript_recovery_capability_session_id
       FROM console_chats
      WHERE org_id = $1
        AND transcript_recovery_capability_hash = $2
        AND transcript_recovery_capability_session_id IS NOT NULL
        AND transcript_recovery_lease_token IS NOT NULL
        AND transcript_recovery_lease_expires_at > now()`,
    [input.orgId, input.capabilityHash]
  );
  const row = rows[0];
  return row === undefined ? null : {
    orgId: row.org_id,
    chatSessionId: row.session_id,
    sourceSessionId: row.transcript_recovery_capability_session_id
  };
}

/** Fault and race injection for the focused real-Postgres tests only. */
export function setTranscriptTurnWriteHookForTest(hook: TranscriptTurnWriteHook | undefined): void {
  writeHookForTest = hook;
}

/** Race injection for the focused real-Postgres page tests only. */
export function setTranscriptTurnReadHookForTest(hook: TranscriptTurnReadHook | undefined): void {
  readHookForTest = hook;
}

interface StoredTurnRow extends QueryResultRow {
  source_session_id: string;
  turn_id: string;
  projection_version: number;
  turn_sequence: string;
  source_turn_sequence: string | null;
  terminal_state: TerminalTurnState;
  terminal_at: Date | null;
  source_start_index: string | null;
  source_end_index: string | null;
  payload: TerminalTurnPayload;
  payload_hash: string;
  payload_bytes: string;
}

type StoredImmutableTurnRow = Pick<
  StoredTurnRow,
  | "turn_id"
  | "turn_sequence"
  | "source_turn_sequence"
  | "terminal_state"
  | "terminal_at"
  | "source_start_index"
  | "source_end_index"
  | "payload_hash"
  | "payload_bytes"
>;

interface CanonicalRepair {
  readonly turnId: string;
  readonly sourceTurnSequence: number;
  readonly previousPayloadHash: string;
  readonly terminalState: TerminalTurnState;
  readonly terminalAt: Date | null;
  readonly sourceStartIndex: number;
  readonly sourceEndIndex: number;
  readonly payload: TerminalTurnPayload;
  readonly payloadHash: string;
  readonly payloadBytes: number;
}

interface StoredCoverageRow extends QueryResultRow {
  source_end_index: string;
  turn_sequence: string;
  turn_id: string;
  terminal_turn_count: string;
  payload_bytes: string;
  readiness: TranscriptTurnReadiness;
}

interface StoredPageTurnRow extends StoredTurnRow {
  lineage_index: string;
  page_has_more: boolean;
}

interface StoredBackfillProgressRow extends QueryResultRow {
  org_id: string;
  environment: string;
  chat_session_id: string;
  source_session_id: string;
  projection_version: number;
  captured_tail_index: string;
  next_event_index: string;
  recovery_generation: string;
  recovery_algorithm: number;
  publication_cursor: string;
  reducer_state: unknown;
  status: TranscriptTurnReadiness;
  last_terminal_end_index: string | null;
  last_terminal_sequence: string | null;
  last_terminal_turn_id: string | null;
  terminal_turn_count: string;
  payload_bytes: string;
  lease_token: string | null;
  lease_epoch: string;
  lease_expires_at: Date | null;
  last_error_code: string | null;
  updated_at: Date;
  lease_active?: boolean;
}

interface StoredBackfillStatusRow extends QueryResultRow {
  captured_tail_index: string;
  next_event_index: string;
  recovery_generation: string;
  recovery_algorithm: number;
  publication_cursor: string;
  status: TranscriptTurnReadiness;
  terminal_turn_count: string;
  payload_bytes: string;
  last_error_code: string | null;
  updated_at: Date;
  lease_active?: boolean;
}

interface StoredStagedTurnRow extends QueryResultRow {
  turn_id: string;
  turn_sequence: string;
  terminal_state: TerminalTurnState;
  terminal_at: Date | null;
  source_start_index: string;
  source_end_index: string;
  payload: TerminalTurnPayload;
  payload_hash: string;
  payload_bytes: string;
  published_at: Date | null;
}


function requireText(name: string, value: string): void {
  if (value.trim().length === 0) throw new Error(`${name} must not be empty`);
}

function requireNonnegativeInteger(name: string, value: number | null): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`${name} must be a nonnegative safe integer or null`);
  }
}

function validateWrite(input: TerminalTurnWrite, coverage: TranscriptTurnCoverageAdvance | undefined): void {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("sourceSessionId", input.sourceSessionId);
  requireText("turnId", input.turnId);
  if (!Number.isSafeInteger(input.projectionVersion) || input.projectionVersion < 1) {
    throw new Error("projectionVersion must be a positive safe integer");
  }
  requireNonnegativeInteger("turnSequence", input.turnSequence);
  if (input.state !== "completed" && input.state !== "failed" && input.state !== "cancelled") {
    throw new Error("state must be completed, failed, or cancelled");
  }
  if (input.terminalAt !== null && Number.isNaN(input.terminalAt.valueOf())) {
    throw new Error("terminalAt must be a valid date or null");
  }
  requireNonnegativeInteger("sourceStartIndex", input.sourceStartIndex);
  requireNonnegativeInteger("sourceEndIndex", input.sourceEndIndex);
  if ((input.sourceStartIndex === null) !== (input.sourceEndIndex === null)) {
    throw new Error("source indexes must both be known or both be null");
  }
  if (input.sourceStartIndex !== null && input.sourceEndIndex !== null && input.sourceStartIndex > input.sourceEndIndex) {
    throw new Error("sourceStartIndex must not exceed sourceEndIndex");
  }
  if (coverage === undefined) return;
  requireNonnegativeInteger("coverage.sourceEndIndex", coverage.sourceEndIndex);
  requireNonnegativeInteger("coverage.turnSequence", coverage.turnSequence);
  requireNonnegativeInteger("coverage.terminalTurnCount", coverage.terminalTurnCount);
  requireNonnegativeInteger("coverage.payloadBytes", coverage.payloadBytes);
  if (input.sourceEndIndex !== coverage.sourceEndIndex) {
    throw new Error("coverage must end on the committed terminal row source boundary");
  }
  if (input.turnId !== coverage.turnId || input.turnSequence !== coverage.turnSequence) {
    throw new Error("coverage must identify the committed terminal row");
  }
}

// JSON.stringify drops undefined object members and nulls undefined array
// elements. The display projections use undefined for "field absent", so this
// canonicalizer must apply the same rule or a single absent optional field
// rejects the whole write.
function stableJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("payload must contain only finite JSON values");
    return encoded;
  }
  if (typeof value !== "object") throw new Error("payload must contain only JSON values");
  if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? "null" : stableJson(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function preparePayload(payload: TerminalTurnPayload): {
  readonly text: string;
  readonly hash: string;
  readonly bytes: number;
} {
  if (
    (payload.schema !== TERMINAL_TURN_PAYLOAD_SCHEMA && payload.schema !== LEGACY_TERMINAL_TURN_PAYLOAD_SCHEMA)
    || !Array.isArray(payload.artifacts)
  ) {
    throw new Error("payload must be a terminal turn v1 envelope");
  }
  const text = stableJson(payload);
  return {
    text,
    hash: createHash("sha256").update(text).digest("hex"),
    bytes: Buffer.byteLength(text)
  };
}

/** The transcript payload hash, shared with the chat log so both stores agree on identity. */
export { preparePayload as prepareTerminalTurnPayload };

function projectionLockKey(orgId: string, environment: string, sourceSessionId: string): string {
  return `puffle:transcript-turn-projection:${orgId}:${environment}:${sourceSessionId}`;
}

async function lockProjectionSessions(
  client: PoolClient,
  orgId: string,
  environment: string,
  sourceSessionIds: readonly string[],
  mode: "exclusive" | "shared" = "exclusive"
): Promise<void> {
  const keys = [...new Set(sourceSessionIds)].sort().map((id) => projectionLockKey(orgId, environment, id));
  if (keys.length === 0) return;
  // Evaluate locks after sorting by input position, preserving the existing
  // acquisition order without one database round trip per retired session.
  // A shared lock still waits for every writer, which takes it exclusively,
  // but lets readers of the same chat proceed together.
  const lock = mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  await client.query(
    `SELECT ${lock}(hashtextextended(lock_key, 0))
       FROM unnest($1::text[]) WITH ORDINALITY AS locks(lock_key, ordinal)
      ORDER BY ordinal`,
    [keys]
  );
}

export async function writeTerminalTranscriptTurn(
  input: TerminalTurnWrite,
  options: TerminalTurnWriteOptions = {}
): Promise<TerminalTurnWriteOutcome> {
  validateWrite(input, options.coverage);
  const prepared = preparePayload(input.payload);
  const payloadBytes = prepared.bytes;

  const outcome = await transaction(async (client) => {
    await lockProjectionSessions(
      client,
      input.orgId,
      input.environment,
      [input.chatSessionId, input.sourceSessionId]
    );
    if (await projectionRevoked(
      client,
      input.orgId,
      input.environment,
      [...new Set([input.chatSessionId, input.sourceSessionId])]
    )) return { status: "revoked", payloadBytes: 0 } as const;

    const chat = await client.query<{ session_id: string }>(
      `SELECT session_id FROM console_chats
        WHERE org_id = $1 AND environment = $2 AND session_id = $3
          AND ($3 = $4 OR prior_session_ids ? $4)`,
      [input.orgId, input.environment, input.chatSessionId, input.sourceSessionId]
    );
    if (chat.rowCount !== 1) return { status: "missing_chat", payloadBytes: 0 } as const;
    await writeHookForTest?.("after_scope_validation");
    if (options.savedProgressRevision !== undefined) {
      // The session lock above also serializes progress saves, so this read
      // and the ending below see the same saved progress.
      const chatKey = await resolveChatKey(client, { ...input, sessionId: input.chatSessionId });
      const saved = chatKey === null ? undefined
        : await storedActiveTurnRow(client, { ...input, chatKey });
      if (saved !== undefined && saved.terminal_state === null
        && savedProgressRevision(saved.payload) !== options.savedProgressRevision) {
        return { status: "stale_progress", payloadBytes: 0 } as const;
      }
    }

    const status = await insertTerminalTurn(client, input, prepared);
    await appendStoredTurnsToChatLog(client, { ...input, turnIds: [input.turnId] });
    await settleActiveChatFromTerminalTurn(client, input);
    await writeHookForTest?.("after_turn_write");
    if (options.coverage !== undefined) {
      await advanceCoverage(client, input, options.coverage);
    } else if (status === "written") {
      await client.query(
        `UPDATE transcript_turn_coverage SET readiness = 'partial', updated_at = now()
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
        [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
      );
    }
    return { status, payloadBytes } as const;
  });
  await writeHookForTest?.("after_commit");
  return outcome;
}

export type ActiveTurnWrite = Pick<TerminalTurnWrite,
  "orgId" | "environment" | "chatSessionId" | "turnId" | "turnSequence" | "payload"> & {
  /**
   * The saved revision this writer last read or wrote, 0 for a turn it has
   * never saved. A newer saved revision means another process wrote the turn
   * since, so the write is not applied as given.
   */
  readonly baseRevision?: number;
  /** Set by a process that did not see the turn start: it may continue saved progress but never create it. */
  readonly requireSaved?: boolean;
  /**
   * Called inside the same transaction when the saved revision is newer.
   * It returns the progress to save over it, with a revision above the saved
   * one. Without it a newer saved revision answers `stale`.
   */
  readonly merge?: (saved: TerminalTurnPayload, savedRevision: number) => TerminalTurnPayload;
};

export type ActiveTurnWriteOutcome =
  | { readonly status: "written" | "skipped" | "missing" }
  | { readonly status: "merged"; readonly storedRevision: number }
  | { readonly status: "stale"; readonly storedRevision: number; readonly payload: TerminalTurnPayload };

export interface StoredActiveTurn {
  readonly turnSequence: number;
  readonly revision: number;
  readonly payload: TerminalTurnPayload;
}

async function storedActiveTurnRow(client: PoolClient, input: {
  readonly orgId: string; readonly environment: string; readonly chatKey: string;
  readonly chatSessionId: string; readonly turnId: string;
}): Promise<{ turn_sequence: string | null; terminal_state: string | null; payload: TerminalTurnPayload } | undefined> {
  return (await client.query<{ turn_sequence: string | null; terminal_state: string | null; payload: TerminalTurnPayload }>(
    `SELECT turn_sequence, terminal_state, payload FROM chat_log_entries
      WHERE org_id = $1 AND environment = $2 AND chat_key = $3 AND entry_key = $4 AND kind = 'turn'`,
    [input.orgId, input.environment, input.chatKey, chatLogEntryKey(input.chatSessionId, input.turnId)]
  )).rows[0];
}

function savedProgressRevision(payload: TerminalTurnPayload): number {
  const revision = payload.progressRevision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
}

/**
 * Saves display progress in the chat's existing log without settling Eve or
 * its lease. A save on top of the revision the writer last saw costs the same
 * queries as before the revision check existed. Only a save that finds a
 * newer revision reads the saved progress, in the same transaction.
 */
export async function writeActiveTranscriptTurn(input: ActiveTurnWrite): Promise<ActiveTurnWriteOutcome> {
  if (!Number.isSafeInteger(input.payload.progressRevision) || input.payload.progressRevision! < 1) {
    throw new Error("active turn progress requires a positive revision");
  }
  return transaction<ActiveTurnWriteOutcome>(async client => {
    await lockProjectionSessions(client, input.orgId, input.environment, [input.chatSessionId]);
    if (await projectionRevoked(client, input.orgId, input.environment, [input.chatSessionId])) return { status: "skipped" };
    const chatKey = await resolveChatKey(client, { ...input, sessionId: input.chatSessionId });
    if (chatKey === null) return { status: "skipped" };
    const append = (payload: TerminalTurnPayload, expectedProgressRevision: number | undefined) => appendChatLogEntry(client, {
      orgId: input.orgId, environment: input.environment, chatKey,
      entryKey: chatLogEntryKey(input.chatSessionId, input.turnId), kind: "turn",
      sourceSessionId: input.chatSessionId, sourceTurnId: input.turnId,
      turnSequence: input.turnSequence, terminalState: null, terminalAt: null, payload,
      ...(expectedProgressRevision === undefined ? {} : { expectedProgressRevision }),
      ...(input.requireSaved === true ? { requireStoredProgress: true } : {})
    });
    const outcome = await append(input.payload, input.baseRevision);
    if (outcome === "missing") return { status: "missing" };
    if (outcome === "duplicate") return { status: "skipped" };
    if (outcome !== "stale") return { status: "written" };
    const stored = await storedActiveTurnRow(client, { ...input, chatKey });
    if (stored === undefined || stored.terminal_state !== null) return { status: "skipped" };
    const storedRevision = savedProgressRevision(stored.payload);
    if (input.merge === undefined) return { status: "stale", storedRevision, payload: stored.payload };
    const merged = input.merge(stored.payload, storedRevision);
    if (!Number.isSafeInteger(merged.progressRevision) || merged.progressRevision! <= storedRevision) {
      throw new Error("merged turn progress requires a revision above the saved one");
    }
    const second = await append(merged, storedRevision);
    return second === "inserted" || second === "updated" ? { status: "merged", storedRevision } : { status: "skipped" };
  });
}

/**
 * The saved progress of a turn that has not ended, or null when the turn has
 * no saved progress or already ended. A process that did not see the turn
 * start continues it from here instead of rereading Eve's stream.
 */
export async function readActiveTranscriptTurn(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly turnId: string;
}): Promise<StoredActiveTurn | null> {
  return transaction(async client => {
    const chatKey = await resolveChatKey(client, { ...input, sessionId: input.chatSessionId });
    if (chatKey === null) return null;
    const stored = await storedActiveTurnRow(client, { ...input, chatKey });
    if (stored === undefined || stored.terminal_state !== null) return null;
    const turnSequence = stored.turn_sequence === null ? Number.NaN : Number(stored.turn_sequence);
    const revision = savedProgressRevision(stored.payload);
    if (!Number.isSafeInteger(turnSequence) || turnSequence < 0 || revision < 1) return null;
    return { turnSequence, revision, payload: stored.payload };
  });
}

export type SavedProgressSettlement = "settled" | "present" | "waiting" | "none";

/**
 * Ends a turn from its saved progress when its run has ended but no ending
 * was ever saved, which happens when the process running the turn died. The
 * result is what the person already saw while the turn ran, so no reread of
 * Eve's stream is needed to finish the chat's history.
 *
 * `settled` means the turn was ended here. `present` means it already had an
 * ending. `waiting` means the run ended less than `graceMs` ago, so the
 * runtime may still be saving its own ending. `none` means there is nothing
 * to end: the run has not ended, or the turn has no saved progress.
 */
export async function settleTurnFromSavedProgress(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly projectionVersion: number;
  readonly graceMs: number;
}): Promise<SavedProgressSettlement> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  // A runtime save can land between reading the progress and writing the
  // ending. The ending is then refused and built again from the newer progress.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = await readSettledTurnProgress(input);
    if (typeof found === "string") return found;
    const { progressRevision: _revision, ...payload } = found.payload;
    const artifacts = payload.artifacts.filter(artifact => artifact.kind !== "failure" && artifact.kind !== "cancellation");
    const outcome = await writeTerminalTranscriptTurn({
      orgId: input.orgId,
      environment: input.environment,
      chatSessionId: input.chatSessionId,
      sourceSessionId: input.chatSessionId,
      turnId: found.turnId,
      projectionVersion: input.projectionVersion,
      turnSequence: found.sequence,
      state: found.failed ? "failed" : "completed",
      terminalAt: found.endedAt,
      sourceStartIndex: null,
      sourceEndIndex: null,
      payload: {
        ...payload,
        artifacts: found.failed
          ? [...artifacts, { kind: "failure", code: "TURN_INTERRUPTED", at: found.endedAt.toISOString() }]
          : artifacts
      }
    }, { savedProgressRevision: found.revision });
    if (outcome.status === "stale_progress") continue;
    return outcome.status === "written" ? "settled" : outcome.status === "duplicate" ? "present" : "none";
  }
  return "waiting";
}

async function readSettledTurnProgress(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly projectionVersion: number;
  readonly graceMs: number;
}): Promise<"present" | "waiting" | "none" | {
  readonly sequence: number; readonly failed: boolean; readonly endedAt: Date;
  readonly turnId: string; readonly revision: number; readonly payload: TerminalTurnPayload;
}> {
  return transaction(async client => {
    const chat = (await client.query<{ run_sequence: string; run_status: string; updated_at: Date; settled_ms: string }>(
      `SELECT run_sequence, run_status, updated_at,
              (EXTRACT(EPOCH FROM (now() - updated_at)) * 1000)::bigint AS settled_ms
         FROM console_chats
        WHERE org_id = $1 AND environment = $2 AND session_id = $3`,
      [input.orgId, input.environment, input.chatSessionId]
    )).rows[0];
    if (chat === undefined || (chat.run_status !== "done" && chat.run_status !== "failed")) return "none" as const;
    const sequence = Number(chat.run_sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 0) return "none" as const;
    const ended = (await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM transcript_terminal_turns
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
            AND projection_version = $4 AND COALESCE(source_turn_sequence, turn_sequence) = $5::bigint
            AND COALESCE(payload->>'agentReply', 'false') <> 'true'
       ) AS exists`,
      [input.orgId, input.environment, input.chatSessionId, input.projectionVersion, sequence]
    )).rows[0]?.exists === true;
    if (ended) return "present" as const;
    const chatKey = await resolveChatKey(client, { ...input, sessionId: input.chatSessionId });
    if (chatKey === null) return "none" as const;
    const saved = (await client.query<{ source_turn_id: string; payload: TerminalTurnPayload }>(
      `SELECT source_turn_id, payload FROM chat_log_entries
        WHERE org_id = $1 AND environment = $2 AND chat_key = $3 AND kind = 'turn'
          AND source_session_id = $4 AND turn_sequence = $5::bigint
          AND terminal_state IS NULL AND source_turn_id IS NOT NULL
        ORDER BY change_seq DESC LIMIT 1`,
      [input.orgId, input.environment, chatKey, input.chatSessionId, sequence]
    )).rows[0];
    if (saved === undefined || !Array.isArray(saved.payload?.artifacts) || saved.payload.artifacts.length === 0) return "none" as const;
    if (Number(chat.settled_ms) < input.graceMs) return "waiting" as const;
    return { sequence, failed: chat.run_status === "failed", endedAt: chat.updated_at, turnId: saved.source_turn_id,
      revision: savedProgressRevision(saved.payload), payload: saved.payload };
  });
}

export interface ChatAgentReplyTurnWrite {
  readonly orgId: string;
  readonly environment: string;
  /** The chat the agent answered in. This is also the turn's source session. */
  readonly chatSessionId: string;
  /** Deterministic per delivery so a retried delivery dedups on conflict. */
  readonly turnId: string;
  /** The agent's finished answer, rendered as the turn's assistant message. */
  readonly reply: string;
  readonly agentAvatarPath?: string;
}

export type ChatAgentReplyTurnOutcome = "written" | "duplicate" | "missing_chat" | "revoked";

/**
 * A synthesized chat turn lands in the invoking chat as one finished row:
 * not projected from a stream, so it keeps null source indexes, takes the
 * next sequence after everything already stored (counting stays honest
 * because a coverage boundary can never point at it before the real turn of
 * that number exists), and never touches coverage, run state, or the active
 * chat lease.
 */
async function writeSynthesizedChatTurn(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly turnId: string;
  readonly prepared: ReturnType<typeof preparePayload>;
  readonly contentHash?: string;
}): Promise<ChatAgentReplyTurnOutcome> {
  const { prepared } = input;
  return await transaction(async (client) => {
    await lockProjectionSessions(client, input.orgId, input.environment, [input.chatSessionId]);
    if (await projectionRevoked(client, input.orgId, input.environment, [input.chatSessionId])) {
      return "revoked" as const;
    }
    const chat = await client.query<{ session_id: string }>(
      `SELECT session_id FROM console_chats
        WHERE org_id = $1 AND environment = $2 AND session_id = $3`,
      [input.orgId, input.environment, input.chatSessionId]
    );
    if (chat.rowCount !== 1) return "missing_chat" as const;

    const next = await client.query<{ next_sequence: string }>(
      `SELECT COALESCE(MAX(turn_sequence), -1) + 1 AS next_sequence
         FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
          AND projection_version = $4`,
      [input.orgId, input.environment, input.chatSessionId, TERMINAL_TURN_PROJECTION_VERSION]
    );
    const turnSequence = Number(next.rows[0]!.next_sequence);

    const inserted = await client.query<{ turn_id: string }>(
      `INSERT INTO transcript_terminal_turns
         (org_id, environment, source_session_id, turn_id, projection_version,
          turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
          payload, payload_hash, payload_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, 'completed', $7, NULL, NULL, $8::jsonb, $9, $10)
       ON CONFLICT (org_id, environment, source_session_id, turn_id, projection_version) DO NOTHING
       RETURNING turn_id`,
      [input.orgId, input.environment, input.chatSessionId, input.turnId,
       TERMINAL_TURN_PROJECTION_VERSION, turnSequence, new Date().toISOString(), prepared.text, prepared.hash, prepared.bytes]
    );
    if (inserted.rowCount !== 1) {
      const existing = await client.query<{ payload_hash: string; payload: TerminalTurnPayload }>(
        `SELECT payload_hash, payload FROM transcript_terminal_turns
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
            AND turn_id = $4 AND projection_version = $5`,
        [input.orgId, input.environment, input.chatSessionId, input.turnId, TERMINAL_TURN_PROJECTION_VERSION]
      );
      // A delivery retried after a crash recomputes the sequence from a moved
      // maximum, so dedup compares payload, not position.
      if (existing.rows[0]?.payload_hash === prepared.hash) return "duplicate" as const;
      if (input.contentHash !== undefined && existing.rows[0] !== undefined) {
        // Avatar metadata can change across a delivery retry or an upgrade.
        // The immutable reply content must still match exactly.
        const { agentAvatarPath: _avatar, ...content } = existing.rows[0].payload;
        if (preparePayload(content).hash === input.contentHash) return "duplicate" as const;
      }
      throw new Error("conflicting agent reply projection for the same immutable identity");
    }
    await appendStoredTurnsToChatLog(client, {
      orgId: input.orgId,
      environment: input.environment,
      chatSessionId: input.chatSessionId,
      sourceSessionId: input.chatSessionId,
      turnIds: [input.turnId]
    });
    await client.query(
      `UPDATE console_chats SET updated_at = now()
        WHERE org_id = $1 AND environment = $2 AND session_id = $3`,
      [input.orgId, input.environment, input.chatSessionId]
    );
    return "written" as const;
  });
}

export async function writeChatAgentReplyTurn(
  input: ChatAgentReplyTurnWrite
): Promise<ChatAgentReplyTurnOutcome> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("turnId", input.turnId);
  requireText("reply", input.reply);
  const payload: TerminalTurnPayload = {
    schema: TERMINAL_TURN_PAYLOAD_SCHEMA,
    // Not projected from the session's stream, so completeness counts it out:
    // a coverage check that let it stand in for a dropped real turn would hide
    // the gap the boundary exists to find.
    agentReply: true,
    // The artifacts carry no `at`: the payload must be deterministic so a
    // retried delivery dedupes on payload_hash instead of conflicting, and the
    // replay falls back to the row's terminal_at for display time.
    artifacts: [
      { kind: "assistant-message", stepIndex: 0, text: input.reply, finishReason: "stop" }
    ]
  };
  const prepared = preparePayload(payload);

  return writeSynthesizedChatTurn({
    orgId: input.orgId,
    environment: input.environment,
    chatSessionId: input.chatSessionId,
    turnId: input.turnId,
    prepared: input.agentAvatarPath === undefined ? prepared
      : preparePayload({ ...payload, agentAvatarPath: input.agentAvatarPath }),
    contentHash: prepared.hash
  });
}

export interface ChatMentionRequestTurnWrite {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  /** Deterministic per mention so a retried enqueue dedups on conflict. */
  readonly turnId: string;
  /** The member's mention text, rendered as an ordinary user message. */
  readonly message: string;
}

/**
 * The member's side of an agent mention lands as its own finished turn the
 * moment the mention is accepted, so the request reads as an ordinary user
 * bubble while the agent is still working. The reply arrives later as a
 * separate turn, exactly like any other answered message.
 */
export async function writeChatMentionRequestTurn(
  input: ChatMentionRequestTurnWrite
): Promise<ChatAgentReplyTurnOutcome> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("turnId", input.turnId);
  requireText("message", input.message);
  const prepared = preparePayload({
    schema: TERMINAL_TURN_PAYLOAD_SCHEMA,
    agentReply: true,
    artifacts: [
      { kind: "user-message", text: input.message }
    ]
  });

  return writeSynthesizedChatTurn({
    orgId: input.orgId,
    environment: input.environment,
    chatSessionId: input.chatSessionId,
    turnId: input.turnId,
    prepared
  });
}

function sameImmutableTurn(
  row: StoredImmutableTurnRow | undefined,
  input: TerminalTurnWrite,
  payloadHash: string,
  payloadBytes: number
): boolean {
  if (row === undefined) return false;
  const sourceIndexesMatch = numberOrNull(row.source_start_index) === input.sourceStartIndex
    && numberOrNull(row.source_end_index) === input.sourceEndIndex;
  const storedSourceIndexesUnknown = row.source_start_index === null && row.source_end_index === null;
  const incomingSourceIndexesUnknown = input.sourceStartIndex === null && input.sourceEndIndex === null;
  return Number(row.turn_sequence) === input.turnSequence
    && row.terminal_state === input.state
    && (row.terminal_at?.toISOString() ?? null) === (input.terminalAt?.toISOString() ?? null)
    && (sourceIndexesMatch || storedSourceIndexesUnknown || incomingSourceIndexesUnknown)
    && row.payload_hash === payloadHash
    && Number(row.payload_bytes) === payloadBytes;
}

/**
 * A canonical rescan carries source indexes and is derived from the Eve stream,
 * which is the truth for a turn. It supersedes a row for the same turn that
 * disagrees with it: a live accelerator row (no source indexes) written by a
 * process that missed or reshaped events, or an earlier canonical row written
 * by a previous reducer or payload schema whose stored envelope has since
 * drifted from the canonical one. A stored sequence may have moved around
 * synthetic chat turns; retain that position while repairing the same turn ID.
 */
function canonicalSupersedes(
  row: StoredImmutableTurnRow | undefined,
  input: TerminalTurnWrite,
  prepared: ReturnType<typeof preparePayload>
): CanonicalRepair | undefined {
  if (row === undefined
    || input.sourceStartIndex === null || input.sourceEndIndex === null) {
    return undefined;
  }
  return {
    turnId: input.turnId,
    sourceTurnSequence: input.turnSequence,
    previousPayloadHash: row.payload_hash,
    terminalState: input.state,
    terminalAt: input.terminalAt,
    sourceStartIndex: input.sourceStartIndex,
    sourceEndIndex: input.sourceEndIndex,
    payload: input.payload,
    payloadHash: prepared.hash,
    payloadBytes: prepared.bytes
  };
}

/**
 * The same turn content can arrive numbered differently: a canonical rescan
 * keeps numbering a turn by events recorded after it ended, while the live
 * write kept the sequence it ended under. Identical payload and outcome prove
 * one immutable turn, so the stored numbering stays and only the canonical
 * source indexes carry over.
 */
function sameTurnRenumbered(
  row: StoredImmutableTurnRow | undefined,
  input: TerminalTurnWrite,
  payloadHash: string,
  payloadBytes: number
): boolean {
  if (row === undefined) return false;
  const sourceIndexesMatch = numberOrNull(row.source_start_index) === input.sourceStartIndex
    && numberOrNull(row.source_end_index) === input.sourceEndIndex;
  const storedSourceIndexesUnknown = row.source_start_index === null && row.source_end_index === null;
  const incomingSourceIndexesUnknown = input.sourceStartIndex === null && input.sourceEndIndex === null;
  return Number(row.turn_sequence) !== input.turnSequence
    && row.terminal_state === input.state
    && (row.terminal_at?.toISOString() ?? null) === (input.terminalAt?.toISOString() ?? null)
    && (sourceIndexesMatch || storedSourceIndexesUnknown || incomingSourceIndexesUnknown)
    && row.payload_hash === payloadHash
    && Number(row.payload_bytes) === payloadBytes;
}

/** A late live write for a turn the canonical stream already settled is redundant. */
function canonicalAlreadySettled(row: StoredImmutableTurnRow | undefined, input: TerminalTurnWrite): boolean {
  return row !== undefined
    && row.source_start_index !== null && row.source_end_index !== null
    && input.sourceStartIndex === null && input.sourceEndIndex === null;
}

async function insertTerminalTurn(
  client: PoolClient,
  input: TerminalTurnWrite,
  prepared: ReturnType<typeof preparePayload>
): Promise<"written" | "duplicate"> {
  // A turn written by another path (for example a delivered agent reply,
  // which numbers itself off the table maximum) can already hold this
  // sequence. The incoming turn happened after it, so slide above the
  // maximum instead of silently sharing the slot.
  const occupied = await client.query(
    `SELECT 1 FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
        AND projection_version = $4 AND turn_sequence = $5 AND turn_id <> $6
      LIMIT 1`,
    [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.turnSequence, input.turnId]
  );
  let turnSequence = input.turnSequence;
  if (occupied.rowCount !== 0) {
    const next = await client.query<{ next_sequence: string }>(
      `SELECT COALESCE(MAX(turn_sequence), -1) + 1 AS next_sequence
         FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
          AND projection_version = $4`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
    );
    turnSequence = Number(next.rows[0]!.next_sequence);
  }
  const inserted = await client.query<{ turn_id: string }>(
    `INSERT INTO transcript_terminal_turns
       (org_id, environment, source_session_id, turn_id, projection_version,
        turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
        payload, payload_hash, payload_bytes, source_turn_sequence)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14)
     ON CONFLICT (org_id, environment, source_session_id, turn_id, projection_version) DO NOTHING
     RETURNING turn_id`,
    [
      input.orgId, input.environment, input.sourceSessionId, input.turnId, input.projectionVersion,
      turnSequence, input.state, input.terminalAt, input.sourceStartIndex, input.sourceEndIndex,
      prepared.text, prepared.hash, prepared.bytes, input.turnSequence
    ]
  );
  if (inserted.rowCount === 1) return "written";
  const existing = (await client.query<StoredImmutableTurnRow>(
    `SELECT turn_id, turn_sequence, source_turn_sequence, terminal_state, terminal_at,
            source_start_index, source_end_index, payload_hash, payload_bytes
       FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
        AND turn_id = $4 AND projection_version = $5`,
    [input.orgId, input.environment, input.sourceSessionId, input.turnId, input.projectionVersion]
  )).rows[0];
  if (!sameImmutableTurn(existing, input, prepared.hash, prepared.bytes)
    && !canonicalAlreadySettled(existing, input)
    && !sameTurnRenumbered(existing, input, prepared.hash, prepared.bytes)) {
    throw new Error("conflicting terminal turn projection for the same immutable identity");
  }
  return "duplicate";
}

async function insertTerminalTurns(
  client: PoolClient,
  turns: readonly {
    readonly input: TerminalTurnWrite;
    readonly prepared: ReturnType<typeof preparePayload>;
  }[]
): Promise<void> {
  if (turns.length === 0) return;
  const first = turns[0]!;
  const candidates = turns.map(({ input, prepared }) => ({
    turnId: input.turnId,
    turnSequence: input.turnSequence,
    terminalState: input.state,
    terminalAt: input.terminalAt,
    sourceStartIndex: input.sourceStartIndex,
    sourceEndIndex: input.sourceEndIndex,
    payload: input.payload,
    payloadHash: prepared.hash,
    payloadBytes: prepared.bytes
  }));
  // Move a colliding batch together so its later turns cannot sort ahead of
  // its earlier turns. A previous published prefix carries that shift into
  // subsequent batches even when their original slots are still unoccupied.
  const inserted = await client.query<{ turn_id: string }>(
    `WITH candidates AS (
       SELECT * FROM jsonb_to_recordset($5::jsonb) AS candidate(
         "turnId" text,
         "turnSequence" bigint,
         "terminalState" text,
         "terminalAt" timestamptz,
         "sourceStartIndex" bigint,
         "sourceEndIndex" bigint,
         payload jsonb,
         "payloadHash" text,
         "payloadBytes" bigint
       )
     ), new_candidates AS (
       SELECT c.* FROM candidates c
        WHERE NOT EXISTS (
          SELECT 1 FROM transcript_terminal_turns held
           WHERE held.org_id = $1 AND held.environment = $2 AND held.source_session_id = $3
             AND held.projection_version = $4 AND held.turn_id = c."turnId"
        )
     ), ceiling AS (
       SELECT GREATEST(COALESCE(MAX(turn_sequence), -1),
         COALESCE((SELECT MAX("turnSequence") FROM candidates), -1)) AS hi
         FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
          AND projection_version = $4
     ), allocation AS (
       SELECT ceiling.hi, EXISTS (
         SELECT 1 FROM transcript_terminal_turns held
          WHERE held.org_id = $1 AND held.environment = $2
            AND held.source_session_id = $3 AND held.projection_version = $4
            AND (EXISTS (SELECT 1 FROM new_candidates c
                          WHERE held.turn_sequence = c."turnSequence" AND held.turn_id <> c."turnId")
              OR (held.source_end_index < (SELECT MIN("sourceEndIndex") FROM new_candidates)
                AND held.turn_sequence >= (SELECT MIN("turnSequence") FROM new_candidates)))
       ) AS shift_batch FROM ceiling
     ), renumbered AS (
       SELECT c.*,
         CASE WHEN allocation.shift_batch
              THEN allocation.hi + ROW_NUMBER() OVER (ORDER BY c."turnSequence", c."sourceEndIndex", c."turnId")
              ELSE c."turnSequence" END AS "effectiveSequence"
         FROM new_candidates c CROSS JOIN allocation
       UNION ALL
       SELECT c.*, c."turnSequence" AS "effectiveSequence" FROM candidates c
        WHERE NOT EXISTS (SELECT 1 FROM new_candidates fresh WHERE fresh."turnId" = c."turnId")
     )
     INSERT INTO transcript_terminal_turns
       (org_id, environment, source_session_id, turn_id, projection_version,
        turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
        payload, payload_hash, payload_bytes, source_turn_sequence)
     SELECT $1, $2, $3, "turnId", $4, "effectiveSequence", "terminalState", "terminalAt",
            "sourceStartIndex", "sourceEndIndex", payload, "payloadHash", "payloadBytes", "turnSequence"
       FROM renumbered
     ON CONFLICT (org_id, environment, source_session_id, turn_id, projection_version) DO NOTHING
     RETURNING turn_id`,
    [
      first.input.orgId,
      first.input.environment,
      first.input.sourceSessionId,
      first.input.projectionVersion,
      JSON.stringify(candidates)
    ]
  );
  const insertedIds = new Set(inserted.rows.map((row) => row.turn_id));
  const conflicts = turns.filter(({ input }) => !insertedIds.has(input.turnId));
  if (conflicts.length === 0) return;
  const existingRows = await client.query<StoredImmutableTurnRow>(
    `SELECT turn_id, turn_sequence, source_turn_sequence, terminal_state, terminal_at,
            source_start_index, source_end_index, payload_hash, payload_bytes
       FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
        AND projection_version = $4 AND turn_id = ANY($5::text[])`,
    [
      first.input.orgId,
      first.input.environment,
      first.input.sourceSessionId,
      first.input.projectionVersion,
      conflicts.map(({ input }) => input.turnId)
    ]
  );
  const existingById = new Map(existingRows.rows.map((row) => [row.turn_id, row]));
  const sourceIndexEnrichments: Array<{
    readonly turnId: string;
    readonly sourceTurnSequence: number;
    readonly sourceStartIndex: number;
    readonly sourceEndIndex: number;
  }> = [];
  const mismatches: typeof conflicts = [];
  for (const conflict of conflicts) {
    const existing = existingById.get(conflict.input.turnId);
    if (!sameImmutableTurn(
      existing,
      conflict.input,
      conflict.prepared.hash,
      conflict.prepared.bytes
    ) && !sameTurnRenumbered(
      existing,
      conflict.input,
      conflict.prepared.hash,
      conflict.prepared.bytes
    )) {
      mismatches.push(conflict);
      continue;
    }
    if (existing !== undefined && conflict.input.sourceStartIndex !== null && conflict.input.sourceEndIndex !== null) {
      sourceIndexEnrichments.push({
        turnId: conflict.input.turnId,
        sourceTurnSequence: conflict.input.turnSequence,
        sourceStartIndex: conflict.input.sourceStartIndex,
        sourceEndIndex: conflict.input.sourceEndIndex
      });
    }
  }
  const canonicalRepairs: CanonicalRepair[] = [];
  if (mismatches.length > 0) {
    for (const conflict of mismatches) {
      const repair = canonicalSupersedes(
        existingById.get(conflict.input.turnId),
        conflict.input,
        conflict.prepared
      );
      if (repair === undefined) {
        throw new Error("conflicting terminal turn projection for the same immutable identity");
      }
      canonicalRepairs.push(repair);
    }
  }
  if (sourceIndexEnrichments.length > 0) {
    await client.query(
      `WITH enrichments AS (
         SELECT * FROM jsonb_to_recordset($5::jsonb) AS enrichment(
           "turnId" text,
           "sourceTurnSequence" bigint,
           "sourceStartIndex" bigint,
           "sourceEndIndex" bigint
         )
       )
       UPDATE transcript_terminal_turns AS turns SET
         source_turn_sequence = enrichments."sourceTurnSequence",
         source_start_index = enrichments."sourceStartIndex",
         source_end_index = enrichments."sourceEndIndex"
       FROM enrichments
       WHERE turns.org_id = $1 AND turns.environment = $2 AND turns.source_session_id = $3
         AND turns.projection_version = $4 AND turns.turn_id = enrichments."turnId"`,
      [
        first.input.orgId,
        first.input.environment,
        first.input.sourceSessionId,
        first.input.projectionVersion,
        JSON.stringify(sourceIndexEnrichments)
      ]
    );
  }
  if (canonicalRepairs.length > 0) {
    await client.query(
      `WITH repairs AS (
         SELECT * FROM jsonb_to_recordset($5::jsonb) AS repair(
           "turnId" text,
           "sourceTurnSequence" bigint,
           "previousPayloadHash" text,
           "terminalState" text,
           "terminalAt" timestamptz,
           "sourceStartIndex" bigint,
           "sourceEndIndex" bigint,
           payload jsonb,
           "payloadHash" text,
           "payloadBytes" bigint
         )
       )
       UPDATE transcript_terminal_turns AS turns SET
         source_turn_sequence = repairs."sourceTurnSequence",
         terminal_state = repairs."terminalState",
         terminal_at = repairs."terminalAt",
         source_start_index = repairs."sourceStartIndex",
         source_end_index = repairs."sourceEndIndex",
         payload = repairs.payload,
         payload_hash = repairs."payloadHash",
         payload_bytes = repairs."payloadBytes"
       FROM repairs
       WHERE turns.org_id = $1 AND turns.environment = $2 AND turns.source_session_id = $3
         AND turns.projection_version = $4 AND turns.turn_id = repairs."turnId"
         AND turns.payload_hash = repairs."previousPayloadHash"`,
      [
        first.input.orgId,
        first.input.environment,
        first.input.sourceSessionId,
        first.input.projectionVersion,
        JSON.stringify(canonicalRepairs)
      ]
    );
  }
}

async function advanceCoverage(
  client: PoolClient,
  input: Pick<TerminalTurnWrite, "orgId" | "environment" | "sourceSessionId" | "projectionVersion">,
  coverage: TranscriptTurnCoverageAdvance,
  /** Totals recounted from the stored rows. They replace a stale row at the same boundary. */
  recounted = false
): Promise<StaleCoverageReplacement | undefined> {
  let replaced: StaleCoverageReplacement | undefined;
  const existing = await client.query<StoredCoverageRow>(
    `SELECT source_end_index, turn_sequence, turn_id, terminal_turn_count, payload_bytes
       FROM transcript_turn_coverage
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
      FOR UPDATE`,
    [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
  );
  const current = existing.rows[0];
  if (current !== undefined) {
    const currentEnd = Number(current.source_end_index);
    if (coverage.sourceEndIndex < currentEnd) throw new Error("transcript turn coverage cannot move backwards");
    if (coverage.sourceEndIndex === currentEnd) {
      const sameTurn = current.turn_id === coverage.turnId
        && Number(current.terminal_turn_count) === coverage.terminalTurnCount
        && Number(current.payload_bytes) === coverage.payloadBytes;
      const same = sameTurn && Number(current.turn_sequence) === coverage.turnSequence;
      const enrichingSourceSequence = !same && sameTurn && (await client.query(
        `SELECT 1 FROM transcript_terminal_turns
          WHERE org_id=$1 AND environment=$2 AND source_session_id=$3 AND projection_version=$4
            AND turn_id=$5 AND turn_sequence=$6 AND source_turn_sequence=$7 AND source_end_index=$8
            AND payload->>'agentReply' IS NULL`,
        [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
          coverage.turnId, Number(current.turn_sequence), coverage.turnSequence, coverage.sourceEndIndex]
      )).rowCount === 1;
      const replacingEmptyBoundary = current.turn_id === EMPTY_TRANSCRIPT_COVERAGE_TURN_ID
        && Number(current.terminal_turn_count) === 0
        && coverage.terminalTurnCount > 0;
      if (!same && !replacingEmptyBoundary && !enrichingSourceSequence) {
        // Publication counts its totals from the rows it just committed, so a
        // different row at the same boundary is the stale one. Refusing it kept
        // the chat partial forever and failed every later repair.
        if (!recounted) throw new Error("conflicting transcript turn coverage at the same source boundary");
        replaced = { previousCount: Number(current.terminal_turn_count), count: coverage.terminalTurnCount,
          sourceEndIndex: coverage.sourceEndIndex };
        console.warn("transcript turn coverage replaced a stale boundary", {
          sameTurnId: current.turn_id === coverage.turnId,
          previousCount: replaced.previousCount,
          count: replaced.count
        });
      }
      if (same) return undefined;
    }
  }
  await client.query(
    `INSERT INTO transcript_turn_coverage
       (org_id, environment, source_session_id, projection_version, source_end_index,
        turn_sequence, turn_id, terminal_turn_count, payload_bytes, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (org_id, environment, source_session_id, projection_version) DO UPDATE SET
       source_end_index = excluded.source_end_index,
       turn_sequence = excluded.turn_sequence,
       turn_id = excluded.turn_id,
       terminal_turn_count = excluded.terminal_turn_count,
       payload_bytes = excluded.payload_bytes,
       readiness = 'partial',
       updated_at = now()`,
    [
      input.orgId,
      input.environment,
      input.sourceSessionId,
      input.projectionVersion,
      coverage.sourceEndIndex,
      coverage.turnSequence,
      coverage.turnId,
      coverage.terminalTurnCount,
      coverage.payloadBytes
    ]
  );
  return replaced;
}

/** A coverage row publication found stale at its own boundary and replaced. */
export interface StaleCoverageReplacement {
  readonly previousCount: number;
  readonly count: number;
  readonly sourceEndIndex: number;
}

export async function listTerminalTranscriptTurns(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
}): Promise<TerminalTurnRow[]> {
  const rows = await query<StoredTurnRow>(
    `SELECT source_session_id, turn_id, projection_version, turn_sequence, terminal_state,
            terminal_at, source_start_index, source_end_index, payload, payload_hash, payload_bytes
       FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
      ORDER BY turn_sequence DESC, turn_id DESC`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion]
  );
  return rows.map(terminalTurnRow);
}

/**
 * The source line where the stored turn `turnsBack` turns before the newest one began, or null
 * when the session holds fewer stored turns. A reader that needs only recent turns starts there.
 */
export async function terminalTranscriptTurnStartIndex(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly turnsBack: number;
}): Promise<number | null> {
  requireNonnegativeInteger("turnsBack", scope.turnsBack);
  const rows = await query<{ source_start_index: string | number }>(
    `SELECT source_start_index
       FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
        AND source_start_index IS NOT NULL
      ORDER BY turn_sequence DESC, turn_id DESC
      OFFSET $5 LIMIT 1`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion, scope.turnsBack]
  );
  const index = rows[0] === undefined ? null : Number(rows[0].source_start_index);
  return index !== null && Number.isSafeInteger(index) && index >= 0 ? index : null;
}

/** The newest stored turn of one source session, or null when none has ended yet. */
export async function latestTerminalTranscriptTurn(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
}): Promise<TerminalTurnRow | null> {
  const rows = await query<StoredTurnRow>(
    `SELECT source_session_id, turn_id, projection_version, turn_sequence, terminal_state,
            terminal_at, source_start_index, source_end_index, payload, payload_hash, payload_bytes
       FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
      ORDER BY turn_sequence DESC, turn_id DESC
      LIMIT 1`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion]
  );
  const row = rows[0];
  return row === undefined ? null : terminalTurnRow(row);
}

/**
 * The chat's latest terminal turn, only when it was cancelled. Every console
 * turn start asks this to rebuild a stopped reply, and almost every previous
 * turn finished normally, so a finished turn's payload is never sent.
 */
export async function latestCancelledTranscriptTurn(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
}): Promise<TerminalTurnRow | null> {
  const rows = await query<StoredTurnRow>(
    `SELECT * FROM (
       SELECT source_session_id, turn_id, projection_version, turn_sequence, terminal_state,
              terminal_at, source_start_index, source_end_index, payload, payload_hash, payload_bytes
         FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
        ORDER BY turn_sequence DESC, turn_id DESC
        LIMIT 1
     ) latest
     WHERE terminal_state = 'cancelled'`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion]
  );
  const row = rows[0];
  return row === undefined ? null : terminalTurnRow(row);
}

function terminalTurnRow(row: StoredTurnRow): TerminalTurnRow {
  return {
    sourceSessionId: row.source_session_id,
    turnId: row.turn_id,
    projectionVersion: row.projection_version,
    turnSequence: Number(row.turn_sequence),
    state: row.terminal_state,
    terminalAt: row.terminal_at,
    sourceStartIndex: numberOrNull(row.source_start_index),
    sourceEndIndex: numberOrNull(row.source_end_index),
    payload: row.payload,
    payloadHash: row.payload_hash,
    payloadBytes: Number(row.payload_bytes)
  };
}

/** Reads one exact derived turn after its chat lineage has been authorized by the caller. */
export async function getTerminalTranscriptTurn(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly projectionVersion: number;
}): Promise<TerminalTurnRow | null> {
  const rows = await query<StoredTurnRow>(
    `SELECT source_session_id, turn_id, projection_version, turn_sequence, terminal_state,
            terminal_at, source_start_index, source_end_index, payload, payload_hash, payload_bytes
       FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
        AND turn_id = $4 AND projection_version = $5`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.turnId, scope.projectionVersion]
  );
  const row = rows[0];
  return row === undefined ? null : terminalTurnRow(row);
}

const MAX_TRANSCRIPT_PAGE_TURNS = 100;
const MAX_TRANSCRIPT_PAGE_BYTES = 2 * 1024 * 1024;

const CONTEXT_TEXT_LIMIT = 16_000;
const CONTEXT_TURN_LIMIT = 100;

export interface StoredTranscriptContext {
  readonly status: "ready" | "unavailable" | "revoked";
  readonly sourceSessionIds: readonly string[];
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
}

/** A verified text suffix for sending, independent of display pagination and tool bodies. */
export async function readStoredTranscriptContext(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly projectionVersion: number;
  readonly includeCurrent: boolean;
}): Promise<StoredTranscriptContext> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  if (!Number.isSafeInteger(input.projectionVersion) || input.projectionVersion < 1) throw new Error("projectionVersion must be a positive safe integer");
  return transaction(async client => {
    const readChat = (lock: boolean) => client.query<{
      prior_session_ids: unknown; prior_session_run_sequences: unknown;
      run_sequence: string; run_status: string; transcript_projection_version: number | null;
    }>(`SELECT prior_session_ids, prior_session_run_sequences, run_sequence, run_status,
               transcript_projection_version
          FROM console_chats WHERE org_id = $1 AND environment = $2 AND session_id = $3 ${lock ? "FOR SHARE" : ""}`,
    [input.orgId, input.environment, input.chatSessionId]);
    let chat = (await readChat(false)).rows[0];
    if (chat === undefined || !Array.isArray(chat.prior_session_ids)
      || !chat.prior_session_ids.every((id): id is string => typeof id === "string")) {
      return { status: "revoked", sourceSessionIds: [], messages: [] };
    }
    const sources = [...chat.prior_session_ids, ...(input.includeCurrent ? [input.chatSessionId] : [])];
    const unavailable = (): StoredTranscriptContext => ({ status: "unavailable", sourceSessionIds: sources, messages: [] });
    await lockProjectionSessions(client, input.orgId, input.environment, [...sources, input.chatSessionId], "shared");
    const locked = (await readChat(true)).rows[0];
    if (locked === undefined || JSON.stringify(locked.prior_session_ids) !== JSON.stringify(chat.prior_session_ids)) {
      return { status: "revoked", sourceSessionIds: [], messages: [] };
    }
    chat = locked;
    if (await projectionRevoked(client, input.orgId, input.environment, [...sources, input.chatSessionId])) {
      return { status: "revoked", sourceSessionIds: [], messages: [] };
    }
    if (chat.transcript_projection_version !== input.projectionVersion) return unavailable();
    const bounds = storedPriorRunSequences(chat.prior_session_run_sequences, sources.length - (input.includeCurrent ? 1 : 0));
    const current = safeInteger(chat.run_sequence);
    if (bounds === null || (input.includeCurrent && current === null)) return unavailable();
    if (input.includeCurrent) {
      if (chat.run_status !== "done" && chat.run_status !== "failed" && chat.run_status !== "waiting") return unavailable();
      bounds.push(chat.run_status === "waiting" ? await waitingExpectedSequence(client, {
        ...input, sessionId: input.chatSessionId, runSequence: current!
      }) : current!);
    }
    const messages: Array<{ role: "user" | "assistant"; text: string }> = [];
    let characters = 0;
    let turnsRemaining = CONTEXT_TURN_LIMIT;
    for (let index = sources.length - 1; index >= 0 && characters < CONTEXT_TEXT_LIMIT && turnsRemaining > 0; index--) {
      const source = sources[index]!;
      const expected = bounds[index]!;
      const rows = (await client.query<{
        turn_id: string; sequence: string; agent_reply: boolean;
        terminal_at: Date | null; artifacts: Array<{ kind: string; text: string; at?: string }>;
      }>(`WITH native AS MATERIALIZED (
           SELECT turn_id, COALESCE(source_turn_sequence, turn_sequence) AS sequence, terminal_at, payload
             FROM transcript_terminal_turns
            WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
              AND payload->>'agentReply' IS NULL
            ORDER BY COALESCE(source_turn_sequence, turn_sequence) DESC, turn_id DESC LIMIT $5
         ), exchanges AS MATERIALIZED (
           SELECT turn_id, turn_sequence AS sequence, terminal_at, payload
             FROM transcript_terminal_turns
            WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
              AND payload->'agentReply' = 'true'::jsonb
            ORDER BY turn_sequence DESC, turn_id DESC LIMIT ($5 + 1)
         ), selected AS (
           SELECT *, false AS agent_reply FROM native UNION ALL SELECT *, true FROM exchanges
         )
         SELECT turn_id, sequence, terminal_at, agent_reply,
                COALESCE((SELECT jsonb_agg(jsonb_build_object(
                  'kind', artifact->>'kind', 'text', right(artifact->>'text', $6), 'at', artifact->>'at'
                ) ORDER BY position)
                  FROM (
                    SELECT artifact, position, sum(length(artifact->>'text') + 12) OVER (ORDER BY position DESC) AS suffix_length
                      FROM jsonb_array_elements(payload->'artifacts') WITH ORDINALITY AS item(artifact, position)
                     WHERE artifact->>'kind' IN ('user-message', 'assistant-message')
                       AND jsonb_typeof(artifact->'text') = 'string'
                  ) text_suffix
                 WHERE suffix_length - length(artifact->>'text') - 12 < $6), '[]'::jsonb) AS artifacts
           FROM selected ORDER BY agent_reply, sequence DESC, turn_id DESC`,
      [input.orgId, input.environment, source, input.projectionVersion, turnsRemaining, CONTEXT_TEXT_LIMIT])).rows;
      const exchanges = rows.filter(row => row.agent_reply);
      if (exchanges.length > turnsRemaining) return unavailable();
      const native = rows.filter(row => !row.agent_reply);
      let sequence = expected;
      const selected: typeof rows = [];
      let sourceCharacters = 0;
      for (const row of native) {
        if (Number(row.sequence) !== sequence) return unavailable();
        sequence--;
        selected.push(row);
        sourceCharacters += row.artifacts.reduce((n, artifact) => n + artifact.text.length + 12, 0);
        if (characters + sourceCharacters >= CONTEXT_TEXT_LIMIT) break;
      }
      if (sequence >= 0 && selected.length < turnsRemaining && characters + sourceCharacters < CONTEXT_TEXT_LIMIT) return unavailable();
      if (expected >= 0 && selected.length === 0) return unavailable();
      turnsRemaining -= selected.length;
      const deliveries = exchanges.sort((left, right) =>
        (left.terminal_at?.getTime() ?? NaN) - (right.terminal_at?.getTime() ?? NaN)
        || Number(left.sequence) - Number(right.sequence) || left.turn_id.localeCompare(right.turn_id));
      const ordered = selected.reverse().flatMap(row => row.artifacts.map(artifact => ({
        role: artifact.kind === "user-message" ? "user" as const : "assistant" as const,
        text: artifact.text,
        at: Date.parse(artifact.at ?? "")
      })));
      const oldest = ordered[0]?.at ?? -Infinity;
      const extras: typeof ordered = [];
      for (const row of deliveries) {
        const at = row.terminal_at?.getTime() ?? NaN;
        if (!Number.isFinite(at) || ordered.some(message => !Number.isFinite(message.at))) return unavailable();
        if (sequence >= 0 && at < oldest) continue;
        for (const artifact of row.artifacts) {
          extras.push({
            role: artifact.kind === "user-message" ? "user" : "assistant", text: artifact.text, at
          });
        }
      }
      const merged: typeof ordered = [];
      let next = 0;
      for (const message of ordered) {
        while (next < extras.length && extras[next]!.at <= message.at) merged.push(extras[next++]!);
        merged.push(message);
      }
      merged.push(...extras.slice(next));
      messages.unshift(...merged.map(({ role, text }) => ({ role, text })));
      characters += merged.reduce((n, message) => n + message.text.length + 12, 0);
    }
    let remaining = CONTEXT_TEXT_LIMIT;
    const bounded: typeof messages = [];
    for (const message of [...messages].reverse()) {
      if (remaining <= 0) break;
      const text = message.text.slice(-remaining);
      bounded.unshift({ role: message.role, text });
      remaining -= text.length + 12;
    }
    return { status: "ready", sourceSessionIds: sources, messages: bounded };
  });
}

interface TerminalTranscriptTurnPageScope {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionIds: readonly string[];
  readonly projectionVersion: number;
  readonly cursor: TerminalTurnPageCursor | null;
  readonly limit: number;
  readonly byteBudget: number;
  /** Apply the page budget only to synthesized saved-agent replies. */
  readonly agentRepliesOnly?: boolean;
  /** Includes the saved member requests as well as agent replies for model context. */
  readonly agentExchangesOnly?: boolean;
  /** A settled newest page must prove its current payload before reporting ready. */
  readonly requireCurrentAuthority?: boolean;
}

/**
 * Reads one bounded display page without hydrating a session's lifetime rows.
 * `sourceSessionIds` is newest first. The cursor names the oldest row already
 * returned, so new terminal rows above it cannot change a repeated page.
 */
export function readTerminalTranscriptTurnPage(
  scope: TerminalTranscriptTurnPageScope
): Promise<TerminalTranscriptTurnPage> {
  return readTranscriptTurnPage(scope, { requireReadyCoverage: true, includeTurns: true });
}

/** Reads stored turns and checks completeness only for chats created under the live-storage contract. */
export async function readStoredTerminalTranscriptTurnPage(
  scope: TerminalTranscriptTurnPageScope
): Promise<StoredTerminalTranscriptTurnPage> {
  const page = await readTranscriptTurnPage(scope, { requireReadyCoverage: false, includeTurns: true });
  return {
    revoked: page.readiness === "revoked",
    complete: page.readiness === "ready",
    rebuildSourceSessionId: page.rebuildSourceSessionId,
    turns: page.turns,
    hasMore: page.hasMore,
    nextPosition: page.nextPosition
  };
}

/**
 * Whether any saved-agent reply is stored for the lineage. Most chats have
 * none, and a full page read is a locked transaction, so a caller asks this
 * one statement first and reads the page only when a reply exists.
 */
export async function hasStoredAgentReplies(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
  readonly projectionVersion: number;
}): Promise<boolean> {
  requireText("orgId", scope.orgId);
  requireText("environment", scope.environment);
  if (scope.sourceSessionIds.length === 0) return false;
  const rows = await query<{ found: number }>(
    `SELECT 1 AS found FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])
        AND projection_version = $4 AND turn_id LIKE 'agent-reply:%'
        AND payload->'agentReply' = 'true'::jsonb
      LIMIT 1`,
    [scope.orgId, scope.environment, [...scope.sourceSessionIds], scope.projectionVersion]
  );
  return rows.length > 0;
}

/** Checks whether stored live-history rows cover the trusted lineage without loading their payloads. */
export async function getStoredTerminalTranscriptCompleteness(scope: Omit<TerminalTranscriptTurnPageScope, "cursor" | "limit" | "byteBudget">): Promise<StoredTerminalTranscriptCompleteness> {
  const page = await readTranscriptTurnPage({ ...scope, cursor: null, limit: 1, byteBudget: 1 }, {
    requireReadyCoverage: false,
    includeTurns: false
  });
  return {
    revoked: page.readiness === "revoked",
    complete: page.readiness === "ready",
    rebuildSourceSessionId: page.rebuildSourceSessionId
  };
}

/** Each agent reply's current avatar path, from its run or edit proposal; a deleted agent keeps its run's tone. */
async function currentAgentReplyAvatarPaths(
  client: PoolClient,
  orgId: string,
  turnIds: readonly string[]
): Promise<Map<string, string>> {
  if (turnIds.length === 0) return new Map();
  const rows = await client.query<{ turn_id: string; avatar_tone: string; avatar_shape: string | null }>(
    `SELECT replies.turn_id, COALESCE(definitions.avatar_tone, runs.definition_snapshot->>'avatar_tone') AS avatar_tone,
            CASE WHEN definitions.automation_id IS NOT NULL THEN definitions.avatar_shape ELSE runs.definition_snapshot->>'avatar_shape' END AS avatar_shape
       FROM unnest($2::text[]) AS replies(turn_id)
       LEFT JOIN automation_definition_runs runs
         ON replies.turn_id LIKE 'agent-reply:automation-definition:%'
        AND runs.org_id = $1 AND runs.run_id = split_part(replies.turn_id, ':', 3)
       LEFT JOIN agent_edit_proposals proposals
         ON replies.turn_id ~ '^agent-edit-[a-z]+:'
        AND proposals.org_id = $1 AND proposals.proposal_id = split_part(replies.turn_id, ':', 2)
       LEFT JOIN automation_definitions definitions
         ON definitions.org_id = $1
        AND definitions.automation_id = COALESCE(runs.automation_id, proposals.automation_id)
      WHERE COALESCE(definitions.avatar_tone, runs.definition_snapshot->>'avatar_tone') IS NOT NULL`,
    [orgId, [...new Set(turnIds)]]
  );
  return new Map(rows.rows.map(row => [row.turn_id, agentAvatarPath(agentAvatarTone(row.avatar_tone), agentAvatarShape(row.avatar_shape))]));
}

async function readTranscriptTurnPage(
  scope: TerminalTranscriptTurnPageScope,
  options: { readonly requireReadyCoverage: boolean; readonly includeTurns: boolean }
): Promise<TerminalTranscriptTurnPage> {
  requireText("orgId", scope.orgId);
  requireText("environment", scope.environment);
  requireText("chatSessionId", scope.chatSessionId);
  if (!Number.isSafeInteger(scope.projectionVersion) || scope.projectionVersion < 1) {
    throw new Error("projectionVersion must be a positive safe integer");
  }
  if (!Number.isSafeInteger(scope.limit) || scope.limit < 1 || scope.limit > MAX_TRANSCRIPT_PAGE_TURNS) {
    throw new Error(`limit must be between 1 and ${MAX_TRANSCRIPT_PAGE_TURNS}`);
  }
  if (!Number.isSafeInteger(scope.byteBudget) || scope.byteBudget < 1 || scope.byteBudget > MAX_TRANSCRIPT_PAGE_BYTES) {
    throw new Error(`byteBudget must be between 1 and ${MAX_TRANSCRIPT_PAGE_BYTES}`);
  }
  const sourceSessionIds = [...scope.sourceSessionIds];
  if (sourceSessionIds.length < 1) {
    throw new Error("sourceSessionIds must contain at least one session");
  }
  if (new Set(sourceSessionIds).size !== sourceSessionIds.length) {
    throw new Error("sourceSessionIds must not contain duplicates");
  }
  if (sourceSessionIds[0] !== scope.chatSessionId) {
    throw new Error("sourceSessionIds must start with the active chat session");
  }
  for (const sourceSessionId of sourceSessionIds) requireText("sourceSessionId", sourceSessionId);
  if (scope.cursor !== null) {
    requireNonnegativeInteger("cursor.lineageIndex", scope.cursor.lineageIndex);
    requireNonnegativeInteger("cursor.turnSequence", scope.cursor.turnSequence);
    requireText("cursor.turnId", scope.cursor.turnId);
    if (scope.cursor.lineageIndex >= sourceSessionIds.length) throw new Error("cursor lineage position is invalid");
  }

  return transaction(async (client) => {
    // A page read writes nothing: opening a chat, the sidebar poll and the
    // agent-replies slot no longer queue behind one another.
    await lockProjectionSessions(client, scope.orgId, scope.environment, sourceSessionIds, "shared");
    const chatRows = await client.query<{
      prior_session_ids: unknown;
      prior_session_run_sequences: unknown;
      run_sequence: string;
      run_status: string;
      transcript_projection_version: number | null;
      stop_requested_sequence: string | null;
      updated_at: Date;
    }>(
      `SELECT prior_session_ids, prior_session_run_sequences, run_sequence, run_status, updated_at, stop_requested_sequence,
              transcript_projection_version
         FROM console_chats
        WHERE org_id = $1 AND environment = $2 AND session_id = $3
        FOR SHARE`,
      [scope.orgId, scope.environment, scope.chatSessionId]
    );
    const chat = chatRows.rows[0];
    const storedPriors = chat?.prior_session_ids;
    const expectedPriors = sourceSessionIds.slice(1).reverse();
    if (!Array.isArray(storedPriors)
      || storedPriors.length !== expectedPriors.length
      || storedPriors.some((entry, index) => entry !== expectedPriors[index])) {
      return {
        readiness: "revoked",
        rebuildSourceSessionId: null,
        coverage: { coveredSessions: 0, totalSessions: sourceSessionIds.length },
        turns: [],
        hasMore: true,
        nextPosition: null
      };
    }
    if (await projectionRevoked(client, scope.orgId, scope.environment, sourceSessionIds)) {
      return {
        readiness: "revoked",
        rebuildSourceSessionId: null,
        coverage: { coveredSessions: 0, totalSessions: sourceSessionIds.length },
        turns: [],
        hasMore: true,
        nextPosition: null
      };
    }
    await readHookForTest?.();

    let coveredSessions = sourceSessionIds.length;
    let storedReadiness: TranscriptTurnReadiness = "ready";
    let storedRebuildSourceSessionId: string | null = null;
    if (!options.requireReadyCoverage && chat?.transcript_projection_version === null) {
      const canonical = await canonicalSequenceCoverage(client, { ...scope, sourceSessionIds });
      const rebuildIndex = canonical.findIndex(entry => !entry.complete);
      if (rebuildIndex >= 0) {
        storedReadiness = "partial";
        storedRebuildSourceSessionId = sourceSessionIds[rebuildIndex] ?? null;
        coveredSessions = canonical.filter(entry => entry.complete).length;
      }
    }
    if (!options.requireReadyCoverage && chat?.transcript_projection_version === scope.projectionVersion) {
      const priorSequences = storedPriorRunSequences(chat.prior_session_run_sequences, expectedPriors.length);
      const runSequence = safeInteger(chat.run_sequence);
      const currentExpectedSequence = chat.run_status === "running"
        ? runSequence === null ? null : chat.stop_requested_sequence !== null && Number(chat.stop_requested_sequence) === runSequence
          ? runSequence : runSequence - 1
        : chat.run_status === "waiting"
          ? runSequence === null ? null : await waitingExpectedSequence(client, {
              orgId: scope.orgId,
              environment: scope.environment,
              projectionVersion: scope.projectionVersion,
              sessionId: scope.chatSessionId,
              runSequence
            })
          : chat.run_status === "done" || chat.run_status === "failed"
            ? runSequence
            : null;
      if (priorSequences === null || currentExpectedSequence === null) {
        return {
          readiness: "revoked",
          rebuildSourceSessionId: null,
          coverage: { coveredSessions: 0, totalSessions: sourceSessionIds.length },
          turns: [],
          hasMore: true,
          nextPosition: null
        };
      }
      const expectedSequences = [currentExpectedSequence, ...priorSequences.reverse()];
      const completeness = await terminalSequenceCompleteness(client, {
        orgId: scope.orgId,
        environment: scope.environment,
        projectionVersion: scope.projectionVersion,
        sourceSessionIds,
        expectedSequences
      });
      const rebuildIndex = completeness.findIndex((complete) => !complete);
      if (rebuildIndex >= 0) {
        storedReadiness = "partial";
        storedRebuildSourceSessionId = sourceSessionIds[rebuildIndex] ?? null;
        coveredSessions = completeness.filter(Boolean).length;
      }
    }

    if (options.requireReadyCoverage) {
      const coverageRows = (await client.query<StoredCoverageRow & { source_session_id: string }>(
        `SELECT source_session_id, source_end_index, turn_sequence, turn_id,
                terminal_turn_count, payload_bytes, readiness
           FROM transcript_turn_coverage
          WHERE org_id = $1 AND environment = $2
            AND source_session_id = ANY($3::text[]) AND projection_version = $4`,
        [scope.orgId, scope.environment, sourceSessionIds, scope.projectionVersion]
      )).rows;
      const coverageBySession = new Map(coverageRows.map((row) => [row.source_session_id, row]));
      const coverage = sourceSessionIds.map((sessionId) => coverageBySession.get(sessionId));
      coveredSessions = coverage.filter((row) => row?.readiness === "ready").length;
      const retryableIndex = coverage.findIndex((row) => row?.readiness === "retryable_failure");
      const rebuildIndex = retryableIndex >= 0
        ? retryableIndex
        : coverage.findIndex((row) => row === undefined || row.readiness !== "ready");
      const rebuildSourceSessionId = sourceSessionIds[rebuildIndex] ?? null;
      if (coverage.some((row) => row?.readiness === "retryable_failure")) {
        return {
          readiness: "retryable_failure",
          rebuildSourceSessionId,
          coverage: { coveredSessions, totalSessions: sourceSessionIds.length },
          turns: [],
          hasMore: true,
          nextPosition: null
        };
      }
      if (coverage.some((row) => row === undefined || row.readiness !== "ready")) {
        return {
          readiness: "partial",
          rebuildSourceSessionId,
          coverage: { coveredSessions, totalSessions: sourceSessionIds.length },
          turns: [],
          hasMore: true,
          nextPosition: null
        };
      }
    }

    const settledSequence = chat !== undefined && (chat.run_status === "done" || chat.run_status === "failed")
      ? safeInteger(chat.run_sequence) : null;
    const authoritativeTurnId = settledSequence === null ? null
      : await authoritativeCurrentTurn(client, scope, settledSequence);
    if (scope.requireCurrentAuthority === true && scope.cursor === null
      && settledSequence !== null && authoritativeTurnId === null
      && (settledSequence > 0 || (await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM transcript_terminal_turns
            WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
              AND projection_version = $4 AND COALESCE(source_turn_sequence, turn_sequence) = $5::bigint
              AND COALESCE(payload->>'agentReply', 'false') <> 'true'
         ) AS exists`,
        [scope.orgId, scope.environment, scope.chatSessionId, scope.projectionVersion, settledSequence]
      )).rows[0]?.exists === true)) {
      storedReadiness = "partial";
      storedRebuildSourceSessionId = scope.chatSessionId;
    }

    if (!options.includeTurns) {
      return {
        readiness: options.requireReadyCoverage ? "ready" : storedReadiness,
        rebuildSourceSessionId: options.requireReadyCoverage ? null : storedRebuildSourceSessionId,
        coverage: { coveredSessions, totalSessions: sourceSessionIds.length },
        turns: [],
        hasMore: false,
        nextPosition: null
      };
    }

    const cursor = scope.cursor;
    // A literal predicate lets PostgreSQL use the partial exchange index even
    // when it chooses a generic plan for repeated context reads.
    const rows = (await client.query<StoredPageTurnRow>(
      `WITH lineage AS (
         SELECT source_session_id, ordinality - 1 AS lineage_index
           FROM unnest($3::text[]) WITH ORDINALITY AS source(source_session_id, ordinality)
       ), candidate_metadata AS MATERIALIZED (
         SELECT turns.source_session_id, turns.turn_id, turns.turn_sequence,
                turns.payload_bytes, lineage.lineage_index
           FROM lineage
           JOIN transcript_terminal_turns turns
             ON turns.org_id = $1
            AND turns.environment = $2
            AND turns.source_session_id = lineage.source_session_id
            AND turns.projection_version = $4
          WHERE (
               $5::bigint IS NULL
               OR lineage.lineage_index > $5
               OR (
                 lineage.lineage_index = $5
                 AND (turns.turn_sequence, turns.turn_id) < ($6::bigint, $7::text)
               )
             )
            AND ($11::boolean IS NOT TRUE OR (turns.turn_id LIKE 'agent-reply:%'
              AND turns.payload->'agentReply' = 'true'::jsonb))
            ${scope.agentExchangesOnly === true ? "AND turns.payload->'agentReply' = 'true'::jsonb" : ""}
          ORDER BY lineage.lineage_index ASC, turns.turn_sequence DESC, turns.turn_id DESC
          LIMIT $8
       ), ranked AS (
         SELECT candidate_metadata.*,
                row_number() OVER (
                  ORDER BY lineage_index ASC, turn_sequence DESC, turn_id DESC
                ) AS page_position,
                sum(payload_bytes) OVER (
                  ORDER BY lineage_index ASC, turn_sequence DESC, turn_id DESC
                ) AS cumulative_bytes
           FROM candidate_metadata
       ), selected_metadata AS (
         SELECT * FROM ranked
          WHERE page_position <= $9
            AND (page_position = 1 OR cumulative_bytes <= $10)
       )
       SELECT turns.source_session_id, turns.turn_id, turns.projection_version, turns.source_turn_sequence,
              turns.turn_sequence, turns.terminal_state, turns.terminal_at,
              turns.source_start_index, turns.source_end_index, turns.payload,
              turns.payload_hash, turns.payload_bytes, selected.lineage_index,
              ((SELECT count(*) FROM candidate_metadata) > (SELECT count(*) FROM selected_metadata)) AS page_has_more
         FROM selected_metadata selected
         JOIN transcript_terminal_turns turns
           ON turns.org_id = $1
          AND turns.environment = $2
          AND turns.source_session_id = selected.source_session_id
          AND turns.projection_version = $4
          AND turns.turn_id = selected.turn_id
        ORDER BY selected.lineage_index ASC, selected.turn_sequence DESC, selected.turn_id DESC`,
      [
        scope.orgId,
        scope.environment,
        sourceSessionIds,
        scope.projectionVersion,
        cursor?.lineageIndex ?? null,
        cursor?.turnSequence ?? null,
        cursor?.turnId ?? null,
        scope.limit + 1,
        scope.limit,
        scope.byteBudget,
        scope.agentRepliesOnly === true
      ]
    )).rows;
    const avatars = await currentAgentReplyAvatarPaths(client, scope.orgId,
      rows.filter(row => row.payload?.agentReply === true).map(row => row.turn_id));
    const turns = rows.map((row) => ({
      sourceSessionId: row.source_session_id,
      turnId: row.turn_id,
      projectionVersion: row.projection_version,
      turnSequence: Number(row.turn_sequence),
      ...(row.source_turn_sequence == null ? {} : { sourceTurnSequence: Number(row.source_turn_sequence) }),
      state: row.terminal_state,
      terminalAt: row.terminal_at,
      sourceStartIndex: numberOrNull(row.source_start_index),
      sourceEndIndex: numberOrNull(row.source_end_index),
      payload: avatars.has(row.turn_id)
        ? { ...row.payload, agentAvatarPath: avatars.get(row.turn_id)! }
        : row.payload,
      payloadHash: row.payload_hash,
      payloadBytes: Number(row.payload_bytes),
      ...(row.source_session_id === scope.chatSessionId && row.turn_id === authoritativeTurnId
        ? { authoritativeAt: chat!.updated_at }
        : {}),
      lineageIndex: Number(row.lineage_index)
    }));
    const oldest = turns.at(-1);
    return {
      readiness: options.requireReadyCoverage ? "ready" : storedReadiness,
      rebuildSourceSessionId: options.requireReadyCoverage ? null : storedRebuildSourceSessionId,
      coverage: { coveredSessions, totalSessions: sourceSessionIds.length },
      turns,
      hasMore: rows[0]?.page_has_more ?? false,
      nextPosition: oldest === undefined ? null : {
        lineageIndex: oldest.lineageIndex,
        turnSequence: oldest.turnSequence,
        turnId: oldest.turnId
      }
    };
  });
}

/**
 * The chat's settled current turn when its stored turns are proven current
 * for the chat row as it stands, with the row time that proof holds for.
 */
export async function readCurrentTurnAuthority(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
}): Promise<{ readonly turnId: string; readonly sequence: number; readonly at: Date } | null> {
  return transaction(async (client) => {
    const chat = (await client.query<{ run_sequence: string; run_status: string; updated_at: Date }>(
      `SELECT run_sequence, run_status, updated_at
         FROM console_chats
        WHERE org_id = $1 AND environment = $2 AND session_id = $3
        FOR SHARE`,
      [input.orgId, input.environment, input.chatSessionId]
    )).rows[0];
    if (chat === undefined || (chat.run_status !== "done" && chat.run_status !== "failed")) return null;
    const sequence = safeInteger(chat.run_sequence);
    if (sequence === null) return null;
    const turnId = await authoritativeCurrentTurn(client, {
      ...input, projectionVersion: TERMINAL_TURN_PROJECTION_VERSION
    }, sequence) ?? await savedCurrentTurn(client, {
      ...input, projectionVersion: TERMINAL_TURN_PROJECTION_VERSION
    }, sequence);
    return turnId === null ? null : { turnId, sequence, at: chat.updated_at };
  });
}

/**
 * The settled run's own turn when the runtime saved it with its ending. The
 * chat then does not wait for a full reread of Eve's stream to treat its
 * saved history as current: a reread can take minutes on a long session and
 * can fail outright.
 *
 * Only a row the runtime wrote itself counts here, which is one with no
 * source positions. A row rebuilt from the stream is current only through the
 * reread's own proof, which knows when a later ending or a replacement has
 * made it stale. A runtime row with a replacement staged and not yet
 * published, or published with different content, is stale too.
 */
async function savedCurrentTurn(
  client: PoolClient,
  scope: Pick<TerminalTranscriptTurnPageScope, "orgId" | "environment" | "chatSessionId" | "projectionVersion">,
  sequence: number
): Promise<string | null> {
  const saved = await client.query<{ turn_id: string }>(
    `SELECT turns.turn_id FROM transcript_terminal_turns turns
      WHERE turns.org_id = $1 AND turns.environment = $2 AND turns.source_session_id = $3 AND turns.projection_version = $4
        AND COALESCE(turns.source_turn_sequence, turns.turn_sequence) = $5::bigint
        AND turns.source_start_index IS NULL AND turns.source_end_index IS NULL
        AND COALESCE(turns.payload->>'agentReply', 'false') <> 'true'
        AND NOT EXISTS (
          SELECT 1 FROM transcript_turn_backfill_staging staged
           WHERE staged.org_id = turns.org_id AND staged.environment = turns.environment
             AND staged.source_session_id = turns.source_session_id
             AND staged.projection_version = turns.projection_version
             AND staged.turn_id = turns.turn_id
             AND (staged.published_at IS NULL OR staged.payload_hash <> turns.payload_hash)
        )
      ORDER BY turns.turn_id
      LIMIT 1`,
    [scope.orgId, scope.environment, scope.chatSessionId, scope.projectionVersion, sequence]
  );
  return saved.rows[0]?.turn_id ?? null;
}

async function authoritativeCurrentTurn(
  client: PoolClient,
  scope: Pick<TerminalTranscriptTurnPageScope, "orgId" | "environment" | "chatSessionId" | "projectionVersion">,
  sequence: number
): Promise<string | null> {
  const proof = await client.query<{ turn_id: string }>(
    `SELECT accepted.turn_id
       FROM transcript_turn_backfill_progress progress
       JOIN transcript_turn_coverage coverage
         ON coverage.org_id = progress.org_id AND coverage.environment = progress.environment
        AND coverage.source_session_id = progress.source_session_id
        AND coverage.projection_version = progress.projection_version
       JOIN console_chats source_chat
         ON source_chat.org_id = progress.org_id AND source_chat.environment = progress.environment
        AND source_chat.session_id = progress.source_session_id
       JOIN transcript_terminal_turns frontier
         ON frontier.org_id = progress.org_id AND frontier.environment = progress.environment
        AND frontier.source_session_id = progress.source_session_id
        AND frontier.projection_version = progress.projection_version
        AND frontier.turn_id = progress.last_terminal_turn_id
       JOIN transcript_terminal_turns accepted
         ON accepted.org_id = progress.org_id AND accepted.environment = progress.environment
        AND accepted.source_session_id = progress.source_session_id
        AND accepted.projection_version = progress.projection_version
        AND COALESCE(accepted.source_turn_sequence, accepted.turn_sequence) = $5::bigint
      WHERE progress.org_id = $1 AND progress.environment = $2
        AND progress.source_session_id = $3 AND progress.projection_version = $4
        AND progress.chat_session_id = $3
        AND progress.status = 'ready' AND progress.recovery_algorithm IN (2, 3)
        AND progress.next_event_index > progress.captured_tail_index
        AND progress.source_chat_updated_at = source_chat.updated_at
        AND source_chat.run_sequence = $5::bigint AND source_chat.run_status IN ('done', 'failed')
        AND COALESCE(accepted.source_turn_sequence, accepted.turn_sequence) = $5::bigint
        AND accepted.source_start_index IS NOT NULL AND accepted.source_end_index IS NOT NULL
        AND accepted.terminal_at IS NOT NULL AND COALESCE(accepted.payload->>'agentReply', 'false') <> 'true'
        AND progress.last_terminal_end_index = frontier.source_end_index
        AND progress.last_terminal_sequence = COALESCE(frontier.source_turn_sequence, frontier.turn_sequence)
        AND coverage.readiness = 'ready' AND coverage.source_end_index = frontier.source_end_index
        AND coverage.turn_id = frontier.turn_id
        AND accepted.source_end_index <= frontier.source_end_index
        AND progress.captured_tail_index >= frontier.source_end_index
        AND NOT EXISTS (
          SELECT 1 FROM transcript_turn_backfill_staging staged
           WHERE staged.org_id = progress.org_id AND staged.environment = progress.environment
             AND staged.source_session_id = progress.source_session_id
             AND staged.projection_version = progress.projection_version
             AND staged.recovery_generation = progress.recovery_generation
             AND staged.turn_id = accepted.turn_id
             AND (staged.published_at IS NULL OR staged.payload_hash <> accepted.payload_hash
               OR staged.source_end_index <> accepted.source_end_index)
        )`,
    [scope.orgId, scope.environment, scope.chatSessionId, scope.projectionVersion, sequence]
  );
  return proof.rows[0]?.turn_id ?? null;
}

async function terminalSequenceCompleteness(
  client: PoolClient,
  input: {
    readonly orgId: string;
    readonly environment: string;
    readonly projectionVersion: number;
    readonly sourceSessionIds: readonly string[];
    readonly expectedSequences: readonly number[];
  }
): Promise<boolean[]> {
  const expected = input.sourceSessionIds.map((sourceSessionId, lineageIndex) => ({
    sourceSessionId,
    lineageIndex,
    expectedSequence: input.expectedSequences[lineageIndex] ?? -1
  }));
  const rows = await client.query<{
    expected_sequence: string;
    lineage_index: string;
    observed_sequences: string;
  }>(
    `WITH expected AS (
       SELECT * FROM jsonb_to_recordset($4::jsonb) AS item(
         "sourceSessionId" text,
         "lineageIndex" bigint,
         "expectedSequence" bigint
       )
     )
     SELECT expected."lineageIndex" AS lineage_index,
            expected."expectedSequence" AS expected_sequence,
            count(DISTINCT COALESCE(turns.source_turn_sequence, turns.turn_sequence)) FILTER (
              WHERE COALESCE(turns.source_turn_sequence, turns.turn_sequence) BETWEEN 0 AND expected."expectedSequence"
                AND turns.payload->>'agentReply' IS NULL
                AND (
                  (turns.source_start_index IS NOT NULL AND turns.source_end_index IS NOT NULL)
                  OR NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(turns.payload->'artifacts') AS artifact
                     WHERE artifact->>'kind' = 'tool' AND artifact->>'name' = 'show_image'
                       AND artifact->'output'->>'imageUnavailable' IS DISTINCT FROM 'true'
                       AND NOT EXISTS (
                         SELECT 1 FROM chat_images image
                          WHERE image.org_id = turns.org_id AND image.environment = turns.environment
                            AND image.source_session_id = turns.source_session_id AND image.turn_id = turns.turn_id
                            AND image.call_id = artifact->>'callId'
                       )
                  )
                )
            ) AS observed_sequences
       FROM expected
       LEFT JOIN transcript_terminal_turns turns
         ON turns.org_id = $1
        AND turns.environment = $2
        AND turns.projection_version = $3
        AND turns.source_session_id = expected."sourceSessionId"
      GROUP BY expected."lineageIndex", expected."expectedSequence"
      ORDER BY expected."lineageIndex"`,
    [input.orgId, input.environment, input.projectionVersion, JSON.stringify(expected)]
  );
  const byIndex = new Map(rows.rows.map((row) => [Number(row.lineage_index), row]));
  const canonical = await canonicalSequenceCoverage(client, { ...input, chatSessionId: null });
  return input.expectedSequences.map((expectedSequence, lineageIndex) => {
    const proof = canonical[lineageIndex];
    if (proof?.pendingMissing) return false;
    if (expectedSequence < 0) return true;
    const row = byIndex.get(lineageIndex);
    return row !== undefined
      && Number(row.expected_sequence) === expectedSequence
      && Number(row.observed_sequences) === expectedSequence + 1;
  });
}

/** Metadata proof for a frozen source, including publication still in flight. */
async function canonicalSequenceCoverage(client: PoolClient, input: {
  readonly orgId: string;
  readonly environment: string;
  readonly projectionVersion: number;
  readonly sourceSessionIds: readonly string[];
  readonly chatSessionId: string | null;
}): Promise<{ complete: boolean; lastSequence: number; pendingMissing: boolean; sequenceComplete: boolean }[]> {
  const rows = await client.query<{
    source_session_id: string; complete: boolean; last_sequence: string; pending_missing: boolean; sequence_complete: boolean;
  }>(
    `SELECT source.id AS source_session_id,
            COALESCE(progress.status = 'ready' AND progress.recovery_algorithm IN (2, 3)
              AND progress.next_event_index > progress.captured_tail_index
              AND coverage.readiness = 'ready'
              AND progress.terminal_turn_count = saved.count
              AND CASE WHEN progress.reducer_state ? 'sourceSequenceComplete'
                THEN progress.reducer_state->'sourceSequenceComplete' = 'true'::jsonb
                ELSE saved.sequences = saved.last_sequence + 1 END
              AND saved.unverified = 0
              AND (source.id IS DISTINCT FROM $5::text
                OR progress.source_chat_updated_at = source_chat.updated_at), false) AS complete,
            saved.last_sequence,
            (saved.sequences = saved.last_sequence + 1 AND NOT EXISTS (
              SELECT 1 FROM transcript_terminal_turns delivered
               WHERE delivered.org_id = $1 AND delivered.environment = $2
                 AND delivered.source_session_id = source.id AND delivered.projection_version = $3
                 AND delivered.payload->>'agentReply' = 'true'
            )) AS sequence_complete,
            COALESCE(progress.next_event_index > progress.captured_tail_index AND EXISTS (
              SELECT 1 FROM transcript_turn_backfill_staging staged
               WHERE staged.org_id = $1 AND staged.environment = $2
                 AND staged.source_session_id = source.id AND staged.projection_version = $3
                 AND staged.recovery_generation = progress.recovery_generation AND staged.published_at IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM transcript_terminal_turns accepted
                    WHERE accepted.org_id = $1 AND accepted.environment = $2
                      AND accepted.source_session_id = source.id AND accepted.projection_version = $3
                      AND accepted.turn_id = staged.turn_id)
            ), false) AS pending_missing
       FROM unnest($4::text[]) AS source(id)
       LEFT JOIN console_chats source_chat
         ON source_chat.org_id = $1 AND source_chat.environment = $2 AND source_chat.session_id = source.id
       LEFT JOIN transcript_turn_backfill_progress progress
         ON progress.org_id = $1 AND progress.environment = $2
        AND progress.source_session_id = source.id AND progress.projection_version = $3
       LEFT JOIN transcript_turn_coverage coverage
         ON coverage.org_id = $1 AND coverage.environment = $2
        AND coverage.source_session_id = source.id AND coverage.projection_version = $3
       CROSS JOIN LATERAL (
         SELECT count(*) AS count, COALESCE(max(COALESCE(source_turn_sequence, turn_sequence)), -1) AS last_sequence,
                count(DISTINCT COALESCE(source_turn_sequence, turn_sequence)) AS sequences,
                count(*) FILTER (WHERE source_start_index IS NULL OR source_end_index IS NULL
                  OR source_end_index > progress.captured_tail_index) AS unverified
           FROM transcript_terminal_turns
          WHERE org_id = $1 AND environment = $2 AND source_session_id = source.id AND projection_version = $3
            AND payload->>'agentReply' IS DISTINCT FROM 'true'
       ) saved`,
    [input.orgId, input.environment, input.projectionVersion, input.sourceSessionIds, input.chatSessionId ?? null]
  );
  const bySource = new Map(rows.rows.map(row => [row.source_session_id, row]));
  return input.sourceSessionIds.map(id => {
    const row = bySource.get(id);
    return { complete: row?.complete === true, lastSequence: Number(row?.last_sequence ?? -1),
      pendingMissing: row?.pending_missing === true, sequenceComplete: row?.sequence_complete === true };
  });
}

/** Old sequence counters become authoritative only after every source is verified. */
async function promoteLegacyTranscript(client: PoolClient, input: {
  readonly orgId: string; readonly environment: string; readonly chatSessionId: string; readonly projectionVersion: number;
}): Promise<boolean> {
  const chat = (await client.query<{ prior_session_ids: unknown }>(
    `SELECT prior_session_ids FROM console_chats
      WHERE org_id = $1 AND environment = $2 AND session_id = $3
        AND transcript_projection_version IS NULL FOR UPDATE`,
    [input.orgId, input.environment, input.chatSessionId]
  )).rows[0];
  if (!Array.isArray(chat?.prior_session_ids) || !chat.prior_session_ids.every((id): id is string => typeof id === 'string')) return false;
  const sourceSessionIds = [input.chatSessionId, ...chat.prior_session_ids];
  const coverage = await canonicalSequenceCoverage(client, { ...input, sourceSessionIds });
  const current = coverage[0]!;
  const terminal = current.complete && !current.pendingMissing
    ? (await client.query<{ terminal_state: TerminalTurnState; terminal_at: Date | null }>(
      `SELECT terminal_state,terminal_at FROM transcript_terminal_turns
        WHERE org_id=$1 AND environment=$2 AND source_session_id=$3 AND projection_version=$4
          AND COALESCE(source_turn_sequence, turn_sequence)=$5 AND payload->>'agentReply' IS NULL`,
      [input.orgId, input.environment, input.chatSessionId, input.projectionVersion, current.lastSequence]
    )).rows[0] : undefined;
  const settle = () => terminal === undefined ? Promise.resolve() : settleActiveChatFromTerminalTurn(client, {
    ...input, sourceSessionId: input.chatSessionId, turnSequence: current.lastSequence,
    state: terminal.terminal_state, terminalAt: terminal.terminal_at
  });
  // A completed current turn must settle even when no new rows were written
  // by this recovery attempt, or older sources still need materialization.
  await settle();
  if (!coverage.every(entry => entry.complete && !entry.pendingMissing)) return false;
  // Source coverage proves legacy history; promotion also promises dense turn counters.
  if (!coverage.every(entry => entry.sequenceComplete)) return false;
  const promoted = await client.query(
    `UPDATE console_chats SET transcript_projection_version = $4, run_sequence = $5,
       prior_session_run_sequences = $6::jsonb, transcript_recovery_due_at = NULL,
       transcript_recovery_attempts = 0, transcript_recovery_lease_token = NULL,
       transcript_recovery_lease_expires_at = NULL, transcript_recovery_capability_hash = NULL,
       transcript_recovery_capability_session_id = NULL
      WHERE org_id = $1 AND environment = $2 AND session_id = $3 AND transcript_projection_version IS NULL
        AND run_status IN ('done', 'failed', 'waiting') RETURNING session_id`,
    [input.orgId, input.environment, input.chatSessionId, input.projectionVersion,
      coverage[0]!.lastSequence, JSON.stringify(coverage.slice(1).map(entry => entry.lastSequence))]
  );
  if (promoted.rows.length === 0) return false;
  await settle();
  return true;
}

function storedPriorRunSequences(value: unknown, expectedLength: number): number[] | null {
  if (!Array.isArray(value) || value.length !== expectedLength) return null;
  return value.every((sequence) => Number.isSafeInteger(sequence) && sequence >= -1)
    ? [...value] as number[]
    : null;
}

function safeInteger(value: string): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= -1 ? parsed : null;
}

function hasOpenTranscriptTurns(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return true;
  const record = value as { readonly turns?: unknown; readonly activeTurnId?: unknown };
  return !Array.isArray(record.turns)
    || record.turns.length > 0
    || (record.activeTurnId !== undefined && record.activeTurnId !== null);
}

export async function getTranscriptTurnCoverage(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
}): Promise<TranscriptTurnCoverage | null> {
  const rows = await query<StoredCoverageRow>(
    `SELECT source_end_index, turn_sequence, turn_id, terminal_turn_count, payload_bytes, readiness
       FROM transcript_turn_coverage
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion]
  );
  const row = rows[0];
  return row === undefined ? null : {
    sourceEndIndex: Number(row.source_end_index),
    turnSequence: Number(row.turn_sequence),
    turnId: row.turn_id,
    terminalTurnCount: Number(row.terminal_turn_count),
    payloadBytes: Number(row.payload_bytes),
    readiness: row.readiness
  };
}

/** Marks exact-version reconciliation ready, partial, or retryable for reads. */
export async function setTranscriptTurnCoverageReadiness(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly readiness: TranscriptTurnReadiness;
}): Promise<boolean> {
  requireText("orgId", scope.orgId);
  requireText("environment", scope.environment);
  requireText("sourceSessionId", scope.sourceSessionId);
  if (!Number.isSafeInteger(scope.projectionVersion) || scope.projectionVersion < 1) {
    throw new Error("projectionVersion must be a positive safe integer");
  }
  if (scope.readiness !== "partial" && scope.readiness !== "ready" && scope.readiness !== "retryable_failure") {
    throw new Error("invalid transcript turn readiness");
  }
  const rows = await query<{ source_session_id: string }>(
    `UPDATE transcript_turn_coverage SET readiness = $5, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
      RETURNING source_session_id`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion, scope.readiness]
  );
  return rows.length === 1;
}

export interface TranscriptTurnBackfillBoundary {
  readonly turnSequence: number;
  readonly runStatus: string;
  readonly updatedAt?: string;
  readonly stopRequestedSequence?: number;
}

/** Snapshot before reading Eve's tail, so an intervening writer wins. */
export async function getTranscriptTurnBackfillBoundary(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
}): Promise<TranscriptTurnBackfillBoundary | null> {
  const [row] = await query<{
    run_sequence: string; run_status: string; updated_at: string; stop_requested_sequence: string | null;
    prior_session_ids: unknown; prior_session_run_sequences: unknown;
  }>(
    `SELECT run_sequence, run_status, updated_at::text, stop_requested_sequence, prior_session_ids, prior_session_run_sequences
       FROM console_chats WHERE org_id = $1 AND environment = $2 AND session_id = $3
         AND (transcript_projection_version = $4 OR transcript_projection_version IS NULL)`,
    [input.orgId, input.environment, input.chatSessionId, input.projectionVersion]
  );
  if (row === undefined) return null;
  if (input.sourceSessionId === input.chatSessionId) {
    const turnSequence = Number(row.run_sequence);
    return Number.isSafeInteger(turnSequence) && turnSequence >= -1
      ? { turnSequence, runStatus: row.run_status, updatedAt: row.updated_at,
          ...(row.stop_requested_sequence === null ? {} : { stopRequestedSequence: Number(row.stop_requested_sequence) }) } : null;
  }
  const ids = row.prior_session_ids;
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) return null;
  const bounds = storedPriorRunSequences(row.prior_session_run_sequences, ids.length);
  const index = ids.indexOf(input.sourceSessionId);
  return bounds !== null && index >= 0 ? { turnSequence: bounds[index]!, runStatus: "retired" } : null;
}

/**
 * A waiting row can park two ways: mid-turn, where the turn at `runSequence`
 * is still live and the last settled turn is the one before it, or settled
 * blocked, where that turn itself ended waiting on required input and is the
 * last settled turn. The stored terminal row is the distinction.
 */
async function waitingExpectedSequence(
  client: PoolClient,
  input: {
    readonly orgId: string;
    readonly environment: string;
    readonly projectionVersion: number;
    readonly sessionId: string;
    readonly runSequence: number;
  }
): Promise<number> {
  const rows = await client.query<{ settled: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
          AND projection_version = $4 AND COALESCE(source_turn_sequence, turn_sequence) = $5
          AND payload->>'agentReply' IS NULL
     ) AS settled`,
    [input.orgId, input.environment, input.sessionId, input.projectionVersion, input.runSequence]
  );
  return rows.rows[0]?.settled === true ? input.runSequence : input.runSequence - 1;
}

const MAX_BACKFILL_LEASE_SECONDS = 15 * 60;
/** Checkpoints holding a turn open on an unanswered question can never finish; rescan from the start. */
const DEFERRED_TURN_CHECKPOINT_SQL =
  `COALESCE(transcript_turn_backfill_progress.reducer_state -> 'turns' @> '[{"completionDeferred": true}]'::jsonb, false)`;
const MAX_BACKFILL_REDUCER_BYTES = 16 * 1024 * 1024;

/** Claims one source session without resetting its durable reducer checkpoint. */
export async function claimTranscriptTurnBackfill(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly capturedTailIndex: number;
  readonly leaseSeconds: number;
  readonly expectedBoundary?: TranscriptTurnBackfillBoundary;
}): Promise<TranscriptTurnBackfillClaim> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("sourceSessionId", input.sourceSessionId);
  if (!Number.isSafeInteger(input.projectionVersion) || input.projectionVersion < 1) {
    throw new Error("projectionVersion must be a positive safe integer");
  }
  if (!Number.isSafeInteger(input.capturedTailIndex) || input.capturedTailIndex < -1) {
    throw new Error("capturedTailIndex must be a safe integer at or above -1");
  }
  if (!Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 1
    || input.leaseSeconds > MAX_BACKFILL_LEASE_SECONDS) {
    throw new Error(`leaseSeconds must be between 1 and ${MAX_BACKFILL_LEASE_SECONDS}`);
  }

  return transaction(async (client) => {
    await lockProjectionSessions(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId]);
    if (!await currentChatContainsSource(client, input)) return { status: "missing_chat" };
    if (await projectionRevoked(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId])) {
      return { status: "revoked" };
    }
    await authorizeTranscriptBackfillAlgorithmTwo(client);
    const prior = (await client.query<Pick<StoredBackfillProgressRow,
      "captured_tail_index" | "next_event_index" | "recovery_generation" | "recovery_algorithm" | "status" | "terminal_turn_count"
    > & { readonly deferred_turn_checkpoint: boolean; readonly has_source_sequence_proof: boolean;
      readonly stopped_turn_missing: boolean; readonly stopped_turn_open: boolean; readonly unscanned_stop_receipt: boolean }>(
      `SELECT captured_tail_index, next_event_index, recovery_generation, recovery_algorithm, status, terminal_turn_count,
              reducer_state ? 'sourceSequenceComplete' AS has_source_sequence_proof,
              ${DEFERRED_TURN_CHECKPOINT_SQL} AS deferred_turn_checkpoint,
              ($5::bigint IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM transcript_terminal_turns AS terminal
                 WHERE terminal.org_id = $1 AND terminal.environment = $2 AND terminal.source_session_id = $3
                   AND terminal.projection_version = $4 AND COALESCE(terminal.source_turn_sequence, terminal.turn_sequence) = $5
                   AND terminal.payload->>'agentReply' IS NULL
              )) AS stopped_turn_missing,
              reducer_state->>'stopRequestedSequence' IS DISTINCT FROM $5::text AS unscanned_stop_receipt,
              EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(reducer_state->'turns', '[]'::jsonb)) AS turn
                WHERE turn->>'sequence' = $5::text AND turn->>'state' IS NULL) AS stopped_turn_open
         FROM transcript_turn_backfill_progress
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
        FOR UPDATE`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.expectedBoundary?.stopRequestedSequence ?? null]
    )).rows[0];
    // Only reconciliation checks a verified checkpoint. Normal history reads
    // do not pay for this count, and the projection lock fences writers.
    let canonicalPrefixMissingTurns = false;
    let canonicalPrefixMissingSourceCounters = false;
    let canonicalPrefixMissingSequenceProof = false;
    if (prior !== undefined && (
      (prior.status === "ready" && (prior.recovery_algorithm === 2 || prior.recovery_algorithm === 3))
      || (prior.status === "partial" && prior.recovery_algorithm === 3
        && Number(prior.next_event_index) > Number(prior.captured_tail_index)
        && Number(prior.captured_tail_index) < input.capturedTailIndex)
    )) {
      const stored = (await client.query<{ count: string; sequence_complete: boolean; missing_source_counters: boolean }>(
        `SELECT COUNT(*)::text AS count,
                COUNT(DISTINCT COALESCE(source_turn_sequence, turn_sequence)) = COALESCE(MAX(COALESCE(source_turn_sequence, turn_sequence)), -1) + 1 AS sequence_complete,
                 COALESCE(bool_or(source_turn_sequence IS NULL), false) AS missing_source_counters
           FROM transcript_terminal_turns
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
            AND source_start_index IS NOT NULL AND source_end_index IS NOT NULL AND payload->>'agentReply' IS NULL`,
        [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
      )).rows[0];
      canonicalPrefixMissingTurns = Number(stored?.count ?? 0) !== Number(prior.terminal_turn_count);
      canonicalPrefixMissingSequenceProof = !prior.has_source_sequence_proof && stored?.sequence_complete !== true;
      canonicalPrefixMissingSourceCounters = stored?.missing_source_counters === true;
    }
    const publishedPartialPrefix = prior !== undefined
      && (prior.recovery_algorithm === 2 || prior.recovery_algorithm === 3)
      && prior.status === "partial"
      && Number(prior.captured_tail_index) < input.capturedTailIndex
      && Number(prior.next_event_index) > Number(prior.captured_tail_index)
      && (await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM transcript_turn_backfill_staging
            WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
              AND recovery_generation = $5 AND published_at IS NULL
         ) AS exists`,
        [
          input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
          Number(prior.recovery_generation)
        ]
      )).rows[0]?.exists !== true;
    // A verified prefix remains valid when the append-only source grows. Late
    // artifacts hydrate only their touched canonical rows, bounded by this tail.
    // Algorithm 3 fences older workers: they restart instead of consuming a
    // checkpoint whose late-event hydration protocol they do not understand.
    // A running turn can keep readiness partial after its scanned prefix has
    // been published. Its algorithm-3 checkpoint retains that open turn too.
    const resumeVerifiedPrefix = prior !== undefined && (
      (prior.status === "ready" && (prior.recovery_algorithm === 2 || prior.recovery_algorithm === 3))
      || (prior.recovery_algorithm === 3 && publishedPartialPrefix)
    ) && !canonicalPrefixMissingTurns && !prior.deferred_turn_checkpoint
      && Number(prior.next_event_index) > Number(prior.captured_tail_index)
      && Number(prior.captured_tail_index) < input.capturedTailIndex;
    const restartGeneration = prior !== undefined && (
      (prior.recovery_algorithm !== 2 && prior.recovery_algorithm !== 3)
      || canonicalPrefixMissingSourceCounters
      || canonicalPrefixMissingTurns
      || canonicalPrefixMissingSequenceProof
      || (publishedPartialPrefix && !resumeVerifiedPrefix)
      || prior.deferred_turn_checkpoint
      || (prior.stopped_turn_missing && prior.unscanned_stop_receipt && (prior.status === "ready"
        || (Number(prior.next_event_index) > Number(prior.captured_tail_index) && prior.stopped_turn_open)))
      || (prior.status === "ready" && Number(prior.captured_tail_index) < input.capturedTailIndex && !resumeVerifiedPrefix)
    );
    const leaseToken = randomUUID();
    const rows = await client.query<StoredBackfillProgressRow>(
      `INSERT INTO transcript_turn_backfill_progress
         (org_id, environment, chat_session_id, source_session_id, projection_version,
          captured_tail_index, next_event_index, reducer_state, status,
          recovery_algorithm, lease_token, lease_epoch, lease_expires_at, last_error_code, updated_at,
          source_chat_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $7::jsonb, 'partial', 2, $8, 1,
               now() + ($9 * interval '1 second'), NULL, now(), $11)
       ON CONFLICT (org_id, environment, source_session_id, projection_version) DO UPDATE SET
         chat_session_id = excluded.chat_session_id,
         captured_tail_index = CASE
           WHEN $10 OR $12
           THEN excluded.captured_tail_index
           ELSE transcript_turn_backfill_progress.captured_tail_index
         END,
         source_chat_updated_at = CASE
           WHEN $10 OR $12 THEN excluded.source_chat_updated_at
           ELSE transcript_turn_backfill_progress.source_chat_updated_at
         END,
         next_event_index = CASE
           WHEN $10
           THEN 0
           ELSE transcript_turn_backfill_progress.next_event_index
         END,
         reducer_state = CASE
           WHEN $10
           THEN excluded.reducer_state
           WHEN $12 AND transcript_turn_backfill_progress.status = 'ready'
           THEN transcript_turn_backfill_progress.reducer_state || jsonb_build_object(
             'canonicalPrefixEndIndex', transcript_turn_backfill_progress.captured_tail_index,
             'canonicalPrefixTurnCount', CASE
               WHEN NOT (transcript_turn_backfill_progress.reducer_state ? 'sourceSequenceComplete')
                 OR transcript_turn_backfill_progress.reducer_state->'sourceSequenceComplete' = 'true'::jsonb
               THEN transcript_turn_backfill_progress.terminal_turn_count
               ELSE NULL END)
           ELSE transcript_turn_backfill_progress.reducer_state
         END,
         recovery_generation = CASE
           WHEN $10
           THEN transcript_turn_backfill_progress.recovery_generation + 1
           ELSE transcript_turn_backfill_progress.recovery_generation
         END,
         recovery_algorithm = CASE
           WHEN $10 THEN 2
           WHEN $12 THEN 3
           ELSE transcript_turn_backfill_progress.recovery_algorithm
         END,
         publication_cursor = CASE
           WHEN $10
           THEN 0
           ELSE transcript_turn_backfill_progress.publication_cursor
         END,
         status = 'partial',
         lease_token = excluded.lease_token,
         lease_epoch = transcript_turn_backfill_progress.lease_epoch + 1,
         lease_expires_at = excluded.lease_expires_at,
         last_error_code = NULL,
         updated_at = now()
       WHERE (
           NOT (
             transcript_turn_backfill_progress.status = 'ready'
             AND transcript_turn_backfill_progress.captured_tail_index >= excluded.captured_tail_index
           )
           OR $10
           OR ${DEFERRED_TURN_CHECKPOINT_SQL}
         )
         AND NOT (
           transcript_turn_backfill_progress.lease_token IS NOT NULL
           AND transcript_turn_backfill_progress.lease_expires_at > now()
         )
       RETURNING *`,
      [
        input.orgId,
        input.environment,
        input.chatSessionId,
        input.sourceSessionId,
        input.projectionVersion,
        input.capturedTailIndex,
        JSON.stringify({ turns: [], settledTurnIds: [] }),
        leaseToken,
        input.leaseSeconds,
        restartGeneration,
        input.expectedBoundary?.updatedAt ?? null,
        resumeVerifiedPrefix
      ]
    );
    const claimed = rows.rows[0];
    if (claimed === undefined) {
      const existing = (await client.query<StoredBackfillStatusRow>(
        `SELECT captured_tail_index, next_event_index, status, terminal_turn_count, payload_bytes,
                last_error_code,
                (lease_token IS NOT NULL AND lease_expires_at > now()) AS lease_active
           FROM transcript_turn_backfill_progress
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
        [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
      )).rows[0];
      if (existing?.status === "ready" && Number(existing.captured_tail_index) >= input.capturedTailIndex) {
        if (input.expectedBoundary?.updatedAt !== undefined) {
          await client.query(
            `UPDATE transcript_turn_backfill_progress SET source_chat_updated_at = $5
              WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
            [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.expectedBoundary.updatedAt]
          );
        }
        const terminal = (await client.query<{
          turn_sequence: string;
          terminal_state: TerminalTurnWrite["state"];
          terminal_at: Date | null;
        }>(
          `SELECT COALESCE(source_turn_sequence, turn_sequence) AS turn_sequence, terminal_state, terminal_at FROM transcript_terminal_turns
            WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
              AND source_end_index <= $5 AND payload->>'agentReply' IS NULL
            ORDER BY turn_sequence DESC LIMIT 1`,
          [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.capturedTailIndex]
        )).rows[0];
        if (terminal !== undefined) await settleActiveChatFromTerminalTurn(client, {
          ...input,
          turnSequence: Number(terminal.turn_sequence),
          state: terminal.terminal_state,
          terminalAt: terminal.terminal_at
        });
        await repairCanonicalChatBoundary(client, input);
        await promoteLegacyTranscript(client, input);
        return { status: "ready" };
      }
      return { status: "busy" };
    }
    const progress = backfillProgress(claimed);
    if (progress.leaseExpiresAt === null) throw new Error("claimed backfill is missing its lease expiry");
    // A new generation rescans the frozen prefix. Its predecessor is derived
    // assembly only, so retaining it would duplicate every published payload
    // until the chat is deleted.
    await client.query(
      `DELETE FROM transcript_turn_backfill_staging
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
          AND recovery_generation <> $5`,
      [
        input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
        progress.recoveryGeneration
      ]
    );
    return {
      ...progress,
      status: "claimed",
      phase: progress.nextEventIndex <= progress.capturedTailIndex ? "scanning" : "publishing",
      leaseToken,
      leaseExpiresAt: progress.leaseExpiresAt
    };
  });
}


/** Only a complete canonical scan can lower a saved source boundary. */
async function repairCanonicalChatBoundary(client: PoolClient, input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly expectedBoundary?: TranscriptTurnBackfillBoundary;
  readonly capturedTailIndex?: number;
}): Promise<void> {
  const boundary = input.expectedBoundary;
  if (input.capturedTailIndex === undefined || boundary === undefined || boundary.runStatus === "running") return;
  const canonical = (await client.query<{
    turn_sequence: string; display_turn_sequence: string; terminal_state: TerminalTurnState; terminal_at: Date | null;
  }>(
    `SELECT COALESCE(turn.source_turn_sequence, turn.turn_sequence) AS turn_sequence,
            turn.turn_sequence AS display_turn_sequence, turn.terminal_state, turn.terminal_at
       FROM transcript_terminal_turns AS turn
       JOIN transcript_turn_backfill_progress AS progress
         USING (org_id, environment, source_session_id, projection_version)
      WHERE turn.org_id = $1 AND turn.environment = $2 AND turn.source_session_id = $3
        AND turn.projection_version = $4 AND turn.payload->>'agentReply' IS DISTINCT FROM 'true' AND progress.recovery_algorithm IN (2, 3)
        AND progress.status = 'ready' AND progress.next_event_index > progress.captured_tail_index
        AND progress.captured_tail_index >= $5
        AND progress.terminal_turn_count = (
          SELECT COUNT(*) FROM transcript_terminal_turns AS stored
           WHERE stored.org_id = $1 AND stored.environment = $2 AND stored.source_session_id = $3
             AND stored.projection_version = $4 AND stored.payload->>'agentReply' IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM transcript_terminal_turns AS stored
           WHERE stored.org_id = $1 AND stored.environment = $2 AND stored.source_session_id = $3
             AND stored.projection_version = $4 AND stored.payload->>'agentReply' IS NULL
             AND (stored.source_start_index IS NULL OR stored.source_end_index IS NULL
                  OR stored.source_end_index > progress.captured_tail_index))
      ORDER BY turn.source_end_index DESC LIMIT 1`,
    [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.capturedTailIndex]
  )).rows[0];
  if (canonical === undefined) return;
  const sequence = Number(canonical.turn_sequence);
  if (sequence > boundary.turnSequence) return;
  const [complete] = await terminalSequenceCompleteness(client, {
    ...input, sourceSessionIds: [input.sourceSessionId], expectedSequences: [sequence]
  });
  if (!complete) return; // A canonical gap is still a gap, even with a ready checkpoint.
  const scope = [input.orgId, input.environment, input.chatSessionId, input.projectionVersion];
  if (input.sourceSessionId === input.chatSessionId) {
    if (sequence === boundary.turnSequence) return;
    // Legacy boundaries used either automation retry counts or saved display ordinals.
    const result = await client.query(
      `UPDATE console_chats AS chat SET run_sequence = $5
        WHERE chat.org_id = $1 AND chat.environment = $2 AND chat.session_id = $3
          AND chat.transcript_projection_version = $4 AND chat.run_sequence = $6
          AND chat.run_status = $7
          AND ((chat.run_status IN ('done', 'failed') AND EXISTS (
            SELECT 1 FROM automation_definition_runs AS run
             WHERE run.org_id = $1 AND run.session_id = $3 AND run.status IN ('completed', 'failed')
               AND run.result_repair_attempts = $6 AND run.finished_at <= $8))
            OR (chat.run_status IN ('done', 'failed', 'waiting') AND $9::bigint = $6
              AND $10::timestamptz IS NOT NULL AND chat.updated_at = $10::timestamptz))`,
      [...scope, sequence, boundary.turnSequence, boundary.runStatus, canonical.terminal_at,
        Number(canonical.display_turn_sequence), boundary.updatedAt ?? null]
    );
    if (result.rowCount !== 1) return;
    await settleActiveChatFromTerminalTurn(client, {
      ...input, turnSequence: sequence, state: canonical.terminal_state, terminalAt: canonical.terminal_at
    });
  } else {
    // Retired sessions have frozen bounds. Locate by identity and compare the
    // pre-tail value so continuation or a concurrent metadata change cannot lose.
    const result = await client.query<{
      run_sequence: string; run_status: string; prior_session_ids: unknown; prior_session_run_sequences: unknown;
    }>(
      `UPDATE console_chats AS chat SET prior_session_run_sequences = jsonb_set(
         chat.prior_session_run_sequences, ARRAY[(source.ordinality - 1)::text], to_jsonb($5::bigint))
        FROM console_chats AS snapshot,
             LATERAL jsonb_array_elements_text(snapshot.prior_session_ids) WITH ORDINALITY AS source(id, ordinality)
       WHERE chat.org_id = $1 AND chat.environment = $2 AND chat.session_id = $3
         AND chat.transcript_projection_version = $4
         AND snapshot.org_id = chat.org_id AND snapshot.session_id = chat.session_id
         AND source.id = $6
         AND chat.prior_session_ids = snapshot.prior_session_ids
         AND (chat.prior_session_run_sequences ->> (source.ordinality - 1)::int)::bigint = $7
       RETURNING chat.run_sequence, chat.run_status, chat.prior_session_ids, chat.prior_session_run_sequences`,
      [...scope, sequence, input.sourceSessionId, boundary.turnSequence]
    );
    const chat = result.rows[0];
    if (chat !== undefined && (chat.run_status === "done" || chat.run_status === "failed")) {
      await clearCompleteChatRecovery(client, input, Number(chat.run_sequence), chat);
    }
  }
}

/**
 * Whether the turn this transaction just wrote ended while required input was
 * still open. An `approval` artifact whose status never reached a terminal
 * outcome is a question card nobody answered, and a `tool` artifact whose
 * projected output still asks for a sign-in, OAuth app setup or a credential
 * is a connection card left pending: either way the chat is blocked on the
 * person rather than finished.
 */
async function terminalTurnAwaitingInput(
  client: PoolClient,
  input: Pick<TerminalTurnWrite, "orgId" | "environment" | "sourceSessionId" | "projectionVersion" | "turnSequence">
    & { readonly turnId?: string }
): Promise<boolean> {
  const rows = await client.query<{ blocked: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM transcript_terminal_turns turn
         CROSS JOIN LATERAL jsonb_array_elements(
           COALESCE(turn.payload -> 'artifacts', '[]'::jsonb)
         ) AS artifact
        WHERE turn.org_id = $1 AND turn.environment = $2 AND turn.source_session_id = $3
          AND turn.projection_version = $4 AND turn.payload->>'agentReply' IS DISTINCT FROM 'true'
          AND (($6::text IS NOT NULL AND turn.turn_id = $6)
            OR ($6::text IS NULL AND COALESCE(turn.source_turn_sequence, turn.turn_sequence) = $5))
          AND (
            (
              artifact ->> 'kind' = 'approval'
              AND artifact ->> 'status' NOT IN ('resolved', 'approved', 'denied', 'rejected', 'answered')
            )
            OR (
              artifact ->> 'kind' = 'tool'
              AND artifact -> 'output' ->> 'status' IN ('sign_in', 'needs_oauth_app', 'needs_key')
            )
          )
     ) AS blocked`,
    [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.turnSequence, input.turnId ?? null]
  );
  return rows.rows[0]?.blocked === true;
}

/** Keeps the stored turn and the boundary used to check it in one transaction. */
async function settleActiveChatFromTerminalTurn(
  client: PoolClient,
  input: Pick<
    TerminalTurnWrite,
    "orgId" | "environment" | "chatSessionId" | "sourceSessionId" | "projectionVersion" | "turnSequence" | "state" | "terminalAt"
  > & { readonly turnId?: string }
): Promise<void> {
  if (input.sourceSessionId !== input.chatSessionId) return;
  const status = input.state === "failed"
    ? "failed"
    : input.state === "completed" && await terminalTurnAwaitingInput(client, input)
      ? "waiting"
      : "done";
  const settle = (verifiedLegacyBoundary: boolean) => client.query<{
    prior_session_ids: unknown;
    prior_session_run_sequences: unknown;
  }>(
    `UPDATE console_chats SET
       run_status = $5,
       run_sequence = $6,
       run_status_repaired = false,
       transcript_recovery_due_at = COALESCE(transcript_recovery_due_at, now())
     WHERE org_id = $1
       AND environment = $2
       AND session_id = $3
       AND (transcript_projection_version = $4 OR (
         $8::boolean AND transcript_projection_version IS NULL AND run_sequence = $6
       ))
       AND (run_sequence <= $6 OR EXISTS (
         SELECT 1 FROM automation_definition_runs AS run
          WHERE run.org_id = $1 AND run.session_id = $3
            AND run.status IN ('completed', 'failed') AND run.finished_at <= $7
            AND console_chats.run_sequence = floor(extract(epoch FROM run.created_at) * 1000)::bigint * 1000 + run.result_repair_attempts
       ))
     RETURNING prior_session_ids, prior_session_run_sequences`,
    [
      input.orgId,
      input.environment,
      input.chatSessionId,
      input.projectionVersion,
      status,
      input.turnSequence,
      input.terminalAt,
      verifiedLegacyBoundary
    ]
  );
  let rows = await settle(false);
  if (rows.rows.length === 0) {
    const legacy = await client.query(`SELECT 1 FROM console_chats
      WHERE org_id=$1 AND environment=$2 AND session_id=$3
        AND transcript_projection_version IS NULL AND run_sequence=$4 FOR UPDATE`,
    [input.orgId, input.environment, input.chatSessionId, input.turnSequence]);
    if (legacy.rows.length > 0) {
      const [proof] = await canonicalSequenceCoverage(client, {
        ...input, sourceSessionIds: [input.chatSessionId]
      });
      if (proof?.complete && !proof.pendingMissing && proof.lastSequence === input.turnSequence) rows = await settle(true);
    }
  }
  await clearCompleteChatRecovery(client, input, input.turnSequence, rows.rows[0]);
}

async function clearCompleteChatRecovery(
  client: PoolClient,
  input: Pick<TerminalTurnWrite, "orgId" | "environment" | "chatSessionId" | "projectionVersion">,
  currentSequence: number,
  row: { prior_session_ids: unknown; prior_session_run_sequences: unknown } | undefined
): Promise<void> {
  const priorSessionIds = Array.isArray(row?.prior_session_ids)
    && row.prior_session_ids.every((entry): entry is string => typeof entry === "string")
    ? [...row.prior_session_ids].reverse()
    : null;
  const priorSequences = priorSessionIds === null
    ? null
    : storedPriorRunSequences(row?.prior_session_run_sequences, priorSessionIds.length)?.reverse() ?? null;
  if (priorSessionIds === null || priorSequences === null) return;
  const complete = await terminalSequenceCompleteness(client, {
    orgId: input.orgId,
    environment: input.environment,
    projectionVersion: input.projectionVersion,
    sourceSessionIds: [input.chatSessionId, ...priorSessionIds],
    expectedSequences: [currentSequence, ...priorSequences]
  });
  if (!complete.every(Boolean)) return;
  await client.query(
    `UPDATE console_chats SET
       transcript_recovery_due_at = NULL,
       transcript_recovery_attempts = 0,
       transcript_recovery_lease_token = NULL,
       transcript_recovery_lease_expires_at = NULL,
       transcript_recovery_capability_hash = NULL,
       transcript_recovery_capability_session_id = NULL
     WHERE org_id = $1 AND environment = $2 AND session_id = $3`,
    [input.orgId, input.environment, input.chatSessionId]
  );
}

/** Loads only touched candidates, including verified rows preceding an incremental resume. */
export async function loadTranscriptTurnBackfillStagedTurns(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly recoveryGeneration: number;
  readonly turnIds: readonly string[];
}): Promise<readonly TranscriptTurnBackfillStagedTurn[]> {
  const turnIds = [...new Set(input.turnIds.filter((turnId) => turnId.length > 0))];
  if (turnIds.length === 0) return [];
  const rows = await query<StoredStagedTurnRow>(
    `WITH staged AS (
     SELECT turn_id, turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
            payload, payload_hash, payload_bytes, published_at
       FROM transcript_turn_backfill_staging
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
        AND recovery_generation = $5 AND turn_id = ANY($6::text[])
     )
     SELECT * FROM staged
     UNION ALL
     SELECT turn.turn_id, turn.turn_sequence, turn.terminal_state, turn.terminal_at,
            turn.source_start_index, turn.source_end_index, turn.payload, turn.payload_hash, turn.payload_bytes,
            NULL::timestamptz AS published_at
       FROM transcript_terminal_turns AS turn
       JOIN transcript_turn_backfill_progress AS progress
         USING (org_id, environment, source_session_id, projection_version)
      WHERE turn.org_id = $1 AND turn.environment = $2 AND turn.source_session_id = $3
        AND turn.projection_version = $4 AND turn.turn_id = ANY($6::text[])
        AND progress.recovery_generation = $5 AND progress.recovery_algorithm = 3
        AND turn.source_start_index IS NOT NULL
        AND turn.source_end_index <= (progress.reducer_state ->> 'canonicalPrefixEndIndex')::bigint
        AND NOT EXISTS (SELECT 1 FROM staged WHERE staged.turn_id = turn.turn_id)`,
    [
      input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
      input.recoveryGeneration, turnIds
    ]
  );
  return rows.map(stagedTurnFromRow);
}

/** Persists sanitized reconstruction candidates without publishing display rows. */
export async function stageTranscriptTurnBackfillSlice(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly recoveryGeneration: number;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly expectedStartIndex: number;
  readonly nextEventIndex: number;
  readonly reducerState: unknown;
  readonly turns: readonly TranscriptTurnBackfillStagedTurn[];
}): Promise<TranscriptTurnBackfillCommitOutcome> {
  requireBackfillSlice(input);
  const reducerText = stableJson(input.reducerState);
  if (Buffer.byteLength(reducerText) > MAX_BACKFILL_REDUCER_BYTES) {
    throw new Error("transcript turn reducer checkpoint exceeds its byte limit");
  }
  for (const turn of input.turns) validateStagedTurn(turn, input.expectedStartIndex, input.nextEventIndex);

  return transaction(async (client) => {
    await lockProjectionSessions(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId]);
    if (!await currentChatContainsSource(client, input)) return "missing_chat";
    if (await projectionRevoked(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId])) {
      return "revoked";
    }
    await authorizeTranscriptBackfillAlgorithmTwo(client);
    const progress = (await client.query<StoredBackfillProgressRow>(
      `SELECT *, (lease_token IS NOT NULL AND lease_expires_at > now()) AS lease_active
         FROM transcript_turn_backfill_progress
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
        FOR UPDATE`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
    )).rows[0];
    if (progress === undefined || progress.chat_session_id !== input.chatSessionId
      || Number(progress.recovery_generation) !== input.recoveryGeneration
      || (progress.recovery_algorithm !== 2 && progress.recovery_algorithm !== 3)
      || progress.lease_token !== input.leaseToken || Number(progress.lease_epoch) !== input.leaseEpoch
      || progress.lease_active !== true || Number(progress.next_event_index) !== input.expectedStartIndex) {
      return "lease_lost";
    }
    if (input.nextEventIndex > Number(progress.captured_tail_index) + 1) {
      throw new Error("backfill slice cannot advance beyond its captured Eve tail");
    }
    for (const turn of input.turns) {
      await upsertStagedTranscriptTurn(client, input, turn);
    }
    await client.query(
      `UPDATE transcript_turn_backfill_progress SET
         next_event_index = $7, reducer_state = $8::jsonb, status = 'partial',
         lease_token = NULL, lease_expires_at = NULL, last_error_code = NULL, updated_at = now()
       WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
         AND recovery_generation = $5 AND lease_token = $6`,
      [
        input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
        input.recoveryGeneration, input.leaseToken, input.nextEventIndex, reducerText
      ]
    );
    return "partial";
  });
}

/** Saves bounded source restoration without changing canonical coverage or staged turns. */
export async function checkpointTranscriptTurnBackfillSource(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly recoveryGeneration: number;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly expectedStartIndex: number;
  readonly expectedSourceIndex: number;
  readonly nextSourceIndex: number;
  readonly sourceCheckpoint: unknown;
}): Promise<TranscriptTurnBackfillCommitOutcome> {
  for (const [name, value] of Object.entries({ orgId: input.orgId, environment: input.environment,
    chatSessionId: input.chatSessionId, sourceSessionId: input.sourceSessionId, leaseToken: input.leaseToken })) requireText(name, value);
  for (const [name, value] of Object.entries({ projectionVersion: input.projectionVersion, recoveryGeneration: input.recoveryGeneration })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer`);
  }
  for (const [name, value] of Object.entries({ leaseEpoch: input.leaseEpoch, expectedStartIndex: input.expectedStartIndex,
    expectedSourceIndex: input.expectedSourceIndex, nextSourceIndex: input.nextSourceIndex })) requireNonnegativeInteger(name, value);
  if (input.nextSourceIndex <= input.expectedSourceIndex || input.nextSourceIndex > input.expectedStartIndex
    || input.sourceCheckpoint === null || typeof input.sourceCheckpoint !== "object"
    || Reflect.get(input.sourceCheckpoint, "nextIndex") !== input.nextSourceIndex) throw new Error("source restoration must advance within the canonical cursor");
  const checkpoint = stableJson(input.sourceCheckpoint);
  if (Buffer.byteLength(checkpoint) > MAX_BACKFILL_REDUCER_BYTES) throw new Error("transcript source checkpoint exceeds its byte limit");
  return transaction(async client => {
    await lockProjectionSessions(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId]);
    if (!await currentChatContainsSource(client, input)) return "missing_chat";
    if (await projectionRevoked(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId])) return "revoked";
    await authorizeTranscriptBackfillAlgorithmTwo(client);
    const progress = (await client.query<StoredBackfillProgressRow>(
      `SELECT *, (lease_token IS NOT NULL AND lease_expires_at > now()) AS lease_active
         FROM transcript_turn_backfill_progress
        WHERE org_id=$1 AND environment=$2 AND source_session_id=$3 AND projection_version=$4 FOR UPDATE`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion])).rows[0];
    if (progress === undefined || progress.chat_session_id !== input.chatSessionId
      || Number(progress.recovery_generation) !== input.recoveryGeneration
      || progress.recovery_algorithm !== 2 && progress.recovery_algorithm !== 3
      || progress.lease_token !== input.leaseToken || Number(progress.lease_epoch) !== input.leaseEpoch
      || progress.lease_active !== true || Number(progress.next_event_index) !== input.expectedStartIndex
      || ((progress.reducer_state as { sourceCheckpoint?: { nextIndex?: number } }).sourceCheckpoint?.nextIndex ?? 0) !== input.expectedSourceIndex) return "lease_lost";
    const reducerState = stableJson({ ...progress.reducer_state as Record<string, unknown>, sourceCheckpoint: input.sourceCheckpoint });
    if (Buffer.byteLength(reducerState) > MAX_BACKFILL_REDUCER_BYTES) throw new Error("transcript turn reducer checkpoint exceeds its byte limit");
    await client.query(`UPDATE transcript_turn_backfill_progress SET
      reducer_state=$7::jsonb, status='partial',
      lease_token=NULL, lease_expires_at=NULL, last_error_code=NULL, updated_at=now()
      WHERE org_id=$1 AND environment=$2 AND source_session_id=$3 AND projection_version=$4
        AND recovery_generation=$5 AND lease_token=$6`,
    [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.recoveryGeneration, input.leaseToken, reducerState]);
    return "partial";
  });
}

/** Publishes one bounded batch after scanning the frozen source prefix. */
export async function publishTranscriptTurnBackfillSlice(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly recoveryGeneration: number;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly maxTurns: number;
  readonly capturedTailIndex?: number;
  readonly expectedBoundary?: TranscriptTurnBackfillBoundary;
}): Promise<{
  readonly status: TranscriptTurnBackfillCommitOutcome;
  readonly turnsPublished: number;
  readonly staleCoverage?: StaleCoverageReplacement;
}> {
  if (!Number.isSafeInteger(input.maxTurns) || input.maxTurns < 1 || input.maxTurns > 1_000) {
    throw new Error("maxTurns must be a safe integer between 1 and 1000");
  }
  return transaction(async (client) => {
    await lockProjectionSessions(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId]);
    if (!await currentChatContainsSource(client, input)) return { status: "missing_chat", turnsPublished: 0 };
    if (await projectionRevoked(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId])) {
      return { status: "revoked", turnsPublished: 0 };
    }
    await authorizeTranscriptBackfillAlgorithmTwo(client);
    const progress = (await client.query<StoredBackfillProgressRow>(
      `SELECT *, (lease_token IS NOT NULL AND lease_expires_at > now()) AS lease_active
         FROM transcript_turn_backfill_progress
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
        FOR UPDATE`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
    )).rows[0];
    if (progress === undefined || progress.chat_session_id !== input.chatSessionId
      || Number(progress.recovery_generation) !== input.recoveryGeneration
      || (progress.recovery_algorithm !== 2 && progress.recovery_algorithm !== 3)
      || progress.lease_token !== input.leaseToken || Number(progress.lease_epoch) !== input.leaseEpoch
      || progress.lease_active !== true || Number(progress.next_event_index) <= Number(progress.captured_tail_index)) {
      return { status: "lease_lost", turnsPublished: 0 };
    }
    const stagedRows = (await client.query<StoredStagedTurnRow>(
      `SELECT turn_id, turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
              payload, payload_hash, payload_bytes, published_at
         FROM transcript_turn_backfill_staging
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
          AND recovery_generation = $5 AND published_at IS NULL
        ORDER BY turn_sequence, source_end_index, turn_id
        LIMIT $6
        FOR UPDATE`,
      [
        input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
        input.recoveryGeneration, input.maxTurns
      ]
    )).rows;
    const stagedTurns = stagedRows.map(stagedTurnFromRow);
    const preparedTurns = stagedTurns.map((turn) => ({
      input: {
        ...turn,
        orgId: input.orgId,
        environment: input.environment,
        chatSessionId: input.chatSessionId,
        sourceSessionId: input.sourceSessionId,
        projectionVersion: input.projectionVersion
      },
      prepared: preparePayload(turn.payload)
    }));
    await insertTerminalTurns(client, preparedTurns);
    // Publication may insert, keep, or canonically repair each turn. The log
    // takes whatever is now stored, so it never disagrees with this table.
    await appendStoredTurnsToChatLog(client, { ...input, turnIds: stagedTurns.map((turn) => turn.turnId) });
    if (stagedTurns.length > 0) {
      await client.query(
        `UPDATE transcript_turn_backfill_staging SET published_at = now()
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
            AND recovery_generation = $5 AND turn_id = ANY($6::text[])`,
        [
          input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
          input.recoveryGeneration, stagedTurns.map((turn) => turn.turnId)
        ]
      );
    }
    const totals = (await client.query<{ count: string; bytes: string }>(
      `SELECT COUNT(*)::text AS count, COALESCE(SUM(payload_bytes), 0)::text AS bytes
         FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
          AND source_start_index IS NOT NULL AND source_end_index IS NOT NULL`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
    )).rows[0] ?? { count: "0", bytes: "0" };
    const latest = (await client.query<Pick<StoredStagedTurnRow, "turn_id" | "turn_sequence" | "source_end_index">>(
      `SELECT turn_id, COALESCE(source_turn_sequence, turn_sequence) AS turn_sequence, source_end_index
         FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
          AND source_start_index IS NOT NULL AND source_end_index IS NOT NULL
        ORDER BY source_end_index DESC, turn_sequence DESC, turn_id DESC
        LIMIT 1`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
    )).rows[0];
    const remaining = (await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM transcript_turn_backfill_staging
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
            AND recovery_generation = $5 AND published_at IS NULL
       ) AS exists`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.recoveryGeneration]
    )).rows[0]?.exists === true;
    const sourceSequenceComplete = (await client.query<{ complete: boolean }>(
      `WITH prefix AS (
         SELECT CASE WHEN recovery_algorithm = 3
                  THEN (reducer_state->>'canonicalPrefixTurnCount')::bigint ELSE 0 END AS count,
                CASE WHEN recovery_algorithm = 3
                  THEN (reducer_state->>'canonicalPrefixEndIndex')::bigint ELSE -1 END AS end_index
           FROM transcript_turn_backfill_progress
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
            AND recovery_generation = $5
       ), suffix AS (
         SELECT staged.turn_sequence FROM transcript_turn_backfill_staging staged CROSS JOIN prefix
          WHERE staged.org_id = $1 AND staged.environment = $2 AND staged.source_session_id = $3
            AND staged.projection_version = $4 AND staged.recovery_generation = $5
            AND staged.source_start_index > prefix.end_index
       )
       SELECT COALESCE(prefix.count IS NOT NULL
         AND COALESCE(MIN(suffix.turn_sequence) >= prefix.count, true)
         AND prefix.count + COUNT(DISTINCT suffix.turn_sequence)
           = GREATEST(prefix.count, COALESCE(MAX(suffix.turn_sequence), -1) + 1), false) AS complete
         FROM prefix LEFT JOIN suffix ON true
        GROUP BY prefix.count`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, input.recoveryGeneration]
    )).rows[0]?.complete === true;
    const unresolvedLiveRow = (await client.query(
      `SELECT 1 FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
          AND (source_start_index IS NULL OR source_end_index IS NULL)
          AND payload->>'agentReply' IS DISTINCT FROM 'true'
        LIMIT 1`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
    )).rowCount !== 0;
    const ready = !remaining && !unresolvedLiveRow && !hasOpenTranscriptTurns(progress.reducer_state);
    const status: TranscriptTurnReadiness = ready ? "ready" : "partial";
    await client.query(
      `UPDATE transcript_turn_backfill_progress SET
         status = $7, publication_cursor = publication_cursor + $8,
         last_terminal_end_index = $9, last_terminal_sequence = $10, last_terminal_turn_id = $11,
         terminal_turn_count = $12, payload_bytes = $13, lease_token = NULL, lease_expires_at = NULL,
         reducer_state = jsonb_set(reducer_state, '{sourceSequenceComplete}', to_jsonb($14::boolean)),
         last_error_code = NULL, updated_at = now()
       WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
         AND recovery_generation = $5 AND lease_token = $6`,
      [
        input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
        input.recoveryGeneration, input.leaseToken, status, stagedRows.length,
        latest === undefined ? null : Number(latest.source_end_index),
        latest === undefined ? null : Number(latest.turn_sequence),
        latest?.turn_id ?? null, Number(totals.count), Number(totals.bytes), sourceSequenceComplete
      ]
    );
    // A late artifact can put an old turn's end past a new turn that is still
    // staged. Advance the coverage totals only after publishing all staged turns.
    let staleCoverage: StaleCoverageReplacement | undefined;
    if (latest !== undefined && !remaining) {
      staleCoverage = await advanceCoverage(client, input, {
        sourceEndIndex: Number(latest.source_end_index),
        turnSequence: Number(latest.turn_sequence),
        turnId: latest.turn_id,
        terminalTurnCount: Number(totals.count),
        payloadBytes: Number(totals.bytes)
      }, true);
    } else if (ready) {
      await advanceCoverage(client, input, {
        sourceEndIndex: Math.max(Number(progress.captured_tail_index), 0),
        turnSequence: 0,
        turnId: EMPTY_TRANSCRIPT_COVERAGE_TURN_ID,
        terminalTurnCount: 0,
        payloadBytes: 0
      });
    }
    await client.query(
      `UPDATE transcript_turn_coverage SET readiness = $5, updated_at = now()
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion, status]
    );
    if (input.sourceSessionId === input.chatSessionId && preparedTurns.length > 0) {
      await settleActiveChatFromTerminalTurn(client, preparedTurns.at(-1)!.input);
    }
    if (ready) {
      await repairCanonicalChatBoundary(client, input);
      await promoteLegacyTranscript(client, input);
      await client.query(
        `DELETE FROM transcript_turn_backfill_staging
          WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
            AND recovery_generation = $5`,
        [
          input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
          input.recoveryGeneration
        ]
      );
    }
    return { status, turnsPublished: stagedRows.length, ...(staleCoverage === undefined ? {} : { staleCoverage }) };
  });
}

function requireBackfillSlice(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly recoveryGeneration: number;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly expectedStartIndex: number;
  readonly nextEventIndex: number;
}): void {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("sourceSessionId", input.sourceSessionId);
  requireText("leaseToken", input.leaseToken);
  if (!Number.isSafeInteger(input.projectionVersion) || input.projectionVersion < 1) {
    throw new Error("projectionVersion must be a positive safe integer");
  }
  if (!Number.isSafeInteger(input.recoveryGeneration) || input.recoveryGeneration < 1) {
    throw new Error("recoveryGeneration must be a positive safe integer");
  }
  requireNonnegativeInteger("leaseEpoch", input.leaseEpoch);
  requireNonnegativeInteger("expectedStartIndex", input.expectedStartIndex);
  requireNonnegativeInteger("nextEventIndex", input.nextEventIndex);
  if (input.nextEventIndex <= input.expectedStartIndex) {
    throw new Error("a backfill slice must advance the event cursor");
  }
}

function validateStagedTurn(
  turn: TranscriptTurnBackfillStagedTurn,
  expectedStartIndex: number,
  nextEventIndex: number
): void {
  if (turn.sourceStartIndex === null || turn.sourceEndIndex === null) {
    throw new Error("staged terminal turns must retain source bounds");
  }
  if (turn.sourceEndIndex < expectedStartIndex || turn.sourceEndIndex >= nextEventIndex) {
    throw new Error("staged terminal turns must end inside the committed slice");
  }
  validateWrite({
    ...turn,
    orgId: "staging",
    environment: "staging",
    chatSessionId: "staging",
    sourceSessionId: "staging",
    projectionVersion: 1
  }, undefined);
}

async function upsertStagedTranscriptTurn(
  client: PoolClient,
  scope: Pick<
    Parameters<typeof stageTranscriptTurnBackfillSlice>[0],
    "orgId" | "environment" | "sourceSessionId" | "projectionVersion" | "recoveryGeneration"
  >,
  turn: TranscriptTurnBackfillStagedTurn
): Promise<void> {
  const prepared = preparePayload(turn.payload);
  const existing = (await client.query<StoredStagedTurnRow>(
    `SELECT turn_id, turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
            payload, payload_hash, payload_bytes, published_at
       FROM transcript_turn_backfill_staging
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
        AND recovery_generation = $5 AND turn_id = $6
      FOR UPDATE`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion, scope.recoveryGeneration, turn.turnId]
  )).rows[0];
  if (existing === undefined) {
    await client.query(
      `INSERT INTO transcript_turn_backfill_staging
         (org_id, environment, source_session_id, projection_version, recovery_generation, turn_id,
          turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
          payload, payload_hash, payload_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)`,
      [
        scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion, scope.recoveryGeneration,
        turn.turnId, turn.turnSequence, turn.state, turn.terminalAt, turn.sourceStartIndex, turn.sourceEndIndex,
        prepared.text, prepared.hash, prepared.bytes
      ]
    );
    return;
  }
  const existingEnd = Number(existing.source_end_index);
  const sameEnding = existing.terminal_state === turn.state
    && (existing.terminal_at?.toISOString() ?? null) === (turn.terminalAt?.toISOString() ?? null);
  // Eve can write a turn's two endings out of time order. When a later slice
  // finds an ending that happened earlier than the staged one, it replaces it;
  // any other change to a staged ending is still a conflict.
  const earlierEnding = !sameEnding && turn.sourceEndIndex! > existingEnd
    && turn.terminalAt !== null && existing.terminal_at !== null && turn.terminalAt < existing.terminal_at;
  if (Number(existing.turn_sequence) !== turn.turnSequence || (!sameEnding && !earlierEnding)) {
    throw new Error("conflicting staged terminal turn identity");
  }
  if (turn.sourceEndIndex! < existingEnd) return;
  if (turn.sourceEndIndex === existingEnd && existing.payload_hash !== prepared.hash) {
    throw new Error("conflicting staged terminal turn payload");
  }
  if (turn.sourceEndIndex === existingEnd) return;
  await client.query(
    `UPDATE transcript_turn_backfill_staging SET
       source_start_index = LEAST(source_start_index, $7), source_end_index = $8,
       payload = $9::jsonb, payload_hash = $10, payload_bytes = $11, published_at = NULL,
       terminal_state = $12, terminal_at = $13
     WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
       AND recovery_generation = $5 AND turn_id = $6`,
    [
      scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion, scope.recoveryGeneration,
      turn.turnId, turn.sourceStartIndex, turn.sourceEndIndex, prepared.text, prepared.hash, prepared.bytes,
      turn.state, turn.terminalAt
    ]
  );
}

function stagedTurnFromRow(row: StoredStagedTurnRow): TranscriptTurnBackfillStagedTurn {
  return {
    turnId: row.turn_id,
    turnSequence: Number(row.turn_sequence),
    state: row.terminal_state,
    terminalAt: row.terminal_at,
    sourceStartIndex: Number(row.source_start_index),
    sourceEndIndex: Number(row.source_end_index),
    payload: row.payload
  };
}

export async function getTranscriptTurnBackfillProgress(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
}): Promise<TranscriptTurnBackfillProgress | null> {
  const rows = await query<StoredBackfillProgressRow>(
    `SELECT * FROM transcript_turn_backfill_progress
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion]
  );
  return rows[0] === undefined ? null : backfillProgress(rows[0]);
}

/** Lightweight operator status that deliberately excludes the reducer checkpoint. */
export async function getTranscriptTurnBackfillStatus(scope: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
}): Promise<TranscriptTurnBackfillStatus | null> {
  const rows = await query<StoredBackfillStatusRow>(
    `SELECT captured_tail_index, next_event_index, recovery_generation, recovery_algorithm, publication_cursor,
            status, terminal_turn_count, payload_bytes, last_error_code, updated_at
       FROM transcript_turn_backfill_progress
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
    [scope.orgId, scope.environment, scope.sourceSessionId, scope.projectionVersion]
  );
  const row = rows[0];
  return row === undefined ? null : {
    capturedTailIndex: Number(row.captured_tail_index),
    nextEventIndex: Number(row.next_event_index),
    recoveryGeneration: Number(row.recovery_generation),
    recoveryAlgorithm: row.recovery_algorithm,
    publicationCursor: Number(row.publication_cursor),
    readiness: row.status,
    terminalTurnCount: Number(row.terminal_turn_count),
    payloadBytes: Number(row.payload_bytes),
    lastErrorCode: row.last_error_code,
    updatedAt: row.updated_at
  };
}

/** Yields an owned slice at its batch deadline without changing its saved cursor. */
export async function releaseTranscriptTurnBackfill(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
}): Promise<boolean> {
  return transaction(async (client) => {
    await authorizeTranscriptBackfillAlgorithmTwo(client);
    const updated = await client.query(
      `UPDATE transcript_turn_backfill_progress SET
         status = 'partial', lease_token = NULL, lease_expires_at = NULL,
         last_error_code = NULL, updated_at = now()
       WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
         AND lease_token = $5 AND lease_epoch = $6
       RETURNING source_session_id`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
        input.leaseToken, input.leaseEpoch]
    );
    return updated.rowCount === 1;
  });
}

/** Releases an owned slice after a retryable source or database failure. */
export async function markTranscriptTurnBackfillFailure(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionId: string;
  readonly projectionVersion: number;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly errorCode: string;
}): Promise<boolean> {
  if (!/^[a-z0-9_.-]{1,64}$/.test(input.errorCode)) {
    throw new Error("errorCode must be a lowercase content-free code");
  }
  return transaction(async (client) => {
    await authorizeTranscriptBackfillAlgorithmTwo(client);
    const updated = await client.query(
      `UPDATE transcript_turn_backfill_progress SET
         status = 'retryable_failure',
         lease_token = NULL,
         lease_expires_at = NULL,
         last_error_code = $7,
         updated_at = now()
       WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4
         AND lease_token = $5 AND lease_epoch = $6
       RETURNING source_session_id`,
      [
        input.orgId, input.environment, input.sourceSessionId, input.projectionVersion,
        input.leaseToken, input.leaseEpoch, input.errorCode
      ]
    );
    if (updated.rowCount !== 1) return false;
    await client.query(
      `UPDATE transcript_turn_coverage SET readiness = 'retryable_failure', updated_at = now()
        WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND projection_version = $4`,
      [input.orgId, input.environment, input.sourceSessionId, input.projectionVersion]
    );
    return true;
  });
}

async function authorizeTranscriptBackfillAlgorithmTwo(client: PoolClient): Promise<void> {
  await client.query("SELECT set_config('puffle.transcript_backfill_algorithm', '2', true)");
}

async function currentChatContainsSource(
  client: PoolClient,
  input: { readonly orgId: string; readonly environment: string; readonly chatSessionId: string; readonly sourceSessionId: string }
): Promise<boolean> {
  const row = (await client.query<{ prior_session_ids: unknown }>(
    `SELECT prior_session_ids FROM console_chats
      WHERE org_id = $1 AND environment = $2 AND session_id = $3
      FOR SHARE`,
    [input.orgId, input.environment, input.chatSessionId]
  )).rows[0];
  return row !== undefined && (input.sourceSessionId === input.chatSessionId
    || (Array.isArray(row.prior_session_ids) && row.prior_session_ids.includes(input.sourceSessionId)));
}

async function projectionRevoked(
  client: PoolClient,
  orgId: string,
  environment: string,
  sourceSessionIds: readonly string[]
): Promise<boolean> {
  const row = (await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM transcript_turn_projection_revocations
        WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])
     ) AS exists`,
    [orgId, environment, sourceSessionIds]
  )).rows[0];
  return row?.exists === true;
}

function backfillProgress(row: StoredBackfillProgressRow): TranscriptTurnBackfillProgress {
  return {
    orgId: row.org_id,
    environment: row.environment,
    chatSessionId: row.chat_session_id,
    sourceSessionId: row.source_session_id,
    projectionVersion: row.projection_version,
    capturedTailIndex: Number(row.captured_tail_index),
    nextEventIndex: Number(row.next_event_index),
    recoveryGeneration: Number(row.recovery_generation),
    recoveryAlgorithm: row.recovery_algorithm,
    publicationCursor: Number(row.publication_cursor),
    reducerState: row.reducer_state,
    readiness: row.status,
    lastTerminalEndIndex: numberOrNull(row.last_terminal_end_index),
    lastTerminalSequence: numberOrNull(row.last_terminal_sequence),
    lastTerminalTurnId: row.last_terminal_turn_id,
    terminalTurnCount: Number(row.terminal_turn_count),
    payloadBytes: Number(row.payload_bytes),
    leaseToken: row.lease_token,
    leaseEpoch: Number(row.lease_epoch),
    leaseExpiresAt: row.lease_expires_at,
    lastErrorCode: row.last_error_code,
    updatedAt: row.updated_at
  };
}

/** Called inside the chat deletion transaction after DELETE RETURNING. */
export async function revokeTranscriptProjectionSessions(
  client: PoolClient,
  input: {
    readonly orgId: string;
    readonly environment: string;
    readonly sourceSessionIds: readonly string[];
    /** The deleted chat's log key, resolved before its console_chats row was deleted. */
    readonly chatKey?: string;
  }
): Promise<void> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  if (input.chatKey !== undefined) {
    await deleteChatLog(client, { orgId: input.orgId, environment: input.environment, chatKey: input.chatKey });
  }
  const sourceSessionIds = [...new Set(input.sourceSessionIds.filter((id) => id.length > 0))].sort();
  if (sourceSessionIds.length === 0) return;
  await lockProjectionSessions(client, input.orgId, input.environment, sourceSessionIds);
  await client.query(
    `INSERT INTO transcript_turn_projection_revocations (org_id, environment, source_session_id)
     SELECT $1, $2, unnest($3::text[])
     ON CONFLICT (org_id, environment, source_session_id) DO UPDATE SET revoked_at = now()`,
    [input.orgId, input.environment, sourceSessionIds]
  );
  await client.query(
    `DELETE FROM transcript_turn_coverage
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])`,
    [input.orgId, input.environment, sourceSessionIds]
  );
  // Another chat's log can hold copies of these turns: an automation lineage
  // keeps an earlier chat's session, and that chat's first open copied them.
  await client.query(
    `DELETE FROM chat_log_entries
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])`,
    [input.orgId, input.environment, sourceSessionIds]
  );
  await client.query(
    `DELETE FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])`,
    [input.orgId, input.environment, sourceSessionIds]
  );
  await client.query(
    `DELETE FROM transcript_turn_backfill_staging
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])`,
    [input.orgId, input.environment, sourceSessionIds]
  );
  await client.query(
    `DELETE FROM transcript_turn_backfill_progress
      WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])`,
    [input.orgId, input.environment, sourceSessionIds]
  );
}

function numberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

export interface ChatCopyTurn {
  readonly state: TerminalTurnState;
  readonly terminalAt: Date | null;
  readonly payload: TerminalTurnPayload;
}

/**
 * Files a copy of another chat's saved turns as a new chat, with no live
 * session behind it. The turns are written under `sourceSessionId`, the copy's
 * only prior session, so the chat reads as one whose session already ended and
 * the next message continues it in a fresh session with this history as
 * context. Both ids must be new and already owned by the caller.
 */
export async function importChatCopy(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly principalId: string;
  readonly title: string | null;
  readonly preview: string | null;
  readonly turns: readonly ChatCopyTurn[];
}): Promise<void> {
  requireText("orgId", input.orgId);
  requireText("environment", input.environment);
  requireText("chatSessionId", input.chatSessionId);
  requireText("sourceSessionId", input.sourceSessionId);
  requireText("principalId", input.principalId);
  if (input.chatSessionId === input.sourceSessionId) throw new Error("a chat copy needs its own source session");
  // Every copied turn is an ordinary turn of the copy's one prior session, so
  // its sequences run 0..n-1 with no synthesized replies left out of the count.
  const prepared = input.turns.map((turn) => {
    const { agentReply: _agentReply, ...payload } = turn.payload;
    return { ...turn, prepared: preparePayload(payload) };
  });
  await transaction(async (client) => {
    await lockProjectionSessions(client, input.orgId, input.environment, [input.chatSessionId, input.sourceSessionId]);
    const inserted = await client.query(
      `INSERT INTO console_chats
         (org_id, session_id, title, preview, environment, principal_id, origin_channel,
          transcript_projection_version, run_status, run_sequence, prior_session_ids,
          prior_session_run_sequences, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'web', $7, 'done', -1, $8::jsonb, $9::jsonb, now(), now())
       ON CONFLICT (org_id, session_id) DO NOTHING
       RETURNING session_id`,
      [input.orgId, input.chatSessionId, input.title, input.preview, input.environment, input.principalId,
       TERMINAL_TURN_PROJECTION_VERSION, JSON.stringify([input.sourceSessionId]), JSON.stringify([prepared.length - 1])]
    );
    if (inserted.rowCount !== 1) throw new Error("chat copy already exists");
    const turnIds: string[] = [];
    for (const [sequence, turn] of prepared.entries()) {
      const turnId = `copy-${sequence}`;
      turnIds.push(turnId);
      await client.query(
        `INSERT INTO transcript_terminal_turns
           (org_id, environment, source_session_id, turn_id, projection_version,
            turn_sequence, terminal_state, terminal_at, source_start_index, source_end_index,
            payload, payload_hash, payload_bytes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9::jsonb, $10, $11)`,
        [input.orgId, input.environment, input.sourceSessionId, turnId, TERMINAL_TURN_PROJECTION_VERSION,
         sequence, turn.state, turn.terminalAt?.toISOString() ?? null,
         turn.prepared.text, turn.prepared.hash, turn.prepared.bytes]
      );
    }
    await appendStoredTurnsToChatLog(client, {
      orgId: input.orgId,
      environment: input.environment,
      chatSessionId: input.chatSessionId,
      sourceSessionId: input.sourceSessionId,
      turnIds
    });
  });
}
