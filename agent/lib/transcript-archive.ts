import {
  commitMemoryProjection,
  getMemoryProjectionTurn,
  recordMemoryProjectionFailure,
  withActiveTenant,
  withTenant
} from "@puffle/memory";
import { memoryFor } from "./memory.ts";
import { logMemoryProjectionEvent } from "./memory-projection-observability.ts";
import { isGoalDispatchMarker } from "./goal-dispatch-marker.ts";

/**
 * Projects finished turns into the org's searchable transcript documents.
 *
 * eve's event stream is the record; this is the index over it. It is separate
 * from the summariser on purpose: the summariser decides what a session meant
 * and writes a handful of lines, while this keeps the words themselves
 * findable, so "what did we actually say about pricing in june" has an answer
 * that is not a paraphrase.
 *
 * Buffering is per turn rather than per session. The completed event's hook is
 * awaited, so Eve owns retry. Writes carry the turn id, which makes replay a
 * no-op rather than a duplicate paragraph. A completion observed without its
 * preceding message events is refused instead of being misclassified as empty.
 */

interface PendingTurn {
  lines: { role: "user" | "assistant"; text: string }[];
}

interface TurnBuffer {
  orgId?: string;
  lines: Map<string, PendingTurn>;
  observedTurns: Set<string>;
}

const MAX_TRACKED_SESSIONS = 512;
const MAX_TURN_CHARS = 8000;
const CONTINUATION_TURN_ID = /^turn_\d+$/;

const sessions = new Map<string, TurnBuffer>();

function bufferFor(sessionId: string): TurnBuffer {
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  const buffer: TurnBuffer = { lines: new Map(), observedTurns: new Set() };
  sessions.set(sessionId, buffer);
  // Bound the map of sessions, but never drop one that still holds unwritten
  // turns: those are the only copy until the archive write succeeds.
  while (sessions.size > MAX_TRACKED_SESSIONS) {
    let evicted = false;
    for (const [id, candidate] of sessions) {
      if (candidate.lines.size > 0) continue;
      sessions.delete(id);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
  return buffer;
}

export function rememberArchiveScope(sessionId: string, orgId: string): void {
  bufferFor(sessionId).orgId = orgId;
}

export function recordArchiveLine(
  sessionId: string,
  turnId: string,
  role: "user" | "assistant",
  text: string
): void {
  if (!turnId) return;
  const buffer = bufferFor(sessionId);
  buffer.observedTurns.add(turnId);
  if (role === "user" && isGoalDispatchMarker(text)) return;
  const trimmed = text.trim();
  if (!trimmed) return;
  const existing = buffer.lines.get(turnId);
  const turn: PendingTurn = existing ?? { lines: [] };
  turn.lines.push({ role, text: trimmed.slice(0, MAX_TURN_CHARS) });
  buffer.lines.set(turnId, turn);
  // A turn stays buffered until the awaited archive write succeeds.
}

/** Drops the in-flight line buffer after the awaited lifecycle has settled. */
export function forgetArchive(sessionId: string): void {
  sessions.delete(sessionId);
}

/**
 * Serialises a session's archive writes so a replay and a live completion do
 * not race over the same transcript document.
 */
const writes = new Map<string, Promise<unknown>>();

function withSessionWrites<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
  const previous = writes.get(sessionId) ?? Promise.resolve();
  const running = previous.then(write, write);
  const settled: Promise<void> = running.then(
    () => {
      if (writes.get(sessionId) === settled) writes.delete(sessionId);
    },
    () => {
      if (writes.get(sessionId) === settled) writes.delete(sessionId);
    }
  );
  writes.set(sessionId, settled);
  return running;
}

export interface ArchiveOutcome {
  status: "written" | "intentional_empty" | "skipped";
  path?: string;
  reason?: string;
}

export interface ArchiveTurnOptions {
  sequence: number;
  eventAt: Date;
}

/**
 * Writes the finished turn, and any earlier turn whose write did not land.
 *
 * A turn stays buffered until the database has it, so a transient failure
 * postpones the projection rather than losing the conversation. Failures are
 * still swallowed: the reply they describe was sent long ago.
 */
export async function archiveTurn(
  sessionId: string,
  turnId: string,
  options: ArchiveTurnOptions
): Promise<ArchiveOutcome> {
  const buffer = sessions.get(sessionId);
  const turn = buffer?.lines.get(turnId);
  if (!buffer) return { status: "skipped", reason: "session carried no verified org" };
  const orgId = buffer.orgId;
  if (orgId === undefined) return { status: "skipped", reason: "session carried no verified org" };

  return withSessionWrites(sessionId, async () => {
    if (!buffer.observedTurns.has(turnId)) {
      const existing = await withActiveTenant(orgId, (tenant) => withTenant(tenant, () =>
        getMemoryProjectionTurn(orgId, sessionId, turnId)
      ));
      if (existing?.status === "written") return { status: "written", path: existing.transcriptPath ?? undefined };
      if (existing?.status === "intentional_empty") return { status: "intentional_empty" };
      // Continuation turns arrive without a turn.started, so a wave that
      // carried no archive lines leaves nothing observed: that is an empty
      // turn, not a lost replay. A retryable deferral has no repair path here
      // and would stall the projection status permanently.
      if (!CONTINUATION_TURN_ID.test(turnId)) throw new Error("completed turn source was not replayed");
    }
    logMemoryProjectionEvent("attempted", { orgId });
    const projected = await withActiveTenant(orgId, (tenant) => withTenant(tenant, async () => {
      try {
        return await commitMemoryProjection({
          orgId,
          sessionId,
          turnId,
          sequence: options.sequence,
          eventAt: options.eventAt
        }, async () => {
          if (!turn || turn.lines.length === 0) return null;
          return memoryFor(orgId).recordTurn(sessionId, {
            turnId,
            lines: turn.lines
          });
        });
      } catch (error) {
        await recordMemoryProjectionFailure({
          orgId,
          sessionId,
          turnId,
          sequence: options.sequence,
          eventAt: options.eventAt,
          status: "retryable_failed",
          errorCode: "projection_failed"
        }).catch(() => null);
        logMemoryProjectionEvent("retryable_failed", { orgId });
        throw error;
      }
    }));
    if (projected === null) throw new Error(`no active tenant named ${orgId}`);
    buffer.lines.delete(turnId);
    buffer.observedTurns.delete(turnId);
    if (projected.status === "written") logMemoryProjectionEvent("written", { orgId });
    return projected.status === "intentional_empty"
      ? { status: "intentional_empty" }
      : { status: "written", path: projected.transcriptPath ?? undefined };
  });
}
