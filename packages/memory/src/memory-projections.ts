import { query, transaction } from "./db";

export type MemoryProjectionStatus =
  | "written"
  | "intentional_empty"
  | "retryable_failed"
  | "terminal_failed";

export interface MemoryProjectionTurn {
  orgId: string;
  sessionId: string;
  turnId: string;
  sequence: number;
  eventAt: Date;
  transcriptPath: string | null;
  status: MemoryProjectionStatus;
  attemptCount: number;
  lastErrorCode: string | null;
  projectedAt: Date | null;
  updatedAt: Date;
}

export interface MemoryProjectionInput {
  orgId: string;
  sessionId: string;
  turnId: string;
  sequence: number;
  eventAt: Date;
}

export interface MemoryProjectionHealth {
  written: number;
  intentionalEmpty: number;
  retryableFailed: number;
  terminalFailed: number;
}

interface ProjectionRow {
  org_id: string;
  session_id: string;
  turn_id: string;
  sequence: string | number;
  event_at: Date;
  transcript_path: string | null;
  status: MemoryProjectionStatus;
  attempt_count: number;
  last_error_code: string | null;
  projected_at: Date | null;
  updated_at: Date;
}

function requiredId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) throw new Error(`invalid ${label}`);
  return trimmed;
}

function safeSequence(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("sequence must be a non-negative safe integer");
  return value;
}

function validDate(value: Date, label: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new Error(`invalid ${label}`);
  return value;
}

function safeErrorCode(value: string): string {
  const trimmed = value.trim();
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(trimmed)) throw new Error("invalid error code");
  return trimmed;
}

function normalized(input: MemoryProjectionInput): MemoryProjectionInput {
  return {
    orgId: requiredId(input.orgId, "org id"),
    sessionId: requiredId(input.sessionId, "session id"),
    turnId: requiredId(input.turnId, "turn id"),
    sequence: safeSequence(input.sequence),
    eventAt: validDate(input.eventAt, "event time")
  };
}

function projectionFromRow(row: ProjectionRow): MemoryProjectionTurn {
  return {
    orgId: row.org_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    sequence: Number(row.sequence),
    eventAt: row.event_at,
    transcriptPath: row.transcript_path,
    status: row.status,
    attemptCount: row.attempt_count,
    lastErrorCode: row.last_error_code,
    projectedAt: row.projected_at,
    updatedAt: row.updated_at
  };
}

function sameProjection(existing: ProjectionRow, input: MemoryProjectionInput): boolean {
  return Number(existing.sequence) === input.sequence
    && existing.event_at.getTime() === input.eventAt.getTime();
}

/**
 * Commits the source transcript and the projection record in one tenant
 * transaction. The callback may write only through
 * memory APIs, whose queries join this ambient transaction.
 */
export async function commitMemoryProjection(
  rawInput: MemoryProjectionInput,
  writeTranscript: () => Promise<string | null>
): Promise<MemoryProjectionTurn> {
  const input = normalized(rawInput);
  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `memory-projection:${input.orgId}:${input.sessionId}:${input.turnId}`
    ]);
    const existing = (await client.query<ProjectionRow>(
      `SELECT * FROM memory_projection_turns
        WHERE org_id=$1 AND session_id=$2 AND turn_id=$3
        FOR UPDATE`,
      [input.orgId, input.sessionId, input.turnId]
    )).rows[0];
    if (existing && (existing.status === "written" || existing.status === "intentional_empty")) {
      if (!sameProjection(existing, input)) throw new Error("projection replay metadata mismatch");
      return projectionFromRow(existing);
    }

    const transcriptPath = await writeTranscript();
    const status: MemoryProjectionStatus = transcriptPath === null ? "intentional_empty" : "written";
    const projected = (await client.query<ProjectionRow>(
      `INSERT INTO memory_projection_turns
         (org_id,session_id,turn_id,sequence,event_at,transcript_path,status,attempt_count,last_error_code,projected_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,1,NULL,now(),now())
       ON CONFLICT (org_id,session_id,turn_id) DO UPDATE SET
         sequence=EXCLUDED.sequence,event_at=EXCLUDED.event_at,
         transcript_path=EXCLUDED.transcript_path,status=EXCLUDED.status,
         attempt_count=memory_projection_turns.attempt_count+1,last_error_code=NULL,
         projected_at=now(),updated_at=now()
       RETURNING *`,
      [input.orgId, input.sessionId, input.turnId, input.sequence, input.eventAt, transcriptPath, status]
    )).rows[0]!;

    return projectionFromRow(projected);
  });
}

export async function recordMemoryProjectionFailure(input: MemoryProjectionInput & {
  status: "retryable_failed" | "terminal_failed";
  errorCode: string;
}): Promise<MemoryProjectionTurn | null> {
  const base = normalized(input);
  const rows = await query<ProjectionRow>(
    `INSERT INTO memory_projection_turns
       (org_id,session_id,turn_id,sequence,event_at,status,attempt_count,last_error_code,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,1,$7,now())
     ON CONFLICT (org_id,session_id,turn_id) DO UPDATE SET
       status=EXCLUDED.status,attempt_count=memory_projection_turns.attempt_count+1,
       last_error_code=EXCLUDED.last_error_code,updated_at=now()
     WHERE memory_projection_turns.status IN ('retryable_failed','terminal_failed')
     RETURNING *`,
    [base.orgId, base.sessionId, base.turnId, base.sequence, base.eventAt, input.status, safeErrorCode(input.errorCode)]
  );
  return rows[0] ? projectionFromRow(rows[0]) : null;
}

export async function getMemoryProjectionTurn(
  orgId: string,
  sessionId: string,
  turnId: string
): Promise<MemoryProjectionTurn | null> {
  const rows = await query<ProjectionRow>(
    "SELECT * FROM memory_projection_turns WHERE org_id=$1 AND session_id=$2 AND turn_id=$3",
    [requiredId(orgId, "org id"), requiredId(sessionId, "session id"), requiredId(turnId, "turn id")]
  );
  return rows[0] ? projectionFromRow(rows[0]) : null;
}

export async function listMemoryProjectionTurns(orgId: string, sessionId: string): Promise<MemoryProjectionTurn[]> {
  const rows = await query<ProjectionRow>(
    "SELECT * FROM memory_projection_turns WHERE org_id=$1 AND session_id=$2 ORDER BY sequence,turn_id",
    [requiredId(orgId, "org id"), requiredId(sessionId, "session id")]
  );
  return rows.map(projectionFromRow);
}

export async function getMemoryProjectionHealth(orgId: string): Promise<MemoryProjectionHealth> {
  const safeOrgId = requiredId(orgId, "org id");
  const projection = (await query<{
    written: string;
    intentional_empty: string;
    retryable_failed: string;
    terminal_failed: string;
  }>(
    `SELECT
       count(*) FILTER (WHERE status='written') AS written,
       count(*) FILTER (WHERE status='intentional_empty') AS intentional_empty,
       count(*) FILTER (WHERE status='retryable_failed') AS retryable_failed,
       count(*) FILTER (WHERE status='terminal_failed') AS terminal_failed
     FROM memory_projection_turns WHERE org_id=$1`,
    [safeOrgId]
  ))[0]!;
  return {
    written: Number(projection.written),
    intentionalEmpty: Number(projection.intentional_empty),
    retryableFailed: Number(projection.retryable_failed),
    terminalFailed: Number(projection.terminal_failed)
  };
}
