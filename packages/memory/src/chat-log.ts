import type { PoolClient, QueryResultRow } from "pg";
import { query, transaction } from "./db";
import {
  prepareTerminalTurnPayload,
  TERMINAL_TURN_PAYLOAD_SCHEMA,
  TERMINAL_TURN_PROJECTION_VERSION,
  type TerminalTurnPayload,
  type TerminalTurnState
} from "./transcript-turns";

// One ordered log per chat. Every writer of transcript_terminal_turns appends
// here in its own transaction, and a chat's older stored turns are copied in
// once on its first log read. A disagreement between writers becomes a newer
// version of the entry with a new change number, never an error.

/** "ending" is a later ending of a turn that already ended, appended beside it. */
export type ChatLogEntryKind = "turn" | "agent_reply" | "mention_request" | "ending";
export type ChatLogAppendOutcome = "inserted" | "updated" | "duplicate" | "stale" | "missing";

export interface ChatLogScope {
  readonly orgId: string;
  readonly environment: string;
  readonly chatKey: string;
}

interface ChatLogReadScope extends ChatLogScope {
  readonly includeProgress?: boolean;
}

export interface ChatLogAppend {
  readonly entryKey: string;
  readonly kind: ChatLogEntryKind;
  readonly sourceSessionId: string | null;
  readonly sourceTurnId: string | null;
  readonly turnSequence: number | null;
  readonly terminalState: TerminalTurnState | null;
  readonly terminalAt: Date | null;
  readonly payload: TerminalTurnPayload;
  /** Computed with the transcript payload hash when omitted. */
  readonly payloadHash?: string;
  readonly payloadBytes?: number;
  /** Only used for a new entry. An existing entry keeps its position. */
  readonly sortAt?: Date;
  /**
   * For unfinished turn progress: the saved revision the writer built on. A
   * newer saved revision answers `stale` and writes nothing. This reuses the
   * read every append already makes, so it costs no extra query.
   */
  readonly expectedProgressRevision?: number;
  /** With `expectedProgressRevision`: answer `missing` instead of creating the entry. */
  readonly requireStoredProgress?: boolean;
}

export interface ChatLogSkeletonEntry {
  readonly entryKey: string;
  readonly kind: ChatLogEntryKind;
  readonly sourceSessionId: string | null;
  readonly sourceTurnId: string | null;
  readonly turnSequence: number | null;
  readonly state: TerminalTurnState | null;
  readonly terminalAt: Date | null;
  readonly sortAt: Date;
  readonly changeSeq: number;
  readonly payloadBytes: number;
}

export interface ChatLogEntry extends ChatLogSkeletonEntry {
  readonly payload: TerminalTurnPayload;
}

interface StoredEntryRow extends QueryResultRow {
  entry_key: string;
  kind: ChatLogEntryKind;
  source_session_id: string | null;
  source_turn_id: string | null;
  turn_sequence: string | null;
  terminal_state: TerminalTurnState | null;
  terminal_at: Date | null;
  sort_at: Date;
  change_seq: string;
  payload_bytes: string;
  payload?: TerminalTurnPayload;
}

const MAX_ENTRY_READ_KEYS = 200;
const ENTRY_KEY_MAX_LENGTH = 512;

/** SQL for a console_chats row's log identity. A null chat_key reads as the oldest lineage session. */
export const CHAT_KEY_SQL = "COALESCE(chat_key, prior_session_ids->>0, session_id)";

export function chatLogEntryKey(sourceSessionId: string, turnId: string): string {
  return `${sourceSessionId}/${turnId}`;
}

/** Synthesized rows carry agentReply; the artifact says which side of the exchange it is. */
export function chatLogEntryKind(payload: TerminalTurnPayload): ChatLogEntryKind {
  if (payload.agentReply !== true) return "turn";
  const kinds = new Set(payload.artifacts.map((artifact) => artifact.kind));
  if (kinds.has("assistant-message")) return "agent_reply";
  if (kinds.has("user-message")) return "mention_request";
  return "turn";
}

/** The earliest valid artifact time, else the terminal time, else now. */
export function chatLogSortAt(payload: TerminalTurnPayload, terminalAt: Date | null): Date {
  let earliest: number | null = null;
  for (const artifact of payload.artifacts) {
    for (const value of [artifact.at, artifact.startedAt]) {
      if (typeof value !== "string") continue;
      const time = Date.parse(value);
      if (Number.isFinite(time) && (earliest === null || time < earliest)) earliest = time;
    }
  }
  if (earliest !== null) return new Date(earliest);
  if (terminalAt !== null && Number.isFinite(terminalAt.valueOf())) return terminalAt;
  return new Date();
}

/**
 * Finds the chat that owns a session, as its current or a retired session,
 * and pins its key on the row so later lineage rewrites cannot change it.
 * The row stays locked until the caller's transaction ends, so a rollover
 * that merges and deletes this log waits for the caller's append, and a
 * caller that waited on a rollover reads the surviving key. The lock is the
 * one the caller's own later row update takes, so callers wait in line here
 * instead of each holding a shared lock that blocks the other's update.
 */
export async function resolveChatKey(
  client: PoolClient,
  input: { readonly orgId: string; readonly environment: string; readonly sessionId: string }
): Promise<string | null> {
  const select = (where: string) => client.query<{ session_id: string; chat_key: string | null; resolved: string }>(
    `SELECT session_id, chat_key, ${CHAT_KEY_SQL} AS resolved
       FROM console_chats
      WHERE org_id = $1 AND environment = $2 AND ${where}
      ORDER BY updated_at DESC, session_id
      LIMIT 1
      FOR NO KEY UPDATE`,
    [input.orgId, input.environment, input.sessionId]
  );
  // The exact row first: a session id is the primary key of its own chat, and
  // a retired id can also appear in another chat's lineage.
  let row = (await select("session_id = $3")).rows[0];
  row ??= (await select("prior_session_ids ? $3")).rows[0];
  if (row === undefined) return null;
  if (row.chat_key === null) {
    await client.query(
      `UPDATE console_chats SET chat_key = $4
        WHERE org_id = $1 AND environment = $2 AND session_id = $3 AND chat_key IS NULL`,
      [input.orgId, input.environment, row.session_id, row.resolved]
    );
  }
  return row.resolved;
}

/** A turn's ending that lost to an earlier one: what happened, and when. */
export interface ChatLogLateEnding {
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly turnSequence: number | null;
  readonly state: TerminalTurnState;
  readonly at: Date | null;
  readonly terminal?: Record<string, unknown>;
}

export function chatLogEndingKey(sourceSessionId: string, turnId: string, state: TerminalTurnState, at: Date): string {
  return `${chatLogEntryKey(sourceSessionId, turnId)}/ending/${state}/${at.toISOString()}`;
}

/**
 * Appends later endings of turns that already ended. Each is its own entry
 * placed at the time it happened, so the turn's own entry is never rewritten.
 * Only failures are kept: a stop that lands after a turn finished is routine.
 * An ending with no time has no place in the log and is dropped. Replaying the
 * same ending is a duplicate.
 */
export async function appendChatLogLateEndings(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly endings: readonly ChatLogLateEnding[];
}): Promise<void> {
  const endings = input.endings.filter((ending): ending is ChatLogLateEnding & { readonly at: Date } =>
    ending.state === "failed" && ending.at !== null && Number.isFinite(ending.at.valueOf()));
  if (endings.length === 0) return;
  await transaction(async (client) => {
    const chatKey = await resolveChatKey(client, {
      orgId: input.orgId, environment: input.environment, sessionId: input.chatSessionId
    });
    if (chatKey === null) return;
    await appendChatLogEntries(client, { orgId: input.orgId, environment: input.environment, chatKey },
      endings.map((ending) => ({
        entryKey: chatLogEndingKey(ending.sourceSessionId, ending.turnId, ending.state, ending.at),
        kind: "ending" as const,
        sourceSessionId: ending.sourceSessionId,
        sourceTurnId: ending.turnId,
        turnSequence: ending.turnSequence,
        terminalState: ending.state,
        terminalAt: ending.at,
        sortAt: ending.at,
        payload: {
          schema: TERMINAL_TURN_PAYLOAD_SCHEMA,
          artifacts: ending.terminal === undefined ? [] : [ending.terminal]
        }
      })));
  });
}

async function lockChatLog(client: PoolClient, scope: ChatLogScope): Promise<{ headSeq: number; backfilledAt: Date | null }> {
  await client.query(
    `INSERT INTO chat_logs (org_id, environment, chat_key) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, environment, chat_key) DO NOTHING`,
    [scope.orgId, scope.environment, scope.chatKey]
  );
  const row = (await client.query<{ head_seq: string; backfilled_at: Date | null }>(
    `SELECT head_seq, backfilled_at FROM chat_logs
      WHERE org_id = $1 AND environment = $2 AND chat_key = $3
      FOR UPDATE`,
    [scope.orgId, scope.environment, scope.chatKey]
  )).rows[0]!;
  return { headSeq: Number(row.head_seq), backfilledAt: row.backfilled_at };
}

export async function appendChatLogEntry(
  client: PoolClient,
  input: ChatLogScope & ChatLogAppend
): Promise<ChatLogAppendOutcome> {
  const { orgId, environment, chatKey, ...entry } = input;
  return (await appendChatLogEntries(client, { orgId, environment, chatKey }, [entry]))[0]!;
}

/**
 * Appends a batch under one lock of the chat's log row. The same key with the
 * same payload and state is a no-op; anything else takes the next change
 * number. A key repeated within the batch keeps its last version.
 */
export async function appendChatLogEntries(
  client: PoolClient,
  scope: ChatLogScope,
  entries: readonly ChatLogAppend[]
): Promise<ChatLogAppendOutcome[]> {
  if (entries.length === 0) return [];
  const last = new Map<string, number>();
  entries.forEach((entry, index) => last.set(entry.entryKey, index));
  const unique = [...last.values()].sort((a, b) => a - b).map((index) => {
    const entry = entries[index]!;
    if (entry.payloadHash !== undefined && entry.payloadBytes !== undefined) {
      return { ...entry, payloadHash: entry.payloadHash, payloadBytes: entry.payloadBytes };
    }
    const prepared = prepareTerminalTurnPayload(entry.payload);
    return { ...entry, payloadHash: prepared.hash, payloadBytes: prepared.bytes };
  });

  let { headSeq } = await lockChatLog(client, scope);
  const existing = new Map((await client.query<{ entry_key: string; payload_hash: string; terminal_state: string | null; progress_revision: number | null }>(
    `SELECT entry_key, payload_hash, terminal_state, (payload->>'progressRevision')::integer AS progress_revision FROM chat_log_entries
      WHERE org_id = $1 AND environment = $2 AND chat_key = $3 AND entry_key = ANY($4::text[])`,
    [scope.orgId, scope.environment, scope.chatKey, unique.map((entry) => entry.entryKey)]
  )).rows.map((row) => [row.entry_key, row]));

  const outcomes = new Map<string, ChatLogAppendOutcome>();
  const inserts: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  for (const entry of unique) {
    const stored = existing.get(entry.entryKey);
    if (entry.kind === "turn" && entry.terminalState === null && entry.expectedProgressRevision !== undefined) {
      if (stored === undefined && entry.requireStoredProgress === true) {
        outcomes.set(entry.entryKey, "missing");
        continue;
      }
      if (stored !== undefined && stored.terminal_state === null
        && (stored.progress_revision ?? 0) > entry.expectedProgressRevision) {
        outcomes.set(entry.entryKey, "stale");
        continue;
      }
    }
    // Progress may arrive late after a final write or from an older replay.
    // Neither may erase a newer prefix or reopen a turn that already ended.
    if (stored !== undefined && entry.kind === "turn" && entry.terminalState === null
      && (stored.terminal_state !== null
        || (stored.progress_revision ?? 0) >= (entry.payload.progressRevision ?? 0))) {
      outcomes.set(entry.entryKey, "duplicate");
      continue;
    }
    if (stored !== undefined && stored.payload_hash === entry.payloadHash
      && stored.terminal_state === entry.terminalState) {
      outcomes.set(entry.entryKey, "duplicate");
      continue;
    }
    headSeq += 1;
    const row = {
      entryKey: entry.entryKey,
      kind: entry.kind,
      sourceSessionId: entry.sourceSessionId,
      sourceTurnId: entry.sourceTurnId,
      turnSequence: entry.turnSequence,
      terminalState: entry.terminalState,
      terminalAt: entry.terminalAt?.toISOString() ?? null,
      sortAt: (entry.sortAt ?? chatLogSortAt(entry.payload, entry.terminalAt)).toISOString(),
      changeSeq: headSeq,
      payload: entry.payload,
      payloadHash: entry.payloadHash,
      payloadBytes: entry.payloadBytes
    };
    (stored === undefined ? inserts : updates).push(row);
    outcomes.set(entry.entryKey, stored === undefined ? "inserted" : "updated");
  }
  const recordset = `jsonb_to_recordset($4::jsonb) AS entry(
       "entryKey" text, kind text, "sourceSessionId" text, "sourceTurnId" text, "turnSequence" bigint,
       "terminalState" text, "terminalAt" timestamptz, "sortAt" timestamptz, "changeSeq" bigint,
       payload jsonb, "payloadHash" text, "payloadBytes" bigint)`;
  const scopeValues = [scope.orgId, scope.environment, scope.chatKey];
  if (inserts.length > 0) {
    await client.query(
      `INSERT INTO chat_log_entries
         (org_id, environment, chat_key, entry_key, kind, source_session_id, source_turn_id, turn_sequence,
          terminal_state, terminal_at, sort_at, change_seq, payload, payload_hash, payload_bytes)
       SELECT $1, $2, $3, "entryKey", kind, "sourceSessionId", "sourceTurnId", "turnSequence",
              "terminalState", "terminalAt", "sortAt", "changeSeq", payload, "payloadHash", "payloadBytes"
         FROM ${recordset}`,
      [...scopeValues, JSON.stringify(inserts)]
    );
  }
  if (updates.length > 0) {
    await client.query(
      `UPDATE chat_log_entries AS stored SET
         kind = entry.kind, turn_sequence = entry."turnSequence", terminal_state = entry."terminalState",
         terminal_at = entry."terminalAt", change_seq = entry."changeSeq", payload = entry.payload,
         payload_hash = entry."payloadHash", payload_bytes = entry."payloadBytes", updated_at = now()
         FROM ${recordset}
        WHERE stored.org_id = $1 AND stored.environment = $2 AND stored.chat_key = $3
          AND stored.entry_key = entry."entryKey"`,
      [...scopeValues, JSON.stringify(updates)]
    );
  }
  if (inserts.length > 0 || updates.length > 0) {
    await client.query(
      `UPDATE chat_logs SET head_seq = $4, updated_at = now()
        WHERE org_id = $1 AND environment = $2 AND chat_key = $3`,
      [...scopeValues, headSeq]
    );
  }
  return entries.map((entry) => outcomes.get(entry.entryKey)!);
}

interface StoredTurnRow extends QueryResultRow {
  source_session_id: string;
  turn_id: string;
  turn_sequence: string;
  terminal_state: TerminalTurnState;
  terminal_at: Date | null;
  payload: TerminalTurnPayload;
  payload_hash: string;
  payload_bytes: string;
}

function storedTurnAppend(row: StoredTurnRow): ChatLogAppend {
  return {
    entryKey: chatLogEntryKey(row.source_session_id, row.turn_id),
    kind: chatLogEntryKind(row.payload),
    sourceSessionId: row.source_session_id,
    sourceTurnId: row.turn_id,
    turnSequence: Number(row.turn_sequence),
    terminalState: row.terminal_state,
    terminalAt: row.terminal_at,
    payload: row.payload,
    payloadHash: row.payload_hash,
    payloadBytes: Number(row.payload_bytes)
  };
}

/**
 * Copies stored transcript rows into the log of the chat that owns
 * `chatSessionId`, exactly as they now stand. Called by every transcript
 * writer after its own write, in the same transaction.
 */
export async function appendStoredTurnsToChatLog(
  client: PoolClient,
  input: {
    readonly orgId: string;
    readonly environment: string;
    readonly chatSessionId: string;
    readonly sourceSessionId: string;
    readonly turnIds: readonly string[];
  }
): Promise<void> {
  if (input.turnIds.length === 0) return;
  const chatKey = await resolveChatKey(client, {
    orgId: input.orgId, environment: input.environment, sessionId: input.chatSessionId
  });
  if (chatKey === null) return;
  const rows = (await client.query<StoredTurnRow>(
    `SELECT source_session_id, turn_id, turn_sequence, terminal_state, terminal_at,
            payload, payload_hash, payload_bytes
       FROM transcript_terminal_turns
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3
        AND projection_version = $4 AND turn_id = ANY($5::text[])
      ORDER BY turn_sequence, turn_id`,
    [input.orgId, input.environment, input.sourceSessionId, TERMINAL_TURN_PROJECTION_VERSION, [...input.turnIds]]
  )).rows;
  if (rows.length === 0) return;
  // Automation lineage repair can give another chat this session's history,
  // and that chat's log copied it once. Its next read copies the session
  // again, so a reply repaired here reaches it too; unchanged entries dedupe.
  const others = (await client.query<{ chat_key: string }>(
    `SELECT DISTINCT ${CHAT_KEY_SQL} AS chat_key FROM console_chats
      WHERE org_id = $1 AND environment = $2 AND (session_id = $3 OR prior_session_ids ? $3)`,
    [input.orgId, input.environment, input.sourceSessionId]
  )).rows.map((row) => row.chat_key).filter((key) => key !== chatKey);
  if (others.length > 0) {
    // Every log this write touches is locked in one order, so two writes
    // whose chats copied each other's sessions wait in line, not deadlock.
    await client.query(
      `INSERT INTO chat_logs (org_id, environment, chat_key) VALUES ($1, $2, $3)
       ON CONFLICT (org_id, environment, chat_key) DO NOTHING`,
      [input.orgId, input.environment, chatKey]
    );
    await client.query(
      `SELECT chat_key FROM chat_logs
        WHERE org_id = $1 AND environment = $2 AND chat_key = ANY($3::text[])
        ORDER BY chat_key FOR UPDATE`,
      [input.orgId, input.environment, [chatKey, ...others]]
    );
  }
  await appendChatLogEntries(client, { orgId: input.orgId, environment: input.environment, chatKey },
    rows.map(storedTurnAppend));
  if (others.length > 0) {
    await client.query(
      `UPDATE chat_logs SET backfilled_at = NULL, updated_at = now()
        WHERE org_id = $1 AND environment = $2 AND chat_key = ANY($3::text[]) AND backfilled_at IS NOT NULL`,
      [input.orgId, input.environment, others]
    );
  }
}

/**
 * Copies a chat's stored terminal turns into its log once. Entries already
 * appended by dual writes dedupe by key and hash. Later endings live only in
 * logs, so the ones another chat's log holds for this lineage come along.
 */
export async function ensureChatLogBackfilled(
  client: PoolClient,
  input: ChatLogScope & { readonly sourceSessionIds: readonly string[] }
): Promise<boolean> {
  const scope = { orgId: input.orgId, environment: input.environment, chatKey: input.chatKey };
  const { backfilledAt } = await lockChatLog(client, scope);
  if (backfilledAt !== null) return false;
  const lineage = [...new Set(input.sourceSessionIds)];
  if (lineage.length > 0) {
    const rows = (await client.query<StoredTurnRow>(
      `SELECT source_session_id, turn_id, turn_sequence, terminal_state, terminal_at,
              payload, payload_hash, payload_bytes
         FROM transcript_terminal_turns
        WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])
          AND projection_version = $4
        ORDER BY array_position($3::text[], source_session_id), turn_sequence, turn_id`,
      [input.orgId, input.environment, lineage, TERMINAL_TURN_PROJECTION_VERSION]
    )).rows;
    await appendChatLogEntries(client, scope, rows.map(storedTurnAppend));
    const endings = (await client.query<StoredEntryRow & { payload: TerminalTurnPayload; payload_hash: string }>(
      `SELECT DISTINCT ON (entry_key) ${COPY_COLUMNS}
         FROM chat_log_entries
        WHERE org_id = $1 AND environment = $2 AND chat_key <> $3 AND kind = 'ending'
          AND source_session_id = ANY($4::text[])
        ORDER BY entry_key, change_seq DESC`,
      [input.orgId, input.environment, input.chatKey, lineage]
    )).rows;
    await appendChatLogEntries(client, scope, endings.map(copiedEntryAppend));
  }
  await client.query(
    `UPDATE chat_logs SET backfilled_at = now(), updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND chat_key = $3`,
    [input.orgId, input.environment, input.chatKey]
  );
  return true;
}

/**
 * Resolves the chat's key and backfills its log in one transaction. The
 * caller must already have authorized the chat; the key comes only from its
 * console_chats row. Null means the chat no longer exists.
 */
export async function openChatLog(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sessionId: string;
  readonly sourceSessionIds: readonly string[];
}): Promise<string | null> {
  // Most opens find a pinned key and a backfilled log, and need no lock.
  const ready = await query<{ chat_key: string }>(
    `SELECT chat.chat_key FROM console_chats chat
       JOIN chat_logs log ON log.org_id = chat.org_id AND log.environment = chat.environment
        AND log.chat_key = chat.chat_key AND log.backfilled_at IS NOT NULL
      WHERE chat.org_id = $1 AND chat.environment = $2 AND chat.session_id = $3`,
    [input.orgId, input.environment, input.sessionId]
  );
  if (ready[0] !== undefined) return ready[0].chat_key;
  return transaction(async (client) => {
    const chatKey = await resolveChatKey(client, input);
    if (chatKey === null) return null;
    await ensureChatLogBackfilled(client, {
      orgId: input.orgId, environment: input.environment, chatKey, sourceSessionIds: input.sourceSessionIds
    });
    return chatKey;
  });
}

/**
 * True when any session in the chat's lineage was revoked by a chat delete.
 * The log routes answer such a chat as missing, like the messages route.
 */
export async function chatLogLineageRevoked(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
}): Promise<boolean> {
  if (input.sourceSessionIds.length === 0) return false;
  const rows = await query<{ revoked: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM transcript_turn_projection_revocations
        WHERE org_id = $1 AND environment = $2 AND source_session_id = ANY($3::text[])
     ) AS revoked`,
    [input.orgId, input.environment, [...input.sourceSessionIds]]
  );
  return rows[0]?.revoked === true;
}

const COPY_COLUMNS = `entry_key, kind, source_session_id, source_turn_id, turn_sequence, terminal_state, terminal_at,
  sort_at, change_seq, payload, payload_hash, payload_bytes`;

/** An entry of one log, appended to another at the same place. */
function copiedEntryAppend(row: StoredEntryRow & { payload: TerminalTurnPayload; payload_hash: string }): ChatLogAppend {
  return {
    entryKey: row.entry_key,
    kind: row.kind,
    sourceSessionId: row.source_session_id,
    sourceTurnId: row.source_turn_id,
    turnSequence: numberOrNull(row.turn_sequence),
    terminalState: row.terminal_state,
    terminalAt: row.terminal_at,
    sortAt: row.sort_at,
    payload: row.payload,
    payloadHash: row.payload_hash,
    payloadBytes: Number(row.payload_bytes)
  };
}

/** Moves every entry of one log into another with new change numbers. */
export async function mergeChatLogs(
  client: PoolClient,
  input: { readonly orgId: string; readonly environment: string; readonly fromKey: string; readonly toKey: string }
): Promise<void> {
  if (input.fromKey === input.toKey) return;
  const from = (await client.query<{ backfilled_at: Date | null }>(
    `SELECT backfilled_at FROM chat_logs
      WHERE org_id = $1 AND environment = $2 AND chat_key = $3 FOR UPDATE`,
    [input.orgId, input.environment, input.fromKey]
  )).rows[0];
  if (from === undefined) return;
  const rows = (await client.query<StoredEntryRow & { payload: TerminalTurnPayload; payload_hash: string }>(
    `SELECT ${COPY_COLUMNS}
       FROM chat_log_entries
      WHERE org_id = $1 AND environment = $2 AND chat_key = $3
      ORDER BY sort_at, entry_key`,
    [input.orgId, input.environment, input.fromKey]
  )).rows;
  await appendChatLogEntries(client, { orgId: input.orgId, environment: input.environment, chatKey: input.toKey },
    rows.map(copiedEntryAppend));
  await deleteChatLog(client, { orgId: input.orgId, environment: input.environment, chatKey: input.fromKey });
}

export async function deleteChatLog(client: PoolClient, scope: ChatLogScope): Promise<void> {
  await client.query(
    "DELETE FROM chat_log_entries WHERE org_id = $1 AND environment = $2 AND chat_key = $3",
    [scope.orgId, scope.environment, scope.chatKey]
  );
  await client.query(
    "DELETE FROM chat_logs WHERE org_id = $1 AND environment = $2 AND chat_key = $3",
    [scope.orgId, scope.environment, scope.chatKey]
  );
}

const ENTRY_COLUMNS = `e.entry_key, e.kind, e.source_session_id, e.source_turn_id, e.turn_sequence,
  e.terminal_state, e.terminal_at, e.sort_at, e.change_seq, e.payload_bytes`;

function skeletonEntry(row: StoredEntryRow): ChatLogSkeletonEntry {
  return {
    entryKey: row.entry_key,
    kind: row.kind,
    sourceSessionId: row.source_session_id,
    sourceTurnId: row.source_turn_id,
    turnSequence: numberOrNull(row.turn_sequence),
    state: row.terminal_state,
    terminalAt: row.terminal_at,
    sortAt: row.sort_at,
    changeSeq: Number(row.change_seq),
    payloadBytes: Number(row.payload_bytes)
  };
}

function fullEntry(row: StoredEntryRow): ChatLogEntry {
  return { ...skeletonEntry(row), payload: row.payload! };
}

/** Every entry in display order without payloads, read in one snapshot with the head. */
export async function readChatLogSkeleton(scope: ChatLogReadScope): Promise<{
  readonly headSeq: number;
  readonly entries: ChatLogSkeletonEntry[];
}> {
  const rows = await query<StoredEntryRow & { head_seq: string }>(
    `SELECT log.head_seq, ${ENTRY_COLUMNS}
       FROM chat_logs log
       LEFT JOIN chat_log_entries e
         ON e.org_id = log.org_id AND e.environment = log.environment AND e.chat_key = log.chat_key
         AND ($4 OR e.kind <> 'turn' OR e.terminal_state IS NOT NULL)
      WHERE log.org_id = $1 AND log.environment = $2 AND log.chat_key = $3
      ORDER BY e.sort_at, e.entry_key`,
    [scope.orgId, scope.environment, scope.chatKey, scope.includeProgress !== false]
  );
  return {
    headSeq: rows.length === 0 ? 0 : Number(rows[0]!.head_seq),
    entries: rows.filter((row) => row.entry_key !== null).map(skeletonEntry)
  };
}

/** Full entries for named keys of this chat. Keys from another chat are simply absent. */
export async function readChatLogEntries(scope: ChatLogReadScope & { readonly entryKeys: readonly string[] }): Promise<ChatLogEntry[]> {
  const keys = [...new Set(scope.entryKeys)]
    .filter((key) => typeof key === "string" && key.length > 0 && key.length <= ENTRY_KEY_MAX_LENGTH);
  if (keys.length === 0) return [];
  if (keys.length > MAX_ENTRY_READ_KEYS) throw new Error(`at most ${MAX_ENTRY_READ_KEYS} entry keys may be read at once`);
  const rows = await query<StoredEntryRow>(
    `SELECT ${ENTRY_COLUMNS}, e.payload
       FROM chat_log_entries e
      WHERE e.org_id = $1 AND e.environment = $2 AND e.chat_key = $3 AND e.entry_key = ANY($4::text[])
        AND ($5 OR e.kind <> 'turn' OR e.terminal_state IS NOT NULL)
      ORDER BY e.sort_at, e.entry_key`,
    [scope.orgId, scope.environment, scope.chatKey, keys, scope.includeProgress !== false]
  );
  return rows.map(fullEntry);
}

/**
 * Entries changed after `since`, oldest change first, read in one snapshot
 * with the head. The first entry is always returned; later ones stop at the
 * row limit or the byte budget.
 */
export async function readChatLogChanges(scope: ChatLogReadScope & {
  readonly since: number;
  readonly limit: number;
  readonly byteBudget?: number;
}): Promise<{ readonly headSeq: number; readonly entries: ChatLogEntry[]; readonly hasMore: boolean }> {
  if (!Number.isSafeInteger(scope.since) || scope.since < 0) throw new Error("since must be a nonnegative safe integer");
  if (!Number.isSafeInteger(scope.limit) || scope.limit < 1) throw new Error("limit must be a positive safe integer");
  const rows = await query<StoredEntryRow & { head_seq: string; total: string | null }>(
    `WITH changed AS (
       SELECT entry_key, row_number() OVER w AS n, sum(payload_bytes) OVER w AS running, count(*) OVER () AS total
         FROM chat_log_entries
        WHERE org_id = $1 AND environment = $2 AND chat_key = $3 AND change_seq > $4
          AND ($7 OR kind <> 'turn' OR terminal_state IS NOT NULL)
       WINDOW w AS (ORDER BY change_seq)
     ), picked AS (
       SELECT entry_key FROM changed WHERE n <= $5 AND (n = 1 OR running <= $6)
     )
     SELECT log.head_seq, (SELECT max(total) FROM changed) AS total, ${ENTRY_COLUMNS}, e.payload
       FROM chat_logs log
       LEFT JOIN (picked JOIN chat_log_entries e
         ON e.org_id = $1 AND e.environment = $2 AND e.chat_key = $3 AND e.entry_key = picked.entry_key) ON true
      WHERE log.org_id = $1 AND log.environment = $2 AND log.chat_key = $3
      ORDER BY e.change_seq`,
    [scope.orgId, scope.environment, scope.chatKey, scope.since, scope.limit, scope.byteBudget ?? Number.MAX_SAFE_INTEGER,
      scope.includeProgress !== false]
  );
  const entries = rows.filter((row) => row.entry_key !== null).map(fullEntry);
  const total = rows.length === 0 ? 0 : Number(rows[0]!.total ?? 0);
  return {
    headSeq: rows.length === 0 ? 0 : Number(rows[0]!.head_seq),
    entries,
    hasMore: total > entries.length
  };
}

function numberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}
