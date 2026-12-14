import type { QueryResultRow } from "pg";
import { query, transaction } from "./db";

export type ConsoleChatGoalLifecycleEventStatus = "pending" | "processing" | "processed";

export interface ConsoleChatGoalLifecycleEvent {
  orgId: string;
  eveEventId: string;
  sessionId: string;
  sequence: number | null;
  position: number;
  type: string;
  payload: unknown;
  status: ConsoleChatGoalLifecycleEventStatus;
  attempts: number;
}

interface EventRow extends QueryResultRow {
  org_id: string;
  eve_event_id: string;
  session_id: string;
  event_sequence: string | null;
  event_position: string;
  event_type: string;
  payload: unknown;
  status: ConsoleChatGoalLifecycleEventStatus;
  attempts: number;
}

function required(value: string, label: string): string {
  if (!value || value.length > 500 || /[\0\r\n]/u.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function sequence(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("sequence is invalid");
  return value;
}

function fromRow(row: EventRow): ConsoleChatGoalLifecycleEvent {
  return {
    orgId: row.org_id,
    eveEventId: row.eve_event_id,
    sessionId: row.session_id,
    sequence: row.event_sequence === null ? null : Number(row.event_sequence),
    position: Number(row.event_position),
    type: row.event_type,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts
  };
}

/** Idempotently persists a lifecycle observation before its Eve hook returns. */
export async function enqueueConsoleChatGoalLifecycleEvent(input: {
  orgId: string;
  eveEventId: string;
  sessionId: string;
  sequence?: number | null;
  type: string;
  payload: unknown;
}): Promise<boolean> {
  const orgId = required(input.orgId, "orgId");
  const eventId = required(input.eveEventId, "eveEventId");
  const sessionId = required(input.sessionId, "sessionId");
  return transaction(async client => {
    const duplicate = await client.query(`SELECT 1 FROM console_chat_goal_lifecycle_events WHERE org_id = $1 AND eve_event_id = $2`, [orgId, eventId]);
    if (duplicate.rowCount) return false;
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${orgId}:${sessionId}`]);
    const inserted = await client.query(
      `INSERT INTO console_chat_goal_lifecycle_events
         (org_id, eve_event_id, session_id, event_sequence, event_position, event_type, payload)
       SELECT $1, $2, $3, $4, COALESCE(max(event_position), 0) + 1, $5, $6::jsonb
         FROM console_chat_goal_lifecycle_events WHERE org_id = $1 AND session_id = $3
       ON CONFLICT (org_id, eve_event_id) DO NOTHING`,
      [orgId, eventId, sessionId, sequence(input.sequence), required(input.type, "type"), JSON.stringify(input.payload)]
    );
    return inserted.rowCount === 1;
  });
}

/** Leases ordered work; a session cannot overtake an earlier unprocessed sequence. */
export async function leaseConsoleChatGoalLifecycleEvents(limit = 32, leaseSeconds = 60): Promise<ConsoleChatGoalLifecycleEvent[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("limit is invalid");
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3_600) throw new Error("leaseSeconds is invalid");
  return transaction(async client => {
    const rows = await client.query<EventRow>(
      `WITH candidates AS (
         SELECT event.org_id, event.eve_event_id
           FROM console_chat_goal_lifecycle_events AS event
          WHERE (event.status = 'pending' OR (event.status = 'processing' AND event.lease_until <= clock_timestamp()))
            AND NOT EXISTS (
              SELECT 1 FROM console_chat_goal_lifecycle_events AS earlier
               WHERE earlier.org_id = event.org_id AND earlier.session_id = event.session_id
                 AND earlier.status <> 'processed'
                 AND earlier.event_position < event.event_position
            )
          ORDER BY event.created_at, event.eve_event_id
          FOR UPDATE SKIP LOCKED
          LIMIT $1
       )
       UPDATE console_chat_goal_lifecycle_events AS event
          SET status = 'processing', attempts = attempts + 1,
              lease_until = clock_timestamp() + ($2 * interval '1 second'), updated_at = clock_timestamp()
         FROM candidates
        WHERE event.org_id = candidates.org_id AND event.eve_event_id = candidates.eve_event_id
      RETURNING event.*`,
      [limit, leaseSeconds]
    );
    return rows.rows.map(fromRow);
  });
}

export async function finishConsoleChatGoalLifecycleEvent(input: { orgId: string; eveEventId: string }): Promise<boolean> {
  const result = await query(
    `UPDATE console_chat_goal_lifecycle_events
        SET status = 'processed', lease_until = NULL, processed_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE org_id = $1 AND eve_event_id = $2 AND status = 'processing' RETURNING eve_event_id`,
    [required(input.orgId, "orgId"), required(input.eveEventId, "eveEventId")]
  );
  return result.length === 1;
}
