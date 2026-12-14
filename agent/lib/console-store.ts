import {
  CHAT_KEY_SQL,
  clearReadScope,
  mergeChatLogs,
  query,
  moveChatImagesToSession,
  rebindConsoleChatGoalWithClient,
  revokeTranscriptProjectionSessions,
  scopedRead,
  sessionOwnerIdentities,
  sessionOwnerIdentity,
  TERMINAL_TURN_PROJECTION_VERSION,
  transaction,
  type TerminalTurnState
} from "@puffle/memory";
import { normalizeChatOrigin, normalizeSenders, type ChatOrigin, WEB_CHAT_ORIGIN } from "./chat-origin";

import { retireLoadedSkillBodies } from "./loaded-skill-budget.ts";
import { AUTOMATION_CHAT_HISTORY_GAP_SQL, restoreAutomationChatLineage } from "./automation-chat-lineage.ts";
import { slackEnvelopeSenders } from "./slack-envelope-senders.ts";

/**
 * A channel turn adds its speaker and mentions to the people already recorded,
 * keeping first-seen order and the same bound `normalizeChatOrigin` applies.
 * `incoming` is the SQL for the new JSON array.
 */
function mergedOriginParticipantsSql(incoming: string): string {
  return `(
  SELECT COALESCE(jsonb_agg(merged.value ORDER BY merged.first_seen), '[]'::jsonb)
    FROM (
      SELECT value, min(ord) AS first_seen
        FROM (
          SELECT value, ord FROM jsonb_array_elements(console_chats.origin_participants) WITH ORDINALITY AS prior(value, ord)
          UNION ALL
          SELECT value, ord + 1000 FROM jsonb_array_elements(${incoming}) WITH ORDINALITY AS turn(value, ord)
        ) AS everyone
       GROUP BY value
       ORDER BY first_seen
       LIMIT 8
    ) AS merged
)`;
}

/**
 * New senders join the ones already recorded. The newest name for an id wins,
 * and a new id is added only while the chat has room for it. `incoming` is the
 * SQL for the new JSON object.
 */
function mergedOriginSendersSql(incoming: string): string {
  return `CASE
  WHEN (SELECT count(*) FROM jsonb_object_keys(console_chats.origin_senders)) + (
      SELECT count(*) FROM jsonb_object_keys(${incoming}) AS sender(id)
       WHERE NOT console_chats.origin_senders ? sender.id
    ) <= 32
    THEN console_chats.origin_senders || ${incoming}
  ELSE console_chats.origin_senders END`;
}

const MERGED_ORIGIN_PARTICIPANTS_SQL = mergedOriginParticipantsSql("excluded.origin_participants");
const MERGED_ORIGIN_SENDERS_SQL = mergedOriginSendersSql("excluded.origin_senders");

/**
 * Chat index for the browser console, per org. eve owns the conversation
 * itself: one durable eve session per chat, with the transcript, turn status
 * and run history all replayed from that session's event stream. This store
 * only holds what a session stream cannot answer, which is "what chats exist
 * and what do they look like in the sidebar". The one exception to "one
 * session per chat" is a session whose run died: eve cannot continue it, so
 * the chat rolls onto a fresh session and the row remembers the retired ones.
 */

/**
 * What the runtime last said about a chat's turn, as the sidebar reads it.
 * `waiting` is a live turn parked on required human input (a question card,
 * an approval, an authorization), distinct from `running` so a chat that is
 * waiting on its reader does not present as one still working.
 */
export type ChatRunStatus = "running" | "waiting" | "done" | "failed";

export interface ChatTerminalEvent {
  readonly turnId: string;
  readonly state: TerminalTurnState;
}

export interface ConsoleChatSummary {
  id: string;
  conversationKey: string;
  title: string | null;
  status: ChatRunStatus;
  runSequence: number;
  stopRequested?: boolean;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  /** Retired sessions this chat outlived, oldest first, replayed before `id`. */
  priorSessionIds: string[];
  /** Verified Clerk member who started the chat, absent only on legacy rows. */
  ownerId: string | null;
  /** Channel and human-readable location where this conversation began. */
  origin: ChatOrigin;
  /** Browser draft that started this row, when the first request supplied one. */
  draftKey?: string;
  /** Set when a member archived the chat out of the sidebar's list. */
  archived?: boolean;
}

export interface ConsoleChatLineage {
  readonly sessionId: string;
  readonly environment: string | null;
  /** Retired source sessions, oldest first. */
  readonly priorSessionIds: readonly string[];
}

export type ConsoleChatDraftState = "pending" | "accepted" | "rejected" | "expired";

export interface ConsoleChatDraftResolution {
  readonly draftKey: string;
  readonly state: ConsoleChatDraftState;
  readonly sessionId?: string;
}

const STRICT_SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const STRICT_DRAFT_KEY = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONSOLE_CHAT_DRAFT_TTL_MS = 30_000;

interface ConsoleChatRow {
  session_id: string;
  title: string | null;
  preview: string | null;
  created_at: Date;
  updated_at: Date;
  run_status: string;
  prior_session_ids: unknown;
  run_sequence: string;
  stop_requested: boolean | null;
  principal_id: string | null;
  origin_channel: string;
  origin_label: string | null;
  origin_author: string | null;
  origin_participants: unknown;
  origin_senders?: unknown;
  origin_site: string | null;
  draft_key: string | null;
  archived_at?: Date | null;
}

interface ConsoleChatDraftRow {
  draft_key: string;
  state: ConsoleChatDraftState;
  session_id: string | null;
}

/** Records the server-side half of a new-chat send before it reaches Eve. */
export async function registerConsoleChatDraft(
  orgId: string,
  principalId: string,
  draftKey: string
): Promise<ConsoleChatDraftResolution | null> {
  if (!STRICT_DRAFT_KEY.test(draftKey) || principalId.length === 0) return null;
  const rows = await query<ConsoleChatDraftRow>(
    `INSERT INTO console_chat_drafts
       (org_id, draft_key, principal_id, state, session_id, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'pending', NULL, now() + ($4 * interval '1 millisecond'), now(), now())
     ON CONFLICT (org_id, draft_key) DO UPDATE SET
       state = CASE WHEN console_chat_drafts.state IN ('rejected', 'expired')
         THEN 'pending' ELSE console_chat_drafts.state END,
       expires_at = CASE WHEN console_chat_drafts.state = 'accepted'
         THEN console_chat_drafts.expires_at
         ELSE GREATEST(console_chat_drafts.expires_at, excluded.expires_at) END,
       updated_at = now()
     WHERE console_chat_drafts.principal_id = excluded.principal_id
     RETURNING draft_key, state, session_id`,
    [orgId, draftKey, principalId, CONSOLE_CHAT_DRAFT_TTL_MS]
  );
  return rows[0] === undefined ? null : consoleChatDraftResolution(rows[0]);
}

/** Reads server-owned outcomes for this member's browser drafts. */
export async function getConsoleChatDraftResolutions(
  orgId: string,
  principalId: string,
  draftKeys: readonly string[]
): Promise<ConsoleChatDraftResolution[]> {
  const validDraftKeys = [...new Set(draftKeys.filter((key) => STRICT_DRAFT_KEY.test(key)))].slice(0, 32);
  if (validDraftKeys.length === 0) return [];
  return transaction(async (client) => {
    await client.query(
      `UPDATE console_chat_drafts SET state = 'expired', updated_at = now()
       WHERE org_id = $1 AND principal_id = $2 AND draft_key = ANY($3::text[])
         AND state = 'pending' AND expires_at <= now()`,
      [orgId, principalId, validDraftKeys]
    );
    const rows = await client.query<ConsoleChatDraftRow>(
      `SELECT draft_key, state, session_id
       FROM console_chat_drafts
       WHERE org_id = $1 AND principal_id = $2 AND draft_key = ANY($3::text[])`,
      [orgId, principalId, validDraftKeys]
    );
    return rows.rows.map(consoleChatDraftResolution);
  });
}

/** Marks a registered draft rejected without overriding a turn Eve accepted. */
export async function rejectConsoleChatDraft(
  orgId: string,
  principalId: string,
  draftKey: string
): Promise<boolean> {
  if (!STRICT_DRAFT_KEY.test(draftKey) || principalId.length === 0) return false;
  const rows = await query<{ draft_key: string }>(
    `UPDATE console_chat_drafts SET state = 'rejected', updated_at = now()
     WHERE org_id = $1 AND principal_id = $2 AND draft_key = $3 AND state IN ('pending', 'expired')
     RETURNING draft_key`,
    [orgId, principalId, draftKey]
  );
  return rows.length === 1;
}

/**
 * The session a registered browser draft was claimed by. A claim only counts
 * as evidence that the session belongs to the same conversation when no live
 * console row shows it fronting a different draft: a claim reused across
 * conversations must never widen a chat's attachment reads onto another one.
 */
export async function getConsoleChatDraftSession(orgId: string, draftKey: string): Promise<string | null> {
  if (!STRICT_DRAFT_KEY.test(draftKey)) return null;
  const rows = await query<{ session_id: string | null }>(
    `SELECT d.session_id
       FROM console_chat_drafts d
      WHERE d.org_id = $1 AND d.draft_key = $2
        AND d.session_id IS NOT NULL
        AND NOT EXISTS (
              SELECT 1 FROM console_chats c
               WHERE c.org_id = d.org_id
                 AND c.session_id = d.session_id
                 AND c.draft_key IS DISTINCT FROM d.draft_key
            )`,
    [orgId, draftKey]
  );
  return rows[0]?.session_id ?? null;
}

function consoleChatDraftResolution(row: ConsoleChatDraftRow): ConsoleChatDraftResolution {
  return {
    draftKey: row.draft_key,
    state: row.state,
    ...(row.session_id === null ? {} : { sessionId: row.session_id })
  };
}

/** Reads one exact sidebar record without loading the whole chat list. */
export async function getConsoleChatSummary(orgId: string, sessionId: string): Promise<ConsoleChatSummary | null> {
  if (!STRICT_SESSION_ID.test(sessionId)) return null;
  const read = () => query<ConsoleChatRow & { automation_history_gap: boolean }>(
    `SELECT session_id, title, preview, created_at, updated_at, run_status, run_sequence, (stop_requested_sequence = run_sequence) AS stop_requested, prior_session_ids, principal_id, origin_channel, origin_label, origin_author, origin_participants, origin_senders, origin_site, draft_key,
            ${AUTOMATION_CHAT_HISTORY_GAP_SQL} AS automation_history_gap
       FROM console_chats c
      WHERE org_id = $1 AND session_id = $2 AND (environment IS NULL OR environment = $3)`,
    [orgId, sessionId, consoleEnvironment()]
  );
  let rows = await read();
  if (rows[0]?.automation_history_gap) {
    try {
      await restoreAutomationChatLineage(orgId, sessionId, consoleEnvironment());
      rows = await read();
    } catch (cause) {
      console.warn("agent history link deferred", { sessionId, cause });
    }
  }
  return rows[0] === undefined ? null : consoleChatSummary(rows[0]);
}

/** Reads exact sidebar records in one query without applying the sidebar limit. */
export async function getConsoleChatSummaries(orgId: string, sessionIds: readonly string[]): Promise<ConsoleChatSummary[]> {
  const validSessionIds = [...new Set(sessionIds.filter(sessionId => STRICT_SESSION_ID.test(sessionId)))];
  if (validSessionIds.length === 0) return [];
  const rows = await query<ConsoleChatRow>(
    `SELECT session_id, title, preview, created_at, updated_at, run_status, run_sequence, (stop_requested_sequence = run_sequence) AS stop_requested, prior_session_ids, principal_id, origin_channel, origin_label, origin_author, origin_participants, origin_senders, origin_site, draft_key
       FROM console_chats
      WHERE org_id = $1 AND session_id = ANY($2::text[]) AND (environment IS NULL OR environment = $3)`,
    [orgId, validSessionIds, consoleEnvironment()]
  );
  return rows.map(consoleChatSummary);
}

/**
 * Resolves the exact current row addressed by a history request. Unlike the
 * sidebar list, this never treats an environment-null legacy row as belonging
 * to the current deployment and never accepts malformed server-owned lineage.
 */
export async function getConsoleChatLineage(orgId: string, sessionId: string): Promise<ConsoleChatLineage | null> {
  if (!STRICT_SESSION_ID.test(sessionId)) return null;
  const read = () => scopedRead(`consoleChatLineage:${orgId}:${sessionId}`, () => query<{
    session_id: string;
    environment: string | null;
    prior_session_ids: unknown;
    automation_history_gap: boolean;
  }>(
    `SELECT session_id, environment, prior_session_ids,
            ${AUTOMATION_CHAT_HISTORY_GAP_SQL} AS automation_history_gap
       FROM console_chats c
      WHERE org_id = $1 AND session_id = $2`,
    [orgId, sessionId]
  ), { source: "tenant", tables: ["console_chats", "automation_definition_runs"], freshMs: 60_000 });
  let rows = await read();
  if (rows[0]?.automation_history_gap) {
    try {
      await restoreAutomationChatLineage(orgId, sessionId, consoleEnvironment());
      // The repair writes through its own transaction client, which does not
      // drop the memoized row, so the repaired links are read fresh.
      clearReadScope("tenant", "console_chats");
      rows = await read();
    } catch (cause) {
      console.warn("agent history link deferred", { sessionId, cause });
    }
  }
  const row = rows[0];
  if (row === undefined || !Array.isArray(row.prior_session_ids)) return null;
  if (row.environment !== null && row.environment.trim().length === 0) return null;
  if (!row.prior_session_ids.every((id): id is string => typeof id === "string" && STRICT_SESSION_ID.test(id))) {
    return null;
  }
  const priorSessionIds = [...row.prior_session_ids];
  if (new Set([...priorSessionIds, sessionId]).size !== priorSessionIds.length + 1) return null;
  return { sessionId: row.session_id, environment: row.environment, priorSessionIds };
}

/** Resolves lineage only when every server-owned source belongs to the verified tenant. */
export async function getTrustedConsoleChatLineage(
  orgId: string,
  sessionId: string
): Promise<ConsoleChatLineage | null> {
  const chat = await getConsoleChatLineage(orgId, sessionId)
    ?? await repairDuplicateChatLineage(orgId, sessionId);
  if (chat === null || chat.sessionId !== sessionId) return null;
  // Permission already reads this owner in the route's read scope. Reuse that
  // point read for a chat without retired sessions; other lineages need the batch.
  if (chat.priorSessionIds.length === 0) {
    const owner = await sessionOwnerIdentity(sessionId);
    return owner?.tenantId === orgId ? chat : null;
  }
  const lineage = [...chat.priorSessionIds, chat.sessionId];
  const owners = await sessionOwnerIdentities(lineage);
  return owners.length === lineage.length && owners.every((owner) => owner.tenantId === orgId) ? chat : null;
}

/** Repairs references, never ownership or missing sources. A repeated source has one transcript. */
async function repairDuplicateChatLineage(orgId: string, sessionId: string): Promise<ConsoleChatLineage | null> {
  if (!STRICT_SESSION_ID.test(sessionId)) return null;
  return transaction(async (client) => {
    const { rows } = await client.query<{
      environment: string | null;
      prior_session_ids: unknown;
      prior_session_run_sequences: unknown;
      transcript_projection_version: number | null;
    }>(
      `SELECT environment, prior_session_ids, prior_session_run_sequences, transcript_projection_version
         FROM console_chats WHERE org_id=$1 AND session_id=$2 FOR UPDATE`, [orgId, sessionId]
    );
    const row = rows[0];
    if (!row || (row.environment !== null && row.environment.trim().length === 0)) return null;
    const ids = row.prior_session_ids;
    if (!Array.isArray(ids)) return null;
    const sequences = row.transcript_projection_version === TERMINAL_TURN_PROJECTION_VERSION
      ? priorRunSequences(row.prior_session_run_sequences, ids.length)
      : [];
    if (sequences === null) return null;
    const normalized = uniquePriorSessions(sessionId, ids, sequences);
    if (normalized === null) return null;
    const lineage = [...normalized.ids, sessionId];
    const owners = await sessionOwnerIdentities(lineage);
    if (owners.length !== lineage.length || owners.some(owner => owner.tenantId !== orgId)) return null;
    if (normalized.ids.length !== ids.length) {
      await client.query(
        `UPDATE console_chats SET prior_session_ids=$3::jsonb, prior_session_run_sequences=$4::jsonb,
           chat_key=${CHAT_KEY_SQL}
           WHERE org_id=$1 AND session_id=$2`,
        [orgId, sessionId, JSON.stringify(normalized.ids), JSON.stringify(normalized.sequences)]
      );
      console.info("chat lineage references repaired", { sessionId });
    }
    return { sessionId, environment: row.environment, priorSessionIds: normalized.ids };
  });
}

/** Keep sequence bounds aligned while removing self references and repeated source ids. */
function uniquePriorSessions(sessionId: string, ids: unknown[], sequences: number[]): {
  ids: string[]; sequences: number[];
} | null {
  if (!ids.every((id): id is string => typeof id === "string" && STRICT_SESSION_ID.test(id))) return null;
  const bounds = new Map<string, number>();
  ids.forEach((id, index) => {
    if (id !== sessionId) bounds.set(id, Math.max(bounds.get(id) ?? -1, sequences[index] ?? -1));
  });
  return { ids: [...bounds.keys()], sequences: sequences.length === 0 ? [] : [...bounds.values()] };
}

/**
 * Which live chat absorbed a retired session. A rollover re-keys the chat row
 * onto the continuation and deletes the one the retired id owned, so that id
 * survives only inside another row's lineage. At most one row can claim it:
 * each rollover deletes the row it moves, and a chain folds every retired id
 * into the row still taking messages.
 */
export async function continuedChatId(orgId: string, sessionId: string): Promise<string | null> {
  if (!STRICT_SESSION_ID.test(sessionId)) return null;
  const rows = await query<{ session_id: string }>(
    `SELECT session_id FROM console_chats
      WHERE org_id = $1 AND prior_session_ids ? $2
      ORDER BY updated_at DESC LIMIT 1`,
    [orgId, sessionId]
  );
  return rows[0]?.session_id ?? null;
}

/**
 * Which deployment environment this process is serving. eve replays a chat from
 * the workflow storage of the environment that wrote it, and production and
 * preview do not share that storage, so a chat recorded by a preview deployment
 * has no transcript in production: reading it there reports a stream length and
 * then never yields an event. This index is shared across environments, so the
 * environment is part of a chat's identity rather than incidental.
 */
export function consoleEnvironment(): string {
  return process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV ?? "development";
}

/**
 * Records a chat the browser started, or refreshes its sidebar preview and the
 * text its search reads. `searchText` is the chat's own messages flattened by
 * the browser that replayed them, so it replaces rather than appends: a chat's
 * searchable text is whatever its latest turn says it is.
 *
 * This is a write about something that was said, so it moves the chat to the
 * top of the list. Indexing a chat that was merely opened goes through
 * `indexChatSearchText` instead, which leaves the order alone.
 */
export async function saveChat(
  orgId: string,
  sessionId: string,
  title: string | null,
  preview: string | null,
  searchText: string | null = null,
  principalId: string | null = null,
  origin: ChatOrigin = WEB_CHAT_ORIGIN
): Promise<void> {
  const normalizedOrigin = normalizeChatOrigin(origin);
  await query(
    `INSERT INTO console_chats
       (org_id, session_id, title, preview, search_text, environment, principal_id,
        origin_channel, origin_label, origin_author, origin_participants, transcript_projection_version, origin_site, origin_senders, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14::jsonb, now(), now())
     ON CONFLICT (org_id, session_id) DO UPDATE SET
       title = CASE WHEN console_chats.title_generated THEN console_chats.title
               ELSE COALESCE(excluded.title, console_chats.title) END,
       preview = COALESCE(excluded.preview, console_chats.preview),
       search_text = COALESCE(excluded.search_text, console_chats.search_text),
       environment = COALESCE(console_chats.environment, excluded.environment),
       principal_id = COALESCE(console_chats.principal_id, excluded.principal_id),
       origin_label = CASE
         WHEN console_chats.origin_channel = excluded.origin_channel
           THEN COALESCE(excluded.origin_label, console_chats.origin_label)
         ELSE console_chats.origin_label END,
       origin_author = CASE
         WHEN console_chats.origin_channel = excluded.origin_channel
           THEN COALESCE(console_chats.origin_author, excluded.origin_author)
         ELSE console_chats.origin_author END,
       origin_participants = CASE
         WHEN console_chats.origin_channel = excluded.origin_channel
           THEN ${MERGED_ORIGIN_PARTICIPANTS_SQL}
         ELSE console_chats.origin_participants END,
       origin_senders = CASE
         WHEN console_chats.origin_channel = excluded.origin_channel
           THEN ${MERGED_ORIGIN_SENDERS_SQL}
         ELSE console_chats.origin_senders END,
       origin_site = CASE
         WHEN console_chats.origin_channel = excluded.origin_channel
           THEN COALESCE(excluded.origin_site, console_chats.origin_site)
         ELSE console_chats.origin_site END,
       updated_at = now()`,
    [
      orgId,
      sessionId,
      title ?? normalizedOrigin.title ?? null,
      preview,
      searchText,
      consoleEnvironment(),
      principalId,
      normalizedOrigin.channel,
      normalizedOrigin.label,
      normalizedOrigin.author ?? null,
      JSON.stringify(normalizedOrigin.participants ?? []),
      TERMINAL_TURN_PROJECTION_VERSION,
      normalizedOrigin.site ?? null,
      JSON.stringify(normalizedOrigin.senders ?? {})
    ]
  );
}

/**
 * Backfills the text a chat's search reads, from the transcript the browser
 * replayed when somebody opened it. Reading a chat is not activity in it, so
 * this deliberately leaves `updated_at` where it was: the sidebar is ordered by
 * when a chat last said something, and opening one must not reshuffle the list
 * under the person clicking through it. It updates rather than inserts, because
 * a chat with no row yet has nothing anybody replayed.
 */
export async function indexChatSearchText(orgId: string, sessionId: string, searchText: string, expectedSequence: number | null = null): Promise<boolean> {
  const rows = await query<{ session_id: string }>(
    `UPDATE console_chats SET search_text = $3
     WHERE org_id = $1 AND session_id = $2
       AND ($4::bigint IS NULL OR (run_sequence = $4 AND COALESCE(run_status, 'done') NOT IN ('running', 'queued', 'waiting')))
     RETURNING session_id`,
    [orgId, sessionId, searchText, expectedSequence]
  );
  return rows.length === 1;
}

/**
 * The Slack people who wrote in a chat, read from its own stored turns: the
 * sender of every Slack envelope in a stored user message, across the
 * sessions the chat has run on, and the workspace those messages came from.
 * Only envelope headers count (`slackEnvelopeSenders`), never message text or
 * Puffle's replies. The browser never names these ids, so a lookup cannot
 * attach anyone to a chat they did not write in.
 */
export interface StoredSlackChatSenders {
  readonly teamId: string | null;
  readonly senderIds: string[];
  /** The stored messages were all read, so `senderIds` is everyone who wrote. */
  readonly complete: boolean;
}

const STORED_SLACK_MESSAGE_LIMIT = 2000;

export async function storedSlackChatSenders(orgId: string, sessionId: string): Promise<StoredSlackChatSenders> {
  if (!STRICT_SESSION_ID.test(sessionId)) return { teamId: null, senderIds: [], complete: false };
  const rows = await query<{ text: string }>(
    `SELECT artifact.value->>'text' AS text
       FROM console_chats c
       JOIN transcript_terminal_turns t
         ON t.org_id = c.org_id AND t.environment = c.environment
        AND (t.source_session_id = c.session_id OR c.prior_session_ids ? t.source_session_id)
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(t.payload->'artifacts') = 'array' THEN t.payload->'artifacts' ELSE '[]'::jsonb END
       ) AS artifact
      WHERE c.org_id = $1 AND c.session_id = $2 AND c.origin_channel = 'slack'
        AND (c.environment IS NULL OR c.environment = $3)
        AND artifact.value->>'kind' = 'user-message'
        AND ltrim(artifact.value->>'text') LIKE '<slack%'
      ORDER BY t.turn_sequence
      LIMIT $4`,
    [orgId, sessionId, consoleEnvironment(), STORED_SLACK_MESSAGE_LIMIT + 1]
  );
  const senders = new Set<string>();
  const teams = new Set<string>();
  for (const row of rows.slice(0, STORED_SLACK_MESSAGE_LIMIT)) {
    const found = slackEnvelopeSenders(row.text);
    for (const id of found.senderIds) senders.add(id);
    for (const team of found.teamIds) teams.add(team);
  }
  return {
    // Messages from two workspaces cannot be named from one directory.
    teamId: teams.size === 1 ? [...teams][0]! : null,
    senderIds: [...senders].sort(),
    complete: senders.size > 0 && rows.length <= STORED_SLACK_MESSAGE_LIMIT
  };
}

/**
 * Records names for a Slack chat's senders, and adds them to its people, for a
 * chat stored before each turn kept its speaker. Like indexing search text on
 * open, this is a repair of the index and not activity, so the chat keeps its
 * place in the list.
 */
export async function recordChatSenders(orgId: string, sessionId: string, senders: Readonly<Record<string, string>>): Promise<boolean> {
  const normalized = normalizeSenders(senders);
  if (normalized === undefined || !STRICT_SESSION_ID.test(sessionId)) return false;
  const rows = await query<{ session_id: string }>(
    `UPDATE console_chats SET
       origin_senders = ${mergedOriginSendersSql("$3::jsonb")},
       origin_participants = ${mergedOriginParticipantsSql("$4::jsonb")}
     WHERE org_id = $1 AND session_id = $2 AND origin_channel = 'slack'
       AND (environment IS NULL OR environment = $5)
     RETURNING session_id`,
    [orgId, sessionId, JSON.stringify(normalized), JSON.stringify([...new Set(Object.values(normalized))]), consoleEnvironment()]
  );
  return rows.length === 1;
}

/**
 * Adds one message to a chat no browser replays, such as one an MCP app
 * started, so its preview and search text keep up with what was said. A later
 * browser replay replaces the text with the whole transcript. A reply also
 * becomes the preview.
 */
export async function recordChatMessage(orgId: string, sessionId: string, text: string, reply: boolean): Promise<void> {
  await query(
    `UPDATE console_chats SET
       preview = CASE WHEN $4 THEN left($3, 500) ELSE preview END,
       search_text = right(concat_ws(E'\\n', search_text, $3), 100000)
     WHERE org_id = $1 AND session_id = $2`,
    [orgId, sessionId, text, reply]
  );
}

/**
 * Replaces a chat's title with the one the runtime's summariser wrote after
 * the chat's first reply. It writes once: a chat already titled this way keeps
 * the title it has, so a session continued or retried does not get renamed
 * under whoever is reading it. Naming a chat is not activity in it, so
 * `updated_at` stays where the last turn left it.
 */
export async function setGeneratedChatTitle(orgId: string, sessionId: string, title: string): Promise<boolean> {
  const rows = await query<{ session_id: string }>(
    `UPDATE console_chats SET title = $3, title_generated = true
     WHERE org_id = $1 AND session_id = $2 AND NOT title_generated
     RETURNING session_id`,
    [orgId, sessionId, title]
  );
  return rows.length === 1;
}

/**
 * Renames a chat to what its reader called it. A name somebody chose outranks
 * the ones software writes, so it is marked `title_generated`: the summariser
 * writes only over titles nothing has claimed, and later turn saves keep a
 * generated title, so both leave this one alone. Naming a chat is not activity
 * in it, so `updated_at` stays where the last turn left it.
 */
export async function renameChat(orgId: string, sessionId: string, title: string): Promise<boolean> {
  const rows = await query<{ session_id: string }>(
    `UPDATE console_chats SET title = $3, title_generated = true
     WHERE org_id = $1 AND session_id = $2
     RETURNING session_id`,
    [orgId, sessionId, title]
  );
  return rows.length === 1;
}

/**
 * Archives a chat out of the sidebar's list, or brings it back. Nothing about
 * the chat itself changes: its transcript, sharing and place in the list by
 * last activity stay as they were, and a new turn in it unarchives it.
 */
export async function archiveChat(orgId: string, sessionId: string, archived: boolean): Promise<boolean> {
  const rows = await query<{ session_id: string }>(
    `UPDATE console_chats SET archived_at = CASE WHEN $3 THEN COALESCE(archived_at, now()) ELSE NULL END
     WHERE org_id = $1 AND session_id = $2
     RETURNING session_id`,
    [orgId, sessionId, archived]
  );
  return rows.length === 1;
}

export const EXPIRE_PREPARED_CHAT_REQUESTS_SQL = `UPDATE console_chat_requests SET status='failed',updated_at=now(),
  result='This request expired before dispatch. No instruction was sent.'
  WHERE org_id=$1 AND (source_session_id=$2 OR target_session_id=$3)
    AND status='prepared' AND created_at <= now()-interval '10 minutes'`;

/**
 * Takes a chat out of the console's index: the row the sidebar lists and the
 * ratings left on its answers. The eve session itself is not touched. It is
 * the durable record of turns that ran, and the index deliberately holds no
 * power to unmake it, so deleting here is about what the sidebar shows rather
 * than what happened.
 */
export async function deleteChat(orgId: string, sessionId: string, guard?: { ownerId: string; runSequence: number }): Promise<boolean> {
  const result = await transaction(async (client) => {
    const chat = await client.query<{ environment: string | null; prior_session_ids: unknown; chat_key: string }>(
      `SELECT environment, prior_session_ids, ${CHAT_KEY_SQL} AS chat_key FROM console_chats
       WHERE org_id = $1 AND session_id = $2
         AND ($3::text IS NULL OR (principal_id = $3 AND run_sequence = $4 AND (environment IS NULL OR environment = $5)
           AND run_status IN ('done', 'failed') AND NOT EXISTS (
             SELECT 1 FROM console_chat_goals g WHERE g.org_id = console_chats.org_id
               AND g.session_id = console_chats.session_id AND g.lifecycle_status = 'active'
           ))) FOR UPDATE`,
      [orgId, sessionId, guard?.ownerId ?? null, guard?.runSequence ?? null, consoleEnvironment()]
    );
    if (chat.rowCount !== 1) return { deleted: false };
    await client.query(EXPIRE_PREPARED_CHAT_REQUESTS_SQL, [orgId, sessionId, sessionId]);
    const activeRequests = await client.query(
      `SELECT 1 FROM console_chat_requests WHERE org_id = $1
         AND (source_session_id = $2 OR target_session_id = $2)
         AND status IN ('prepared', 'sending', 'accepted', 'running', 'waiting', 'dispatch_unknown') LIMIT 1`,
      [orgId, sessionId]
    );
    if (activeRequests.rows.length > 0) return { deleted: false };
    await retireLoadedSkillBodies(client, orgId, [sessionId, ...priorIds(chat.rows[0]!.prior_session_ids)]);
    await client.query("DELETE FROM console_chats WHERE org_id = $1 AND session_id = $2", [orgId, sessionId]);
    const row = chat.rows[0]!;
    await revokeTranscriptProjectionSessions(client, {
      orgId,
      environment: row.environment ?? consoleEnvironment(),
      sourceSessionIds: [sessionId, ...priorIds(row.prior_session_ids)],
      chatKey: row.chat_key
    });
    const environment = row.environment ?? consoleEnvironment();
    const deletedBindings = await client.query<{ attachment_id: string }>(
      `DELETE FROM file_attachment_bindings
        WHERE org_id = $1 AND environment = $2 AND session_id = ANY($3::text[])
        RETURNING attachment_id`,
      [orgId, environment, [sessionId, ...priorIds(row.prior_session_ids)]]
    );
    for (const attachmentId of new Set(deletedBindings.rows.map(binding => binding.attachment_id))) {
      const remaining = await client.query(
        `SELECT 1 FROM file_attachment_bindings
          WHERE org_id = $1 AND environment = $2 AND attachment_id = $3 LIMIT 1`,
        [orgId, environment, attachmentId]
      );
      if ((remaining.rowCount ?? 0) > 0) continue;
      await client.query(
        `INSERT INTO file_upload_cleanup (org_id, environment, object_key, reason)
         SELECT c.org_id, c.environment, c.object_key, 'chat_deleted'
           FROM file_upload_chunks c
          WHERE c.org_id = $1 AND c.environment = $2 AND c.attachment_id = $3
         ON CONFLICT (org_id, environment, object_key) DO NOTHING`,
        [orgId, environment, attachmentId]
      );
      await client.query(
        `UPDATE file_uploads SET state = 'deleted', updated_at = now()
          WHERE org_id = $1 AND environment = $2 AND attachment_id = $3`,
        [orgId, environment, attachmentId]
      );
    }
    await client.query("DELETE FROM console_answer_ratings WHERE org_id = $1 AND session_id = $2", [orgId, sessionId]);
    return { deleted: true };
  });
  return result.deleted;
}

/**
 * Records that eve started, finished or failed a turn on this chat, so the
 * sidebar can say a chat is working without the browser that opened it being
 * the only thing that knows. The runtime writes this at the turn's own
 * boundaries, and it inserts rather than updates because the first turn of a
 * new chat starts before the browser has reported the chat at all.
 */
export async function setChatRunStatus(
  orgId: string,
  sessionId: string,
  status: ChatRunStatus,
  sequence: number,
  principalId: string | null = null,
  draftKey: string | null = null,
  origin: ChatOrigin = WEB_CHAT_ORIGIN
): Promise<boolean> {
  const normalizedOrigin = normalizeChatOrigin(origin);
  const statement = `INSERT INTO console_chats
     (org_id, session_id, title, preview, environment, run_status, run_sequence,
      run_status_repaired, principal_id, draft_key, origin_channel, origin_label, origin_author,
      origin_participants, transcript_projection_version, origin_site, origin_senders, transcript_recovery_due_at,
      transcript_recovery_attempts, created_at, updated_at)
   VALUES ($1, $2, $3, NULL, $4, $5, $6, false, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15::jsonb,
           CASE WHEN $5 = 'running' THEN now() + interval '90 seconds' ELSE NULL END,
           0, now(), now())
   ON CONFLICT (org_id, session_id) DO UPDATE SET
     run_status = excluded.run_status,
     run_sequence = excluded.run_sequence,
     title = CASE WHEN console_chats.title_generated THEN console_chats.title
             ELSE COALESCE(console_chats.title, excluded.title) END,
     principal_id = COALESCE(console_chats.principal_id, excluded.principal_id),
     draft_key = COALESCE(console_chats.draft_key, excluded.draft_key),
     origin_label = CASE
       WHEN console_chats.origin_channel = excluded.origin_channel
         THEN COALESCE(excluded.origin_label, console_chats.origin_label)
       ELSE console_chats.origin_label END,
     origin_author = CASE
       WHEN console_chats.origin_channel = excluded.origin_channel
         THEN COALESCE(console_chats.origin_author, excluded.origin_author)
       ELSE console_chats.origin_author END,
     origin_participants = CASE
       WHEN console_chats.origin_channel = excluded.origin_channel
         THEN ${MERGED_ORIGIN_PARTICIPANTS_SQL}
       ELSE console_chats.origin_participants END,
     origin_senders = CASE
       WHEN console_chats.origin_channel = excluded.origin_channel
         THEN ${MERGED_ORIGIN_SENDERS_SQL}
       ELSE console_chats.origin_senders END,
     origin_site = CASE
       WHEN console_chats.origin_channel = excluded.origin_channel
         THEN COALESCE(excluded.origin_site, console_chats.origin_site)
       ELSE console_chats.origin_site END,
     transcript_recovery_due_at = CASE
       WHEN excluded.run_status = 'running' THEN now() + interval '90 seconds'
       ELSE console_chats.transcript_recovery_due_at END,
     transcript_recovery_attempts = CASE
       WHEN excluded.run_status = 'running' THEN 0
       ELSE console_chats.transcript_recovery_attempts END,
     transcript_recovery_lease_token = CASE
       WHEN excluded.run_status = 'running' THEN NULL
       ELSE console_chats.transcript_recovery_lease_token END,
     transcript_recovery_lease_expires_at = CASE
       WHEN excluded.run_status = 'running' THEN NULL
       ELSE console_chats.transcript_recovery_lease_expires_at END,
     transcript_recovery_capability_hash = CASE
       WHEN excluded.run_status = 'running' THEN NULL
       ELSE console_chats.transcript_recovery_capability_hash END,
     transcript_recovery_capability_session_id = CASE
       WHEN excluded.run_status = 'running' THEN NULL
       ELSE console_chats.transcript_recovery_capability_session_id END,
     run_status_repaired = false,
     archived_at = CASE
       WHEN excluded.run_status = 'running'
         AND (console_chats.run_sequence < excluded.run_sequence OR console_chats.run_status <> 'running') THEN NULL
       ELSE console_chats.archived_at END,
     updated_at = now()
   WHERE console_chats.run_sequence < excluded.run_sequence
      OR (
        console_chats.run_sequence = excluded.run_sequence
        AND (
          (console_chats.run_status = 'running' AND excluded.run_status IN ('waiting', 'done', 'failed'))
          OR (console_chats.run_status = 'waiting' AND excluded.run_status IN ('running', 'done', 'failed'))
          OR (console_chats.run_status_repaired AND excluded.run_status IN ('done', 'failed'))
        )
      )
      OR EXISTS (
        SELECT 1 FROM automation_definition_runs AS run
        WHERE run.org_id = excluded.org_id
          AND run.session_id = excluded.session_id
          AND console_chats.run_sequence >= floor(extract(epoch FROM run.created_at) * 1000)::bigint * 1000
          AND console_chats.run_sequence <= floor(extract(epoch FROM run.created_at) * 1000)::bigint * 1000 + run.result_repair_attempts
      )
   RETURNING run_status`;
  const values = [
    orgId,
    sessionId,
    normalizedOrigin.title ?? null,
    consoleEnvironment(),
    status,
    sequence,
    principalId,
    draftKey,
    normalizedOrigin.channel,
    normalizedOrigin.label,
    normalizedOrigin.author ?? null,
    JSON.stringify(normalizedOrigin.participants ?? []),
    TERMINAL_TURN_PROJECTION_VERSION,
    normalizedOrigin.site ?? null,
    JSON.stringify(normalizedOrigin.senders ?? {})
  ];
  // Only a first turn accepting a draft writes more than this one statement.
  // Every later turn runs it alone, without a transaction's extra round trips.
  if (draftKey === null || principalId === null) {
    return (await query<{ run_status: string }>(statement, values)).length === 1;
  }
  return transaction(async (client) => {
    const rows = await client.query<{ run_status: string }>(statement, values);
    await client.query(
      `UPDATE console_chat_drafts
       SET state = 'accepted', session_id = $4, updated_at = now()
       WHERE org_id = $1 AND principal_id = $2 AND draft_key = $3`,
      [orgId, principalId, draftKey, sessionId]
    );
    await moveChatImagesToSession({
      orgId,
      environment: consoleEnvironment(),
      draftKey,
      sessionId
    });
    return rows.rows.length === 1;
  });
}

/**
 * Moves a registered chat between `running`, `waiting` and a terminal status
 * without creating rows: the writers are the runtime's own mid-turn and
 * terminal events, which can fire for a session the console index never
 * claimed, and inventing a sidebar row for one would surface it as an
 * untitled chat nobody started. Transitions only ever move forward inside the
 * same turn (running to waiting to running to a terminal), never backwards
 * out of a settled or repaired state.
 */
export async function advanceChatRunStatus(
  orgId: string,
  sessionId: string,
  status: ChatRunStatus,
  sequence: number,
  terminalEvent?: ChatTerminalEvent
): Promise<boolean> {
  // Ordered channel transitions own legacy live activity. Its saved payload
  // can still contain a question that the current turn has already answered.
  const statement = `WITH source_turn AS (
       SELECT terminal_state FROM transcript_terminal_turns
        WHERE $3 IN ('done','failed')
          AND org_id=$1 AND environment=$5 AND source_session_id=$2 AND projection_version=$6
          AND (($7::text IS NOT NULL AND turn_id=$7) OR ($7::text IS NULL AND turn_sequence=$4))
          AND payload->>'agentReply' IS DISTINCT FROM 'true'
     ), terminal AS (
       SELECT EXISTS (SELECT 1 FROM source_turn) AS stored,
         (SELECT terminal_state FROM source_turn LIMIT 1) AS state
     ) UPDATE console_chats SET
       run_status = CASE WHEN transcript_projection_version IS NULL AND $7::text IS NOT NULL AND $8::text IS NOT NULL THEN CASE
         WHEN $8::text='cancelled' THEN 'done'
         WHEN $8::text='failed' OR terminal.state='failed' THEN 'failed'
         WHEN terminal.state='cancelled' THEN 'done'
         WHEN $3='done' AND run_status='waiting' THEN 'waiting'
         ELSE $3 END ELSE $3 END,
       run_sequence = $4,
       run_status_repaired = false,
       transcript_recovery_due_at = CASE
         WHEN $3 = 'running' THEN now() + interval '90 seconds'
         ELSE transcript_recovery_due_at END,
       transcript_recovery_attempts = CASE
         WHEN $3 = 'running' THEN 0
         ELSE transcript_recovery_attempts END,
       transcript_recovery_lease_token = CASE
         WHEN $3 = 'running' THEN NULL
         ELSE transcript_recovery_lease_token END,
       transcript_recovery_lease_expires_at = CASE
         WHEN $3 = 'running' THEN NULL
         ELSE transcript_recovery_lease_expires_at END,
       transcript_recovery_capability_hash = CASE
         WHEN $3 = 'running' THEN NULL
         ELSE transcript_recovery_capability_hash END,
       transcript_recovery_capability_session_id = CASE
         WHEN $3 = 'running' THEN NULL
         ELSE transcript_recovery_capability_session_id END,
       archived_at = CASE WHEN $3 = 'running' AND (run_sequence < $4 OR run_status <> 'running') THEN NULL ELSE archived_at END,
       updated_at = now()
     FROM terminal
     WHERE org_id = $1
       AND session_id = $2
       AND (environment IS NULL OR environment = $5)
       AND ($3 NOT IN ('done', 'failed')
         OR (transcript_projection_version IS NULL AND $7::text IS NOT NULL AND $8::text IS NOT NULL)
         OR NOT terminal.stored)
       AND (
         run_sequence < $4
         OR (
           run_sequence = $4
           AND (
             (run_status = 'running' AND $3 IN ('waiting', 'done', 'failed'))
             OR (run_status = 'waiting' AND $3 IN ('running', 'done', 'failed'))
             OR (run_status_repaired AND $3 IN ('done', 'failed'))
           )
         )
       )
     RETURNING run_status`;
  const values = [orgId, sessionId, status, sequence, consoleEnvironment(), TERMINAL_TURN_PROJECTION_VERSION,
    terminalEvent?.turnId ?? null, terminalEvent?.state ?? null];
  if (status === "done" || status === "failed") {
    return transaction(async (client) => {
      // Wait for an overlapping projection before taking the UPDATE snapshot.
      // A guard in that UPDATE alone can miss its uncommitted terminal row.
      await client.query(
        `SELECT session_id FROM console_chats
          WHERE org_id = $1 AND session_id = $2
            AND (environment IS NULL OR environment = $3) FOR UPDATE`,
        [orgId, sessionId, consoleEnvironment()]
      );
      return (await client.query(statement, values)).rowCount === 1;
    });
  }
  const rows = await query<{ run_status: string }>(statement, values);
  return rows.length === 1;
}

/**
 * Settles a derived status only if it is still the exact version the sidebar
 * read. This path is used when the browser reconciles the index with Eve's
 * durable stream. It deliberately does not advance `run_sequence`: a browser
 * may repair advisory UI state, but it may not claim which turn the runtime is
 * on or overwrite a turn that started after its read.
 */
export async function settleChatRunStatus(
  orgId: string,
  sessionId: string,
  status: Exclude<ChatRunStatus, "running">,
  expectedSequence: number
): Promise<boolean> {
  const rows = await query<{ run_status: string }>(
    `UPDATE console_chats SET run_status = $3, run_status_repaired = true
     WHERE org_id = $1
       AND session_id = $2
       AND (environment IS NULL OR environment = $4)
       AND run_status IN ('running', 'waiting')
       AND run_sequence = $5
     RETURNING run_status`,
    [orgId, sessionId, status, consoleEnvironment(), expectedSequence]
  );
  return rows.length === 1;
}

/**
 * Records that the member wants the running turn stopped. The stop is pinned to
 * the run sequence that is running now. When the caller names the turn it
 * clicked Stop on, the stop applies only while that exact turn is running, so a
 * request that arrives after the next turn started cannot stop the new turn.
 * The stored stop never moves backward: Eve's confirmed cancellation can record
 * a newer turn while the row still shows an older one, and a delayed click on
 * that older turn must not erase it. Returns `no_active_turn` when the named
 * turn, or any turn, is not running.
 */
export async function requestChatStop(
  orgId: string,
  sessionId: string,
  expectedSequence?: number
): Promise<"accepted" | "no_active_turn"> {
  if (expectedSequence !== undefined && (!Number.isSafeInteger(expectedSequence) || expectedSequence < 0)) {
    throw new Error("Invalid stop turn sequence");
  }
  const rows = await query<{ run_sequence: string }>(
    `UPDATE console_chats SET stop_requested_sequence = GREATEST(COALESCE(stop_requested_sequence, -1), run_sequence)
     WHERE org_id = $1 AND session_id = $2 AND run_status IN ('running', 'waiting')
       AND ($3::bigint IS NULL OR run_sequence = $3::bigint)
     RETURNING run_sequence`,
    [orgId, sessionId, expectedSequence ?? null]
  );
  return rows.length === 1 ? "accepted" : "no_active_turn";
}

/** Records the sequence from Eve's confirmed cancellation, even if its index status has already settled. */
export async function recordChatTurnCancellation(orgId: string, sessionId: string, sequence: number): Promise<void> {
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid cancelled turn sequence");
  await query(
    `UPDATE console_chats
       SET stop_requested_sequence = GREATEST(COALESCE(stop_requested_sequence, -1), $3)
     WHERE org_id = $1 AND session_id = $2 AND environment = $4`,
    [orgId, sessionId, sequence, consoleEnvironment()]
  );
}

/**
 * Whether the turn running on this chat right now has been asked to stop.
 * Given the asking turn's own sequence, only a stop pinned to that turn counts:
 * the row's run status is written in the background, so a new turn's first
 * model call can read it before it moves past a stopped turn, and comparing
 * against the row alone would stop the new turn with the old click.
 */
export async function chatStopRequested(orgId: string, sessionId: string, turnSequence?: number): Promise<boolean> {
  const rows = turnSequence === undefined
    ? await query<{ stopped: boolean }>(
      `SELECT (stop_requested_sequence = run_sequence) AS stopped FROM console_chats
       WHERE org_id = $1 AND session_id = $2 AND run_status IN ('running', 'waiting')`,
      [orgId, sessionId]
    )
    : await query<{ stopped: boolean }>(
      `SELECT (stop_requested_sequence = $3) AS stopped FROM console_chats
       WHERE org_id = $1 AND session_id = $2`,
      [orgId, sessionId, turnSequence]
    );
  return rows.length === 1 && rows[0].stopped === true;
}

/**
 * Whether the turn a stop was asked of has ended: no turn is running, or the
 * running turn is a later one the stop never applied to.
 */
export async function chatStoppedTurnEnded(orgId: string, sessionId: string): Promise<boolean> {
  const rows = await query<{ running: boolean }>(
    `SELECT (run_status IN ('running', 'waiting') AND stop_requested_sequence = run_sequence) AS running FROM console_chats
     WHERE org_id = $1 AND session_id = $2`,
    [orgId, sessionId]
  );
  return rows.length === 0 || rows[0].running !== true;
}

/** Keep earlier stop context even after a later turn completes or projection lags. */
export async function lastChatStopSequence(
  orgId: string,
  sessionId: string,
  sequence: number
): Promise<number | null> {
  if (!Number.isSafeInteger(sequence) || sequence <= 0) return null;
  const rows = await query<{ stop_requested_sequence: string }>(
    `SELECT stop_requested_sequence FROM console_chats
     WHERE org_id = $1 AND session_id = $2 AND environment = $4
       AND stop_requested_sequence >= 0 AND stop_requested_sequence < $3`,
    [orgId, sessionId, sequence, consoleEnvironment()]
  );
  return rows.length === 1 ? Number(rows[0].stop_requested_sequence) : null;
}

/**
 * Rolls a chat onto the fresh eve session that continues it. eve cannot take
 * another message in a session whose run died, so the console starts a new
 * session behind the same transcript, and this re-keys the chat's row to the
 * session now taking messages. The retired session's id joins
 * `prior_session_ids`, so reopening the chat replays the whole conversation,
 * oldest session first. Ratings follow the row: they are about the
 * conversation, not about which session happened to run a turn.
 *
 * The draft key rolls with the chat too: an image uploaded while the chat was
 * still a draft stays stored under that key, and the attachment route finds it
 * through the current row's draft key.
 *
 * The runtime usually writes a row for the fresh session before this runs,
 * because its first turn reports a run status, so the two rows are merged:
 * identity from the old row, run state from the new.
 */
export async function continueChat(orgId: string, from: string, to: string): Promise<boolean> {
  if (from === to || !STRICT_SESSION_ID.test(from) || !STRICT_SESSION_ID.test(to)) return false;
  return transaction(async (client) => {
    const rows = (
      await client.query<{
        session_id: string;
        title: string | null;
        title_generated: boolean;
        preview: string | null;
        search_text: string | null;
        environment: string | null;
        prior_session_ids: unknown;
        prior_session_run_sequences: unknown;
        transcript_projection_version: number | null;
        run_sequence: string;
        principal_id: string | null;
        origin_channel: string;
        origin_label: string | null;
        origin_author: string | null;
        origin_participants: unknown;
        origin_senders: unknown;
        origin_site: string | null;
        draft_key: string | null;
        created_at: Date;
        chat_key: string;
      }>(
        `SELECT session_id, title, title_generated, preview, search_text, environment,
                prior_session_ids, prior_session_run_sequences, transcript_projection_version,
                run_sequence, principal_id, origin_channel, origin_label, origin_author, origin_participants, origin_senders, origin_site, draft_key, created_at,
                ${CHAT_KEY_SQL} AS chat_key
         FROM console_chats WHERE org_id = $1 AND session_id = ANY($2) FOR UPDATE`,
        [orgId, [from, to]]
      )
    ).rows;
    const old = rows.find((row) => row.session_id === from);
    if (old === undefined) return false;
    const oldPriors = priorIds(old.prior_session_ids);
    const projectionVersion = old.transcript_projection_version === TERMINAL_TURN_PROJECTION_VERSION
      ? TERMINAL_TURN_PROJECTION_VERSION
      : null;
    const oldRunSequences = projectionVersion === null
      ? []
      : priorRunSequences(old.prior_session_run_sequences, oldPriors.length);
    if (oldRunSequences === null) return false;
    const oldRunSequence = Number(old.run_sequence);
    if (projectionVersion !== null && (!Number.isSafeInteger(oldRunSequence) || oldRunSequence < -1)) return false;
    const normalized = uniquePriorSessions(to, [...oldPriors, from], projectionVersion === null
      ? [] : [...oldRunSequences, oldRunSequence]);
    if (normalized === null) return false;
    const priors = JSON.stringify(normalized.ids);
    const priorSequences = JSON.stringify(normalized.sequences);
    // The chat keeps its log identity across the rollover.
    const existing = rows.find((row) => row.session_id === to);
    if (existing !== undefined) {
      await client.query(
        `UPDATE console_chats SET
           title = COALESCE(title, $3),
           title_generated = CASE WHEN title IS NULL THEN $9 ELSE title_generated END,
           preview = COALESCE(preview, $4),
           search_text = COALESCE(search_text, $5),
           environment = COALESCE($6, environment),
           prior_session_ids = $7,
           prior_session_run_sequences = $11,
           transcript_projection_version = $12,
           created_at = $8,
           principal_id = COALESCE($10, principal_id),
           origin_channel = $13,
           origin_label = $14,
           origin_author = $15,
           origin_participants = $16::jsonb,
           origin_senders = $20::jsonb || origin_senders,
           origin_site = $19,
           draft_key = COALESCE(draft_key, $17),
           chat_key = $18,
           updated_at = now()
         WHERE org_id = $1 AND session_id = $2`,
        [
          orgId,
          to,
          old.title,
          old.preview,
          old.search_text,
          old.environment,
          priors,
          old.created_at,
          old.title_generated,
          old.principal_id,
          priorSequences,
          projectionVersion,
          old.origin_channel,
          old.origin_label,
          old.origin_author,
          JSON.stringify(participants(old.origin_participants)),
          old.draft_key,
          old.chat_key,
          old.origin_site,
          JSON.stringify(normalizeSenders(old.origin_senders) ?? {})
        ]
      );
      // The fresh session's first turn may already have opened a log under
      // its own key. Those entries belong to this chat.
      const environment = old.environment ?? existing.environment;
      if (environment !== null && existing.chat_key !== old.chat_key) {
        await mergeChatLogs(client, { orgId, environment, fromKey: existing.chat_key, toKey: old.chat_key });
      }
    } else {
      // No run status has been reported for the fresh session yet, so the row
      // says running: the rollover only happens because a turn was just sent,
      // and the runtime's own write lands over this one at its next boundary.
      await client.query(
         `INSERT INTO console_chats
           (org_id, session_id, title, title_generated, preview, search_text, environment,
            prior_session_ids, prior_session_run_sequences, transcript_projection_version,
            principal_id, origin_channel, origin_label, origin_author, origin_participants, origin_senders, origin_site, draft_key,
            run_status, run_sequence, run_status_repaired, transcript_recovery_due_at,
            transcript_recovery_attempts, created_at, updated_at, chat_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $11, $12, $9, $13, $14, $15, $16::jsonb, $20::jsonb, $19, $17,
                 'running', -1, false, now() + interval '90 seconds', 0, $10, now(), $18)`,
        [
          orgId,
          to,
          old.title,
          old.title_generated,
          old.preview,
          old.search_text,
          old.environment,
          priors,
          old.principal_id,
          old.created_at,
          priorSequences,
          projectionVersion,
          old.origin_channel,
          old.origin_label,
          old.origin_author,
          JSON.stringify(participants(old.origin_participants)),
          old.draft_key,
          old.chat_key,
          old.origin_site,
          JSON.stringify(normalizeSenders(old.origin_senders) ?? {})
        ]
      );
    }
    await rebindConsoleChatGoalWithClient(client, { orgId, fromSessionId: from, toSessionId: to });
    await retireLoadedSkillBodies(client, orgId, normalized.ids);
    await client.query("DELETE FROM console_chats WHERE org_id = $1 AND session_id = $2", [orgId, from]);
    // The retired session's answers render under ids qualified with the session
    // they belong to (eve numbers turns per session, so bare ids collide across
    // the rollover), and the ratings follow them. An id qualified already, by
    // an earlier rollover or by a rating left while the chat had no session,
    // is kept as it is; a duplicate that qualification would create yields to
    // the row that is already there.
    await client.query(
      `INSERT INTO console_answer_ratings (org_id, session_id, message_id, rating, rated_at)
       SELECT org_id, $3,
              CASE WHEN message_id LIKE '%/%' THEN message_id ELSE $2 || '/' || message_id END,
              rating, rated_at
       FROM console_answer_ratings WHERE org_id = $1 AND session_id = $2
       ON CONFLICT (org_id, session_id, message_id) DO NOTHING`,
      [orgId, from, to]
    );
    await client.query("DELETE FROM console_answer_ratings WHERE org_id = $1 AND session_id = $2", [orgId, from]);
    return true;
  });
}

function priorIds(stored: unknown): string[] {
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
}

function priorRunSequences(stored: unknown, expectedLength: number): number[] | null {
  if (!Array.isArray(stored) || stored.length !== expectedLength) return null;
  return stored.every((sequence) => Number.isSafeInteger(sequence) && sequence >= -1)
    ? stored as number[]
    : null;
}

/** What a reader thought of an answer: up, down, or nothing said. */
export type AnswerRating = "up" | "down";

/**
 * Records, replaces, or withdraws the rating on one answer. A rating is the
 * reader's, so a second click on the thumb they already chose passes null and
 * removes the row rather than leaving a rating nobody stands behind.
 */
export async function rateAnswer(
  orgId: string,
  sessionId: string,
  messageId: string,
  rating: AnswerRating | null
): Promise<void> {
  if (rating === null) {
    await query("DELETE FROM console_answer_ratings WHERE org_id = $1 AND session_id = $2 AND message_id = $3", [
      orgId,
      sessionId,
      messageId
    ]);
    return;
  }
  await query(
    `INSERT INTO console_answer_ratings (org_id, session_id, message_id, rating, rated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id, session_id, message_id) DO UPDATE SET
       rating = excluded.rating,
       rated_at = now()`,
    [orgId, sessionId, messageId, rating]
  );
}

/** Every rating this org left on one chat, by the id of the answer it is about. */
export async function answerRatings(orgId: string, sessionId: string): Promise<Record<string, AnswerRating>> {
  const rows = await query<{ message_id: string; rating: AnswerRating }>(
    "SELECT message_id, rating FROM console_answer_ratings WHERE org_id = $1 AND session_id = $2",
    [orgId, sessionId]
  );
  return Object.fromEntries(rows.map((row) => [row.message_id, row.rating]));
}

/** Per-channel row counts for one org, as the console's channels pane reports them. */
export interface ChannelActivity {
  /** Outbound deliveries that carry a receipt, by channel name. */
  outbound: Record<string, number>;
  /** Chats this environment indexed for replay in the console. */
  chats: number;
}

export async function channelActivity(orgId: string): Promise<ChannelActivity> {
  const [outbound, chats] = await Promise.all([
    query<{ channel: string; count: string }>(
      `SELECT channel, count(*)::text AS count FROM outbound_receipts WHERE org_id = $1 GROUP BY channel`,
      [orgId]
    ),
    query<{ count: string }>(
      `SELECT count(*)::text AS count FROM console_chats
       WHERE org_id = $1 AND (environment IS NULL OR environment = $2)`,
      [orgId, consoleEnvironment()]
    )
  ]);
  return {
    outbound: countsByChannel(outbound),
    chats: Number(chats[0]?.count ?? "0")
  };
}

function countsByChannel(rows: { channel: string; count: string }[]): Record<string, number> {
  return Object.fromEntries(rows.map((row) => [row.channel, Number(row.count)]));
}

function runStatus(stored: string): ChatRunStatus {
  return stored === "running" || stored === "waiting" || stored === "failed" ? stored : "done";
}

/** Neutralises the wildcards ILIKE would otherwise read in a typed search term. */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * The sidebar's chat list, newest first. A `search` term matches the chat's
 * title or the text of its messages, so a chat nobody titled is still findable
 * by what was said in it. The latest message is matched separately from the rest
 * because a chat recorded before the index kept whole transcripts has only that
 * one until the console next replays it. The term matches literally: a substring
 * is what the search field offers, and a `%` someone typed is a character they
 * meant rather than a pattern.
 *
 * Automation sessions have their own history under the automation that ran
 * them. They remain addressable by their exact session id, but do not compete
 * with person-started chats in this primary list or its search.
 *
 * "Newest" is when the chat last had something said in it. Only a turn and its
 * own sidebar text move `updated_at`, so opening a chat, or repairing the status
 * a chat is shown with, leaves the list in the order the reader last saw it.
 */
export async function listChats(
  orgId: string,
  {
    limit = 100,
    search = null,
    principalId,
    includeLegacyUnowned = false,
    originChannel,
    archived = false
  }: {
    limit?: number;
    search?: string | null;
    principalId?: string;
    includeLegacyUnowned?: boolean;
    originChannel?: ChatOrigin["channel"];
    /** Lists only archived chats instead of only the ones still in the list. */
    archived?: boolean;
  } = {}
): Promise<ConsoleChatSummary[]> {
  const term = search === null || search.trim().length === 0 ? null : `%${escapeLike(search.trim())}%`;
  const rows = await query<ConsoleChatRow>(
    `SELECT session_id, title, preview, created_at, updated_at, run_status, run_sequence, (stop_requested_sequence = run_sequence) AS stop_requested, prior_session_ids, principal_id, origin_channel, origin_label, origin_author, origin_participants, origin_senders, origin_site, draft_key, archived_at FROM console_chats
     WHERE org_id = $1 AND (environment IS NULL OR environment = $2)
       AND (archived_at IS NOT NULL) = $8
       AND NOT EXISTS (
         SELECT 1 FROM automation_definition_runs
          WHERE automation_definition_runs.org_id = console_chats.org_id
            AND automation_definition_runs.session_id = console_chats.session_id
       )
       AND ($4::text IS NULL OR title ILIKE $4 OR preview ILIKE $4 OR search_text ILIKE $4)
       AND ($5::text IS NULL OR principal_id = $5 OR ($6::boolean AND principal_id IS NULL))
       AND ($7::text IS NULL OR origin_channel = $7)
     ORDER BY updated_at DESC, session_id DESC LIMIT $3`,
    [orgId, consoleEnvironment(), limit, term, principalId ?? null, includeLegacyUnowned, originChannel ?? null, archived]
  );
  return rows.map(consoleChatSummary);
}

function consoleChatSummary(row: ConsoleChatRow): ConsoleChatSummary {
  const preview = row.preview === null ? null : row.preview.slice(0, 120);
  const updatedAt = row.updated_at.toISOString();
  return {
    id: row.session_id,
    conversationKey: `console:${row.session_id}`,
    title: row.title,
    status: runStatus(row.run_status),
    runSequence: Number(row.run_sequence),
    stopRequested: row.stop_requested === true,
    createdAt: row.created_at.toISOString(),
    updatedAt,
    messageCount: 0,
    lastMessageAt: preview === null ? null : updatedAt,
    lastMessagePreview: preview,
    priorSessionIds: priorIds(row.prior_session_ids),
    ownerId: row.principal_id,
    origin: normalizeChatOrigin({
      channel: row.origin_channel,
      label: row.origin_label,
      author: row.origin_author,
      participants: participants(row.origin_participants),
      senders: normalizeSenders(row.origin_senders),
      site: row.origin_site
    }),
    ...(typeof row.draft_key === "string" ? { draftKey: row.draft_key } : {}),
    ...(row.archived_at instanceof Date ? { archived: true } : {})
  };
}

function participants(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((participant): participant is string => typeof participant === "string");
}
