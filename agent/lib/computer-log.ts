import { query } from "@puffle/memory";

/**
 * The changelog of session computers in an organization.
 *
 * Each session computer keeps the work from earlier turns of that session:
 * files, installed packages, and browser state. A session-addressed history
 * records what happened to that machine without storing its content.
 *
 * It records what was done and what it was aimed at, never the content: typed
 * text is left out entirely, because a password is typed exactly the way a
 * search is, and this table is not where a credential should end up.
 */
export type ComputerEventKind =
  /** The machine was created for one verified session. */
  | "created"
  /** It was started, which is what a turn or the console pane does to it. */
  | "woke"
  /** It was stopped or paused, once nothing was holding it. */
  | "slept"
  /** The model drove the desktop: a click, a key, a screenshot. */
  | "action"
  /** The machine was unrecoverable and had to be deleted. */
  | "deleted";

export interface ComputerEvent {
  readonly id: string;
  readonly kind: ComputerEventKind;
  /** Short and human: `click 412,318`, `stopped`, `started`. */
  readonly detail: string | null;
  readonly occurredAt: string;
}

/** How much of one computer's history the console reads at a time. */
const PAGE = 50;
/** How long a row is kept, after which the machine's own disk is the record. */
const RETENTION_DAYS = 30;
/** Detail is a label, not a payload, and a long one is a sign of content. */
const DETAIL_LIMIT = 120;

/**
 * Appends one event to an organization's session-computer history.
 *
 * A history that fails a turn is worse than a gap in the history, so a caller
 * gets no error: the machine still did the thing, and the turn should still
 * finish. Old rows are dropped on the way past, which keeps the table bounded
 * without a sweeper.
 */
export async function recordComputerEvent(
  orgId: string,
  event: { readonly kind: ComputerEventKind; readonly detail?: string; readonly sessionId?: string }
): Promise<void> {
  const detail = event.detail === undefined ? null : event.detail.slice(0, DETAIL_LIMIT);
  const sessionId = event.sessionId === undefined || event.sessionId.length === 0 ? null : event.sessionId;
  try {
    await query(
      `INSERT INTO computer_events (org_id, session_id, kind, detail) VALUES ($1, $2, $3, $4)`,
      [orgId, sessionId, event.kind, detail]
    );
    await query(
      `DELETE FROM computer_events
       WHERE org_id = $1 AND occurred_at < now() - ($2 || ' days')::interval`,
      [orgId, String(RETENTION_DAYS)]
    );
  } catch {
    return;
  }
}

/** Legacy organization-wide computer history, newest first. */
export async function computerHistory(orgId: string, limit = PAGE): Promise<ComputerEvent[]> {
  const rows = await query<{ id: string; kind: string; detail: string | null; occurred_at: Date }>(
    `SELECT id::text AS id, kind, detail, occurred_at FROM computer_events
     WHERE org_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT $2`,
    [orgId, Math.min(Math.max(limit, 1), PAGE)]
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind as ComputerEventKind,
    detail: row.detail,
    occurredAt: new Date(row.occurred_at).toISOString()
  }));
}

/** Session computers never show the organization's legacy or other-session history. */
export async function computerHistoryForSession(
  orgId: string,
  sessionId: string,
  limit = PAGE
): Promise<ComputerEvent[]> {
  const rows = await query<{ id: string; kind: string; detail: string | null; occurred_at: Date }>(
    `SELECT id::text AS id, kind, detail, occurred_at FROM computer_events
     WHERE org_id = $1 AND session_id = $2 ORDER BY occurred_at DESC, id DESC LIMIT $3`,
    [orgId, sessionId, Math.min(Math.max(limit, 1), PAGE)]
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind as ComputerEventKind,
    detail: row.detail,
    occurredAt: new Date(row.occurred_at).toISOString()
  }));
}
