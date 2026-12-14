import {
  appendChatLogLateEndings,
  TERMINAL_TURN_PAYLOAD_SCHEMA,
  TERMINAL_TURN_PROJECTION_VERSION,
  type TerminalTurnPayload,
  type TerminalTurnState,
  type TerminalTurnWrite,
  type TerminalTurnWriteOutcome,
  withActiveTenant,
  withTenant,
  writeTerminalTranscriptTurn,
  writeActiveTranscriptTurn,
  type ActiveTurnWrite,
  type ActiveTurnWriteOutcome,
  type StoredActiveTurn,
  readActiveTranscriptTurn,
  type ChatLogLateEnding
} from "@puffle/memory";
import { connectionActionDisplay, connectionFailureDisplay, connectionRecoveryDisplays } from "./connection-card-display.ts";
import { stripModelCitationTokens } from "./model-citation-marks.ts";
import { createHash } from "node:crypto";
import { isGoalDispatchMarker } from "./goal-dispatch-marker.ts";
import { isRuntimeAuthoredMessage } from "./message-provenance.ts";
import { isMemberStopFailureData } from "./turn-stop.ts";
import { setTimeout as delay } from "node:timers/promises";
import { webSearchSources } from "./web-search-sources.ts";
import { parseAutomationDefinitionResult } from "./automation-message.ts";
import { readAgentCreationReceipt } from "./agent-creation-receipt-display.ts";
import { secretRequestDisplay } from "./secret-request-display.ts";
import { browserActivityText } from "./browser-activity.ts";
import { redactPrompt } from "./posthog-prompt-redaction.ts";
import { executorActivity, recordedToolResult, toolActivityInput } from "./tool-activity.ts";
import { JOB_ID_PATTERN } from "./bash-command.ts";
import { captureChatTrace } from "./chat-trace.ts";
import { advanceTurnWait, affectsTurnWait, endsTurnWait, storedTurnWait } from "./turn-waits.ts";
import type { SessionEventScope } from "./posthog-events.ts";

export interface ProjectionEvent {
  readonly type: string;
  readonly data?: unknown;
  readonly meta?: { readonly at?: string; readonly id?: string; readonly deliveryIds?: readonly string[] };
}

type ProjectionWriter = (input: TerminalTurnWrite) => Promise<TerminalTurnWriteOutcome>;
type LateEndingWriter = (input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly endings: readonly ChatLogLateEnding[];
}) => Promise<void>;

/** A writer that answers nothing is taken as written, which older callers and test doubles rely on. */
type ProgressWriter = (input: ActiveTurnWrite) => Promise<ActiveTurnWriteOutcome | void>;
type ProgressReader = (input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly turnId: string;
}) => Promise<StoredActiveTurn | null>;

interface OrderedArtifact {
  readonly order: number;
  readonly value: Record<string, unknown>;
}

interface PendingTurn {
  readonly turnId: string;
  sequence: number;
  readonly artifacts: Map<string, OrderedArtifact>;
  nextOrder: number;
  sourceStartIndex: number | null;
  terminalAt: Date | null;
  state?: TerminalTurnState;
  progressRevision?: number;
  /** The saved revision this process last read or wrote. A newer saved one means another process continued the turn. */
  syncedRevision?: number;
  /**
   * Events recorded here since the last save. Joining saved progress replays
   * them over it, so a tool result lands on the request another process saved
   * instead of replacing it with a result that has lost its request.
   */
  unsaved?: ProjectionEvent[];
  /** Too many unsaved events to keep. A join then lays this process's artifacts over the saved ones as they are. */
  unsavedOverflow?: boolean;
  /**
   * Artifact keys in the progress this process last saved or joined. One of
   * these missing from a newer saved copy was removed by another process, for
   * example narration a final report replaced, so a join never restores it.
   */
  savedKeys?: Set<string>;
  /**
   * This process did not see the turn start and has not yet joined its saved
   * progress. Its first save does that in the save's own transaction. Until
   * then the turn holds only what this process saw and is never written as is.
   */
  detached?: boolean;
}

interface SessionBuffer {
  /** Trusted member intent, supplied only by canonical transcript reconciliation. */
  stopRequestedSequence?: number;
  telemetrySession?: SessionEventScope;
  orgId?: string;
  environment?: string;
  activeTurnId?: string;
  readonly turns: Map<string, PendingTurn>;
  readonly settledTurnIds: Set<string>;
  /** When each settled turn ended, so a failure stamped before that is not shown as a later one. */
  settledEndedAt?: Map<string, Date>;
  /**
   * Input answered after its turn's row was already terminal. Eve ends a chat
   * turn as soon as it asks, so the answer arrives against a settled turn and
   * the immutable row cannot take it; the next turn Eve starts carries it.
   */
  readonly carriedResolutions: Map<string, Record<string, unknown>>;
  /** Turns another process started that have no saved progress, so they are not read again. */
  unsavedTurnIds?: Set<string>;
  /** Second endings a replay ignored, reported by the repair route. */
  ignoredEndings?: IgnoredTurnEnding[];
}

export interface IgnoredTurnEnding {
  readonly turnId: string;
  readonly turnSequence: number;
  readonly kept: TerminalTurnState;
  readonly ignored: TerminalTurnState;
  /** When the losing ending happened, from its event. */
  readonly at: string | null;
  /** The losing ending's sanitized terminal artifact, when it has one. */
  readonly terminal?: Record<string, unknown>;
}

const MAX_CARRIED_RESOLUTIONS = 64;
const RESOLUTION_EVENTS = new Set(["input.resolved", "approval.settled"]);

const MAX_TRACKED_SESSIONS = 512;
const MAX_TRACKED_TURNS_PER_SESSION = 64;
const DEFAULT_DRAIN_DELAYS_MS = [250, 1_000, 5_000] as const;
const MAX_UNSAVED_TURN_EVENTS = 2_000;
const TERMINAL_TURN_EVENTS = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);

/**
 * Compacts post-recording Eve events into one terminal renderer-neutral row.
 * Unfinished display progress goes only to the chat log. Failed writes stay
 * buffered while this bounded accelerator has room; canonical reconciliation repairs any buffer
 * evicted during a prolonged outage.
 */
export class TerminalTurnProjectionBuffer {
  private readonly sessions = new Map<string, SessionBuffer>();
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(
    private readonly write: ProjectionWriter,
    private readonly maxTrackedSessions = MAX_TRACKED_SESSIONS,
    private readonly writeLateEnding: LateEndingWriter = appendLateEndingsForActiveTenant,
    private readonly writeProgress?: ProgressWriter,
    private readonly readProgress?: ProgressReader
  ) {}

  rememberScope(sessionId: string, orgId: string, environment: string, telemetrySession?: SessionEventScope): void {
    const session = this.bufferFor(sessionId);
    session.orgId = orgId;
    session.environment = environment;
    // Keep identity only, rather than retaining the hook's entire session object.
    session.telemetrySession = telemetrySession === undefined ? undefined : {
      id: telemetrySession.id, parent: telemetrySession.parent, auth: telemetrySession.auth
    };
  }

  /** False means this process cannot project the event from a complete turn. */
  record(sessionId: string, event: ProjectionEvent): boolean {
    const data = recordOf(event.data);
    const turnId = eventTurnId(data);
    if (event.type === "turn.failed" && turnId !== undefined && !isMemberStopFailure(data)) {
      const existing = this.sessions.get(sessionId);
      const pending = existing?.turns.get(turnId);
      const settled = existing?.settledTurnIds.has(turnId) === true;
      if (existing !== undefined && (settled || (pending?.state !== undefined && pending.state !== "failed"))) {
        const failedAt = dateOrNull(event.meta?.at);
        const endedAt = settled ? existing.settledEndedAt?.get(turnId) ?? null : pending?.terminalAt ?? null;
        if (failedAt === null || endedAt === null || failedAt >= endedAt) {
          // The turn already ended and its row never changes; the failure is
          // appended to the chat log as a later ending beside it.
          this.scheduleLateEnding(sessionId, existing, turnId, data, event);
          return true;
        }
        // The failure happened first. A turn still buffered lets the reducer
        // keep it as the earlier ending; a written turn waits for repair,
        // which keeps the earlier ending too.
        if (settled) return true;
      }
    }
    if (event.type === "session.failed") {
      if (!this.sessions.has(sessionId)) return false;
    } else if (turnId === undefined) {
      return false;
    } else if (
      event.type !== "turn.started" && !RESOLUTION_EVENTS.has(event.type)
      && text(data?.turnId) !== ""
      && !this.sessions.get(sessionId)?.turns.has(turnId)
    ) {
      // This process did not see the turn start (it began elsewhere, or the
      // buffer was evicted): the terminal row is immutable, so one holding only
      // the tail of the turn would drop the user's message and earlier work and
      // block the canonical rebuild that has all of it. Resolutions of a turn
      // this process never saw still pass: they are carried to the next turn.
      // Post-completion events carry turnId "" instead of a real turn id (eve
      // emits them for continuation work after a turn settles, e.g. the reply
      // after an answered input request). They never have a turn.started, so
      // admitting only turns this process opened would drop them every time.
      const known = this.sessions.get(sessionId);
      if (known?.settledTurnIds.has(turnId) === true) return true;
      // With saved progress to join, the turn is continued here: its events
      // are kept apart until the next save joins them to what was saved. That
      // adds no read in front of this event.
      if (this.readProgress === undefined || this.writeProgress === undefined || text(data?.turnId) === ""
        || known?.unsavedTurnIds?.has(turnId) === true) return false;
      const session = this.bufferFor(sessionId);
      this.reduce(sessionId, session, event);
      const joined = session.turns.get(turnId);
      if (joined === undefined) return false;
      joined.detached = true;
      // A session failure names no turn and ends the active one, so the
      // turn this process continues must be the active one.
      if (joined.state === undefined) session.activeTurnId = turnId;
      return true;
    }
    this.reduce(sessionId, this.bufferFor(sessionId), event);
    return true;
  }

  /** Applies an event and keeps it until the turn it changed is next saved. */
  private reduce(sessionId: string, session: SessionBuffer, event: ProjectionEvent): void {
    const activeBefore = session.activeTurnId;
    reduceProjectionEvent(session, event, null, "evict-oldest", "immediate", (turn) => this.scheduleTerminalWrite(sessionId, turn));
    // Streaming text is superseded by the completed message, so its deltas are not kept.
    if (event.type === "message.appended") return;
    const turnId = eventTurnId(recordOf(event.data)) ?? activeBefore;
    const turn = turnId === undefined ? undefined : session.turns.get(turnId);
    if (turn === undefined) return;
    const unsaved = turn.unsaved ??= [];
    if (unsaved.length < MAX_UNSAVED_TURN_EVENTS) unsaved.push(event);
    else turn.unsavedOverflow = true;
  }

  async flush(sessionId: string): Promise<{ pending: number }> {
    const running = this.writes.get(sessionId);
    if (running !== undefined) await running;
    await this.withSessionWrites(sessionId, async () => {
      const session = this.sessions.get(sessionId);
      if (session === undefined) return;
      // oxlint-disable-next-line unicorn/no-useless-spread -- writeTurn mutates the map between awaits
      for (const turn of [...session.turns.values()]) {
        if (turn.state !== undefined) await this.writeTurn(sessionId, session, turn);
        else if (this.writeProgress !== undefined && session.orgId !== undefined && session.environment !== undefined
          && (turn.progressRevision ?? 0) > (turn.syncedRevision ?? 0)) {
          try {
            await this.saveProgress(sessionId, session, session.orgId, session.environment, turn);
          } catch (cause) {
            // Eve already recorded the event. A display write must not replay a tool or model call.
            console.warn("active turn progress write deferred", { cause: cause instanceof Error ? cause.name : "unknown" });
          }
        }
      }
    });
    return { pending: this.pending(sessionId) };
  }

  async drain(
    sessionId: string,
    delaysMs: readonly number[] = DEFAULT_DRAIN_DELAYS_MS
  ): Promise<{ pending: number }> {
    let result = await this.flush(sessionId);
    for (const pauseMs of delaysMs) {
      if (result.pending === 0) break;
      await delay(pauseMs, undefined, { ref: false });
      result = await this.flush(sessionId);
    }
    return result;
  }

  /**
   * Saves the turn's progress only on top of the revision this process last
   * saw. When another process saved a newer one, the save's own transaction
   * hands that progress over: it becomes the base, this process's unsaved
   * changes are applied over it, and the result is saved. A turn this process
   * did not see start is never created here, only joined.
   */
  private async saveProgress(sessionId: string, session: SessionBuffer, orgId: string, environment: string, turn: PendingTurn): Promise<void> {
    let revision = turn.progressRevision ?? 0;
    let included = turn.unsaved?.length ?? 0;
    let keys = new Set<string>();
    const progress = () => {
      keys = new Set([...turn.artifacts].filter(([, artifact]) => artifact.value.partial !== true).map(([key]) => key));
      const payload = payloadFor(turn);
      return { ...payload, progressRevision: turn.progressRevision ?? 0,
        artifacts: payload.artifacts.filter(artifact => artifact.partial !== true) };
    };
    const outcome = await this.writeProgress!({ orgId, environment,
      chatSessionId: sessionId, turnId: turn.turnId, turnSequence: turn.sequence,
      baseRevision: turn.syncedRevision ?? 0,
      ...(turn.detached === true ? { requireSaved: true } : {}),
      payload: progress(),
      merge: (saved, savedRevision) => {
        mergeSavedProgress(session, turn, saved, savedRevision);
        revision = turn.progressRevision ?? revision;
        included = turn.unsaved?.length ?? 0;
        return progress();
      } });
    if (outcome !== undefined && outcome.status === "missing") {
      this.leaveToRebuild(session, turn);
      return;
    }
    if (outcome !== undefined && outcome.status === "stale") {
      // A writer without an in-transaction merge: take the saved progress now and save on the next flush.
      mergeSavedProgress(session, turn, outcome.payload, outcome.storedRevision);
      return;
    }
    if (outcome === undefined || outcome.status === "written" || outcome.status === "merged") {
      turn.syncedRevision = revision;
      turn.savedKeys = keys;
      // Events recorded while the save was in flight are not in it, so they stay.
      turn.unsaved?.splice(0, included);
      if ((turn.unsaved?.length ?? 0) === 0) turn.unsavedOverflow = false;
    }
  }

  /** A turn another process started that has no saved progress is rebuilt from the source stream instead. */
  private leaveToRebuild(session: SessionBuffer, turn: PendingTurn): void {
    session.turns.delete(turn.turnId);
    if (session.activeTurnId === turn.turnId) session.activeTurnId = undefined;
    const unsaved = session.unsavedTurnIds ??= new Set();
    unsaved.add(turn.turnId);
    while (unsaved.size > MAX_TRACKED_TURNS_PER_SESSION) unsaved.delete(unsaved.values().next().value!);
    console.warn("turn started in another process has no saved progress");
  }

  /** Whether this turn was left to the source stream rebuild because nothing was saved for it. */
  withoutSavedProgress(sessionId: string, turnId: string): boolean {
    return this.sessions.get(sessionId)?.unsavedTurnIds?.has(turnId) === true;
  }

  pending(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return 0;
    return [...session.turns.values()].filter((turn) => turn.state !== undefined).length;
  }

  openTurns(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return 0;
    return [...session.turns.values()].filter((turn) => turn.state === undefined).length;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private bufferFor(sessionId: string): SessionBuffer {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const created: SessionBuffer = { turns: new Map(), settledTurnIds: new Set(), carriedResolutions: new Map() };
    this.sessions.set(sessionId, created);
    this.enforceSessionCap(sessionId);
    return created;
  }

  private enforceSessionCap(protectedSessionId?: string): void {
    while (this.sessions.size > this.maxTrackedSessions) {
      const candidate = [...this.sessions.entries()].find(([candidateId]) =>
        candidateId !== protectedSessionId && !this.writes.has(candidateId)
      );
      if (candidate === undefined) return;
      const [candidateId, buffer] = candidate;
      const pending = [...buffer.turns.values()].filter((turn) => turn.state !== undefined).length;
      const open = buffer.turns.size - pending;
      this.sessions.delete(candidateId);
      console.warn("terminal turn projection accelerator buffer evicted", { pending, open });
    }
  }

  private scheduleLateEnding(
    sessionId: string,
    session: SessionBuffer,
    turnId: string,
    data: Record<string, unknown> | undefined,
    event: ProjectionEvent
  ): void {
    const { orgId, environment } = session;
    if (orgId === undefined || environment === undefined) return;
    const message = displayFailureMessage(data);
    const ending: ChatLogLateEnding = {
      sourceSessionId: sessionId,
      turnId,
      turnSequence: nonnegativeInteger(data?.sequence) ?? null,
      state: "failed",
      at: dateOrNull(event.meta?.at),
      terminal: {
        kind: "failure",
        code: safeFailureCode(data?.code, "TURN_FAILED"),
        ...(message === undefined ? {} : { message }),
        ...atField(event)
      }
    };
    void this.withSessionWrites(sessionId, async () => {
      try {
        await this.writeLateEnding({ orgId, environment, chatSessionId: sessionId, endings: [ending] });
      } catch (cause) {
        console.warn("terminal turn projection late ending deferred", {
          cause: cause instanceof Error ? cause.name : "unknown"
        });
      }
    });
  }

  private scheduleTerminalWrite(sessionId: string, turn: PendingTurn): void {
    void this.withSessionWrites(sessionId, async () => {
      const current = this.sessions.get(sessionId);
      if (current !== undefined) await this.writeTurn(sessionId, current, turn);
    });
  }

  private async writeTurn(sessionId: string, session: SessionBuffer, turn: PendingTurn): Promise<void> {
    if (turn.state === undefined || session.orgId === undefined || session.environment === undefined) return;
    if (this.readProgress !== undefined) {
      // Another process may have continued this turn after this one last
      // saved it. The ended row never changes, so take its progress first.
      try {
        const stored = await this.readProgress({ orgId: session.orgId, environment: session.environment,
          chatSessionId: sessionId, turnId: turn.turnId });
        if (stored !== null && stored.revision > (turn.syncedRevision ?? 0)) {
          mergeSavedProgress(session, turn, stored.payload, stored.revision);
        } else if (stored === null && turn.detached === true) {
          this.leaveToRebuild(session, turn);
          return;
        }
      } catch (cause) {
        console.warn("saved turn progress read deferred", { cause: cause instanceof Error ? cause.name : "unknown" });
        // A turn holding only its tail is never written. It stays pending for the next attempt.
        if (turn.detached === true) return;
      }
    }
    if (turn.artifacts.size === 0) {
      // A turn that ends with no recorded content has nothing to project; an
      // empty immutable row would still block the canonical rebuild.
      session.turns.delete(turn.turnId);
      rememberSettledTurn(session, turn.turnId, turn.terminalAt);
      return;
    }
    const payload = payloadFor(turn);
    const startedAt = Date.now();
    const observe = (status: string) => {
      if (session.telemetrySession) captureChatTrace(session.telemetrySession, { phase: "projection", turn_id: turn.turnId,
        turn_sequence: turn.sequence, projection_version: TERMINAL_TURN_PROJECTION_VERSION, status,
        duration_ms: Date.now() - startedAt, message_count: turn.artifacts.size });
    };
    observe("started");
    try {
      const outcome = await this.write({
        orgId: session.orgId,
        environment: session.environment,
        chatSessionId: sessionId,
        sourceSessionId: sessionId,
        turnId: turn.turnId,
        projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
        turnSequence: turn.sequence,
        state: turn.state,
        terminalAt: turn.terminalAt,
        sourceStartIndex: null,
        sourceEndIndex: null,
        payload
      });
      observe(outcome.status);
      if (outcome.status === "written" || outcome.status === "duplicate" || outcome.status === "revoked") {
        session.turns.delete(turn.turnId);
        rememberSettledTurn(session, turn.turnId, turn.terminalAt);
      }
    } catch (cause) {
      observe("failed");
      console.warn("terminal turn projection write deferred", {
        environment: session.environment,
        state: turn.state,
        cause: cause instanceof Error ? cause.name : "unknown"
      });
    }
  }

  private withSessionWrites<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(sessionId) ?? Promise.resolve();
    const running = previous.then(work, work);
    const releaseWrite = () => {
      if (this.writes.get(sessionId) === settled) {
        this.writes.delete(sessionId);
        this.enforceSessionCap();
      }
    };
    const settled: Promise<void> = running.then(releaseWrite, releaseWrite);
    this.writes.set(sessionId, settled);
    return running;
  }
}

export interface TranscriptTurnReducerArtifact {
  readonly key: string;
  readonly order: number;
  readonly value: Record<string, unknown>;
}

export interface TranscriptTurnReducerPendingTurn {
  readonly turnId: string;
  readonly sequence: number;
  readonly artifacts: readonly TranscriptTurnReducerArtifact[];
  readonly nextOrder: number;
  readonly sourceStartIndex: number | null;
}

export interface TranscriptTurnReducerCarriedResolution {
  readonly requestId: string;
  readonly value: Record<string, unknown>;
}

export interface TranscriptTurnReducerState {
  /** Stop receipt already considered by this scan, even if the source is still active. */
  readonly stopRequestedSequence?: number;
  /** Canonical rows at or before this cursor can seed late events after a verified resume. */
  readonly canonicalPrefixEndIndex?: number;
  readonly canonicalPrefixTurnCount?: number | null;
  readonly activeTurnId?: string;
  readonly turns: readonly TranscriptTurnReducerPendingTurn[];
  readonly settledTurnIds: readonly string[];
  readonly carriedResolutions?: readonly TranscriptTurnReducerCarriedResolution[];
}

export type TranscriptTurnFinalization = "immediate" | "captured-boundary";

export interface IndexedProjectionEvent {
  readonly index: number;
  /** A native position marker can cover a range of omitted progress lines. */
  readonly endIndex?: number;
  readonly event: ProjectionEvent;
}

export function projectionEvents(event: ProjectionEvent): readonly ProjectionEvent[] {
  if (event.type === "puffle.native.progress-skip") return [];
  if (event.type !== "puffle.native.line") return [event];
  const events = recordOf(event.data)?.events;
  if (!Array.isArray(events) || events.some(value => typeof recordOf(value)?.type !== "string")) {
    throw new Error("invalid native transcript line");
  }
  return events;
}

export interface ReducedTerminalTurn {
  readonly turnId: string;
  readonly turnSequence: number;
  readonly state: TerminalTurnState;
  readonly terminalAt: Date | null;
  readonly sourceStartIndex: number | null;
  readonly sourceEndIndex: number;
  readonly payload: TerminalTurnPayload;
}

export const EMPTY_TRANSCRIPT_TURN_REDUCER_STATE: TranscriptTurnReducerState = {
  turns: [],
  settledTurnIds: []
};

/**
 * Replays a bounded canonical Eve slice through the same sanitizer as the
 * opportunistic hook. The returned checkpoint contains only open-turn state,
 * so cumulative append snapshots do not accumulate across slices.
 */
export function reduceTranscriptTurnProjectionSlice(input: {
  readonly state: unknown;
  readonly events: readonly IndexedProjectionEvent[];
  readonly finalization?: TranscriptTurnFinalization;
  readonly stagedTurns?: readonly ReducedTerminalTurn[];
  readonly stopRequestedSequence?: number;
}): {
  readonly state: TranscriptTurnReducerState;
  readonly turns: readonly ReducedTerminalTurn[];
  readonly stagedTurns: readonly ReducedTerminalTurn[];
  readonly ignoredEndings: readonly IgnoredTurnEnding[];
} {
  const finalization = input.finalization ?? "immediate";
  const canonicalPrefixEndIndex = recordOf(input.state)?.canonicalPrefixEndIndex;
  const canonicalPrefixTurnCount = recordOf(input.state)?.canonicalPrefixTurnCount;
  if (canonicalPrefixEndIndex !== undefined && (typeof canonicalPrefixEndIndex !== "number"
    || !Number.isSafeInteger(canonicalPrefixEndIndex) || canonicalPrefixEndIndex < -1)) {
    throw new Error("invalid canonical transcript prefix cursor");
  }
  if (canonicalPrefixTurnCount !== undefined && canonicalPrefixTurnCount !== null
    && (typeof canonicalPrefixTurnCount !== "number" || !Number.isSafeInteger(canonicalPrefixTurnCount)
      || canonicalPrefixTurnCount < 0)) {
    throw new Error("invalid canonical transcript prefix turn count");
  }
  const session = sessionFromReducerState(input.state, input.stagedTurns ?? []);
  session.stopRequestedSequence = nonnegativeInteger(input.stopRequestedSequence);
  const scannedStopSequence = session.stopRequestedSequence ?? nonnegativeInteger(recordOf(input.state)?.stopRequestedSequence);
  const ignoredEndings: IgnoredTurnEnding[] = [];
  session.ignoredEndings = ignoredEndings;
  const staged = new Map<string, ReducedTerminalTurn>();
  let previousIndex = -1;
  for (const indexed of input.events) {
    if (!Number.isSafeInteger(indexed.index) || indexed.index < 0 || indexed.index <= previousIndex) {
      throw new Error("projection event indexes must be strictly increasing nonnegative integers");
    }
    const endIndex = indexed.endIndex ?? indexed.index;
    if (!Number.isSafeInteger(endIndex) || endIndex < indexed.index
      || endIndex !== indexed.index && indexed.event.type !== "puffle.native.progress-skip") {
      throw new Error("invalid transcript source range");
    }
    previousIndex = endIndex;
    for (const event of projectionEvents(indexed.event)) reduceProjectionEvent(session, event, indexed.index, "reject", finalization, (turn) => {
      if (turn.state === undefined) return;
      staged.set(turn.turnId, {
        turnId: turn.turnId,
        turnSequence: turn.sequence,
        state: turn.state,
        terminalAt: turn.terminalAt,
        sourceStartIndex: turn.sourceStartIndex,
        sourceEndIndex: indexed.index,
        payload: payloadFor(turn)
      });
      if (finalization === "immediate") {
        session.turns.delete(turn.turnId);
        rememberSettledTurn(session, turn.turnId, turn.terminalAt);
      }
    });
  }
  const stagedTurns = [...staged.values()];
  return {
    state: {
      ...reducerStateFromSession(session, finalization),
      ...(scannedStopSequence === undefined ? {} : { stopRequestedSequence: scannedStopSequence }),
      ...(canonicalPrefixEndIndex === undefined ? {} : { canonicalPrefixEndIndex }),
      ...(canonicalPrefixTurnCount === undefined ? {} : { canonicalPrefixTurnCount })
    },
    turns: finalization === "immediate" ? stagedTurns : [],
    stagedTurns: finalization === "captured-boundary" ? stagedTurns : [],
    ignoredEndings
  };
}

function sessionFromReducerState(state: unknown, stagedTurns: readonly ReducedTerminalTurn[]): SessionBuffer {
  const checkpoint = recordOf(state);
  if (checkpoint === undefined || !Array.isArray(checkpoint.turns) || !Array.isArray(checkpoint.settledTurnIds)
    || checkpoint.turns.length > MAX_TRACKED_TURNS_PER_SESSION || checkpoint.settledTurnIds.length > 64) {
    throw new Error("invalid transcript turn reducer checkpoint");
  }
  const turns = new Map<string, PendingTurn>();
  for (const value of checkpoint.turns) {
    const stored = recordOf(value);
    const sequence = nonnegativeInteger(stored?.sequence);
    const turnId = eventTurnId(stored);
    const nextOrder = nonnegativeInteger(stored?.nextOrder);
    const sourceStartIndex = stored?.sourceStartIndex === null
      ? null
      : nonnegativeInteger(stored?.sourceStartIndex);
    if (stored === undefined || turnId === undefined || turns.has(turnId)
      || sequence === undefined || nextOrder === undefined || sourceStartIndex === undefined
      || !Array.isArray(stored.artifacts)) {
      throw new Error("invalid transcript turn reducer checkpoint");
    }
    const artifacts = new Map<string, OrderedArtifact>();
    for (const value of stored.artifacts) {
      const artifact = recordOf(value);
      const key = nonemptyText(artifact?.key);
      const order = nonnegativeInteger(artifact?.order);
      const artifactValue = recordOf(artifact?.value);
      if (artifact === undefined || key === undefined || artifacts.has(key)
        || order === undefined || artifactValue === undefined) {
        throw new Error("invalid transcript turn reducer checkpoint");
      }
      artifacts.set(key, { order, value: artifactValue });
    }
    turns.set(turnId, {
      turnId,
      sequence,
      artifacts,
      nextOrder,
      sourceStartIndex,
      terminalAt: null
    });
  }
  const carriedResolutions = new Map<string, Record<string, unknown>>();
  if (checkpoint.carriedResolutions !== undefined) {
    if (!Array.isArray(checkpoint.carriedResolutions) || checkpoint.carriedResolutions.length > MAX_CARRIED_RESOLUTIONS) {
      throw new Error("invalid transcript turn reducer checkpoint");
    }
    for (const value of checkpoint.carriedResolutions) {
      const carried = recordOf(value);
      const requestId = nonemptyText(carried?.requestId);
      const artifact = recordOf(carried?.value);
      if (requestId === undefined || artifact === undefined || carriedResolutions.has(requestId)) {
        throw new Error("invalid transcript turn reducer checkpoint");
      }
      carriedResolutions.set(requestId, artifact);
    }
  }
  if (!checkpoint.settledTurnIds.every((turnId): turnId is string => nonemptyText(turnId) !== undefined)) {
    throw new Error("invalid transcript turn reducer checkpoint");
  }
  const settledTurnIds = new Set(checkpoint.settledTurnIds);
  if (settledTurnIds.size !== checkpoint.settledTurnIds.length) {
    throw new Error("invalid transcript turn reducer checkpoint");
  }
  const activeTurnId = checkpoint.activeTurnId === undefined ? undefined : nonemptyText(checkpoint.activeTurnId);
  if ((checkpoint.activeTurnId !== undefined && activeTurnId === undefined)
    || (activeTurnId !== undefined && !turns.has(activeTurnId))) {
    throw new Error("invalid transcript turn reducer checkpoint");
  }
  for (const staged of stagedTurns) {
    if (!turns.has(staged.turnId)) turns.set(staged.turnId, pendingTurnFromStagedTerminal(staged));
  }
  return { activeTurnId, turns, settledTurnIds, carriedResolutions };
}

function reducerStateFromSession(
  session: SessionBuffer,
  finalization: TranscriptTurnFinalization = "immediate"
): TranscriptTurnReducerState {
  const turns = [...session.turns.values()].filter(turn => finalization === "immediate" || turn.state === undefined);
  // Finished turns live in staging, not the checkpoint. A reused start can
  // still point at one, so retain an active ID only with its checkpoint body.
  const activeTurnId = turns.some(turn => turn.turnId === session.activeTurnId) ? session.activeTurnId : undefined;
  return {
    ...(activeTurnId === undefined ? {} : { activeTurnId }),
    turns: turns.map((turn) => ({
      turnId: turn.turnId,
      sequence: turn.sequence,
      artifacts: [...turn.artifacts].map(([key, artifact]) => ({ key, ...artifact })),
      nextOrder: turn.nextOrder,
      sourceStartIndex: turn.sourceStartIndex
    })),
    settledTurnIds: finalization === "immediate" ? [...session.settledTurnIds] : [],
    ...(session.carriedResolutions.size === 0 ? {} : {
      carriedResolutions: [...session.carriedResolutions].map(([requestId, value]) => ({ requestId, value }))
    })
  };
}

function artifactsFromPayload(payload: TerminalTurnPayload): Map<string, OrderedArtifact> {
  const artifacts = new Map<string, OrderedArtifact>();
  for (const [order, value] of payload.artifacts.entries()) {
    artifacts.set(stagedArtifactKey(value, order), { order, value: { ...value } });
  }
  return artifacts;
}

/**
 * Makes saved progress the turn's base and replays this process's unsaved
 * events over it. Replaying, not copying artifacts, is what keeps a tool
 * result attached to a request only the other process saw. An artifact that
 * exists only here, such as text still streaming, is kept as it is.
 */
function mergeSavedProgress(session: SessionBuffer, turn: PendingTurn, payload: TerminalTurnPayload, storedRevision: number): void {
  const local = new Map(turn.artifacts);
  const localRevision = turn.progressRevision ?? 0;
  const ended = { state: turn.state, terminalAt: turn.terminalAt };
  const activeBefore = session.activeTurnId;
  const savedBefore = turn.savedKeys;
  turn.artifacts.clear();
  for (const [key, artifact] of artifactsFromPayload(payload)) turn.artifacts.set(key, artifact);
  turn.savedKeys = new Set(turn.artifacts.keys());
  turn.nextOrder = turn.artifacts.size;
  // Saved before and gone from the newer copy: another process removed it.
  const removedElsewhere = (key: string) => savedBefore?.has(key) === true && !turn.artifacts.has(key);
  if (turn.unsavedOverflow === true) {
    for (const [key, artifact] of local) {
      if (removedElsewhere(key)) continue;
      turn.artifacts.set(key, { order: turn.artifacts.get(key)?.order ?? turn.nextOrder++, value: artifact.value });
    }
  } else {
    turn.state = undefined;
    turn.terminalAt = null;
    for (const event of turn.unsaved ?? []) {
      // A session failure ends the active turn, which this turn was when the event arrived.
      if (event.type === "session.failed") session.activeTurnId = turn.turnId;
      reduceProjectionEvent(session, event, null, "evict-oldest", "immediate", () => undefined);
    }
    for (const [key, artifact] of local) {
      if (!turn.artifacts.has(key) && !removedElsewhere(key)) turn.artifacts.set(key, { order: turn.nextOrder++, value: artifact.value });
    }
    if (turn.state === undefined && ended.state !== undefined) {
      turn.state = ended.state;
      turn.terminalAt = ended.terminalAt;
    }
    session.activeTurnId = activeBefore;
  }
  turn.syncedRevision = storedRevision;
  turn.detached = false;
  turn.progressRevision = Math.max(localRevision, storedRevision) + 1;
}

function pendingTurnFromStagedTerminal(staged: ReducedTerminalTurn): PendingTurn {
  const artifacts = artifactsFromPayload(staged.payload);
  return {
    turnId: staged.turnId,
    sequence: staged.turnSequence,
    artifacts,
    nextOrder: staged.payload.artifacts.length,
    sourceStartIndex: staged.sourceStartIndex,
    terminalAt: staged.terminalAt,
    state: staged.state
  };
}

function stagedArtifactKey(value: Record<string, unknown>, order: number): string {
  const kind = text(value.kind) ?? "artifact";
  const partId = text(value.partId);
  if (kind === "user-message") return text(value.messageId) === undefined ? "user" : `user:${value.messageId}`;
  if (kind === "assistant-message") return `assistant:${nonnegativeInteger(value.stepIndex) ?? order}${partId === undefined ? "" : `:${partId}`}`;
  if (kind === "reasoning-summary") return `reasoning:${nonnegativeInteger(value.stepIndex) ?? order}${partId === undefined ? "" : `:${partId}`}`;
  if (kind === "tool") return `tool:${text(value.callId) ?? order}`;
  if (kind === "approval") return `approval:${text(value.requestId) ?? order}`;
  if (kind === "failure" || kind === "cancellation") return "terminal";
  return `${kind}:${order}`;
}

function reduceProjectionEvent(
  session: SessionBuffer,
  event: ProjectionEvent,
  sourceIndex: number | null,
  overflowPolicy: "evict-oldest" | "reject",
  finalization: TranscriptTurnFinalization,
  onTerminal: (turn: PendingTurn) => void
): void {
  const data = recordOf(event.data);
  // Interrupted cancellation can publish idle without a turn ending. Neither
  // idle nor a Stop request alone proves cancellation; require both for the
  // same open turn, from the canonical source and the tenant's saved receipt.
  if (event.type === "session.waiting" && data?.wait === "next-user-message") {
    const active = session.activeTurnId === undefined ? undefined : session.turns.get(session.activeTurnId);
    if (active !== undefined && active.state === undefined && active.sequence === session.stopRequestedSequence) {
      finishTurn(session, active, "cancelled", { kind: "cancellation", ...atField(event) }, event);
      onTerminal(active);
    }
    return;
  }
  if (event.type === "session.failed") {
    const active = session.activeTurnId === undefined ? undefined : session.turns.get(session.activeTurnId);
    if (active !== undefined && active.state === undefined) {
      const message = displayFailureMessage(data);
      finishTurn(session, active, "failed", {
        kind: "failure",
        code: safeFailureCode(data?.code, "SESSION_FAILED"),
        ...(message === undefined ? {} : { message }),
        ...atField(event)
      }, event);
      onTerminal(active);
    }
    return;
  }

  const turnId = eventTurnId(data);
  if (turnId === undefined) return;
  if (RESOLUTION_EVENTS.has(event.type) && (
    turnSettled(session, turnId)
    || (finalization === "immediate" && resolutionRequestsAbsent(session, turnId, event, data))
  )) {
    carryResolution(session, turnId, event, data);
    const open = [...session.turns.values()].filter((candidate) => candidate.state === undefined && candidate.turnId !== turnId).at(-1);
    if (open !== undefined) deliverCarriedResolutions(session, open);
    return;
  }
  if (finalization === "immediate" && session.settledTurnIds.has(turnId)) return;
  const turn = turnFor(session, turnId, nonnegativeInteger(data?.sequence), sourceIndex, overflowPolicy);
  if (turn.state !== undefined && finalization === "immediate") return;
  if (turn.state === undefined) recordTurnWait(turn, event);

  switch (event.type) {
    case "turn.started":
      session.activeTurnId = turnId;
      break;
    case "message.received": {
      if (
        data !== undefined
        && !isRuntimeAuthoredMessage(data)
        && !isGoalDispatchMarker(data.message)
      ) {
        const key = text(data.messageId) === undefined ? "user" : `user:${data.messageId}`;
        const artifact = userArtifact(data, event);
        const previous = turn.artifacts.get(key)?.value;
        // Older interrupted runtimes can restart their counter at a stopped
        // turn. A later accepted message must not overwrite its original
        // prompt when a canonical rebuild encounters that reused identity.
        if (turn.state !== undefined && previous?.kind === "user-message" && previous.text !== artifact.text && sourceIndex !== null) {
          const messageId = `recovered:${sourceIndex}`;
          putArtifact(turn, `user:${messageId}`, { ...artifact, messageId });
        } else putArtifact(turn, key, artifact);
      }
      break;
    }
    case "message.appended": {
      const stepIndex = nonnegativeInteger(data?.stepIndex);
      const soFar = text(data?.messageSoFar);
      const delta = text(data?.messageDelta);
      if (stepIndex === undefined || (soFar === undefined && delta === undefined)) break;
      const key = `assistant:${stepIndex}`;
      const existing = turn.artifacts.get(key)?.value;
      const streamed = existing?.kind === "assistant-message" && existing.partial === true ? text(existing.text) ?? "" : "";
      putArtifact(turn, key, {
        kind: "assistant-message",
        stepIndex,
        text: assistantText(soFar ?? `${streamed}${delta ?? ""}`),
        partial: true,
        ...atField(event)
      });
      break;
    }
    case "message.completed": {
      const stepIndex = nonnegativeInteger(data?.stepIndex);
      const message = text(data?.message);
      if (stepIndex !== undefined && message !== undefined) {
        const partId = text(data?.partId);
        putArtifact(turn, `assistant:${stepIndex}${partId === undefined ? "" : `:${partId}`}`, {
          kind: "assistant-message",
          stepIndex,
          ...(partId === undefined ? {} : { partId }),
          text: assistantText(message),
          ...(text(data?.finishReason) === undefined ? {} : { finishReason: text(data?.finishReason) }),
          ...atField(event)
        });
      }
      break;
    }
    case "result.completed": {
      const stepIndex = nonnegativeInteger(data?.stepIndex);
      const result = parseAutomationDefinitionResult(data?.result);
      if (stepIndex !== undefined && result !== null) {
        for (const [key, artifact] of turn.artifacts) {
          if (artifact.value.kind === "assistant-message" && artifact.value.stepIndex === stepIndex) dropArtifact(turn, key);
        }
        putArtifact(turn, `assistant:${stepIndex}`, {
          kind: "assistant-message",
          stepIndex,
          text: assistantText(result.finalOutput),
          ...atField(event)
        });
      }
      break;
    }
    case "reasoning.completed": {
      const stepIndex = nonnegativeInteger(data?.stepIndex);
      const reasoning = text(data?.reasoning);
      if (stepIndex !== undefined && reasoning !== undefined) {
        const partId = text(data?.partId);
        putArtifact(turn, `reasoning:${stepIndex}${partId === undefined ? "" : `:${partId}`}`, {
          kind: "reasoning-summary",
          stepIndex,
          ...(partId === undefined ? {} : { partId }),
          text: reasoning,
          ...atField(event)
        });
      }
      break;
    }
    case "actions.requested":
      recordActionRequests(turn, data, event);
      break;
    case "action.result":
      recordActionResult(turn, data, event);
      break;
    case "task.started":
      recordTaskStarted(turn, data, event);
      break;
    case "task.settled":
      recordTaskSettled(turn, data, event);
      break;
    case "input.requested":
      recordInputRequests(turn, data, event);
      break;
    case "input.resolved":
      recordInputResolutions(turn, data, event);
      break;
    case "approval.settled":
      recordApprovalSettlement(turn, data, event);
      break;
    case "turn.completed":
      finishTurn(session, turn, "completed", undefined, event);
      break;
    case "turn.failed": {
      if (isMemberStopFailure(data)) {
        finishTurn(session, turn, "cancelled", { kind: "cancellation", ...atField(event) }, event);
        break;
      }
      const message = displayFailureMessage(data);
      finishTurn(session, turn, "failed", {
        kind: "failure",
        code: safeFailureCode(data?.code, "TURN_FAILED"),
        ...(message === undefined ? {} : { message }),
        ...atField(event)
      }, event);
      break;
    }
    case "turn.cancelled":
      finishTurn(session, turn, "cancelled", { kind: "cancellation", ...atField(event) }, event);
      break;
    default:
      // Appended reasoning, raw action inputs, provider details, and live
      // readiness events have no safe terminal display envelope.
      break;
  }
  if (turn.state !== undefined) onTerminal(turn);
}

/** A turn whose row exists or is staged, or one this reducer never saw open. */
function turnSettled(session: SessionBuffer, turnId: string): boolean {
  const turn = session.turns.get(turnId);
  return turn === undefined ? true : turn.state !== undefined;
}

/**
 * A parked input request's epilogue bypasses stream-event hooks, so an open
 * turn can hold a resolution for a request it never recorded. That resolution
 * cannot belong to the open turn because the request's emissions went straight
 * to the durable stream, so it must carry to the next turn.
 */
function resolutionRequestsAbsent(
  session: SessionBuffer,
  turnId: string,
  event: ProjectionEvent,
  data: Record<string, unknown> | undefined
): boolean {
  const turn = session.turns.get(turnId);
  if (turn === undefined || turn.state !== undefined) return false;
  const requestIds: string[] = [];
  if (event.type === "input.resolved") {
    if (!Array.isArray(data?.resolutions)) return false;
    for (const raw of data.resolutions) {
      const requestId = text(recordOf(raw)?.requestId);
      if (requestId === undefined) return false;
      requestIds.push(requestId);
    }
  } else if (event.type === "approval.settled") {
    const requestId = text(data?.requestId);
    if (requestId === undefined) return false;
    requestIds.push(requestId);
  }
  if (requestIds.length === 0) return false;
  return requestIds.every((requestId) => turn.artifacts.get(`approval:${requestId}`) === undefined);
}

function carryResolution(
  session: SessionBuffer,
  turnId: string,
  event: ProjectionEvent,
  data: Record<string, unknown> | undefined
): void {
  const holder: PendingTurn = {
    turnId,
    sequence: 0,
    artifacts: new Map(),
    nextOrder: 0,
    sourceStartIndex: null,
    terminalAt: null
  };
  if (event.type === "input.resolved") recordInputResolutions(holder, data, event);
  else recordApprovalSettlement(holder, data, event, "unknown-request");
  for (const { value } of holder.artifacts.values()) {
    const requestId = text(value.requestId);
    if (requestId === undefined) continue;
    const existing = session.carriedResolutions.get(requestId);
    assertCompatibleTerminalApprovalStatus(text(existing?.status), text(value.status) ?? "resolved");
    session.carriedResolutions.set(requestId, { ...existing, ...value, resolvesTurnId: turnId });
    while (session.carriedResolutions.size > MAX_CARRIED_RESOLUTIONS) {
      const oldest = session.carriedResolutions.keys().next().value;
      if (oldest === undefined) break;
      session.carriedResolutions.delete(oldest);
    }
  }
}

function turnFor(
  session: SessionBuffer,
  turnId: string,
  sequence: number | undefined,
  sourceIndex: number | null,
  overflowPolicy: "evict-oldest" | "reject"
): PendingTurn {
  const existing = session.turns.get(turnId);
  if (existing !== undefined) {
    // A finished turn keeps the sequence it ended under; events recorded after
    // terminalization can carry a newer run's sequence without renaming it.
    if (sequence !== undefined && existing.state === undefined) existing.sequence = sequence;
    return existing;
  }
  if (overflowPolicy === "reject"
    && [...session.turns.values()].filter(turn => turn.state === undefined).length >= MAX_TRACKED_TURNS_PER_SESSION) {
    throw new Error("canonical transcript has too many simultaneous open turns");
  }
  const created: PendingTurn = {
    turnId,
    sequence: sequence ?? 0,
    artifacts: new Map(),
    nextOrder: 0,
    sourceStartIndex: sourceIndex,
    terminalAt: null
  };
  session.turns.set(turnId, created);
  deliverCarriedResolutions(session, created);
  while (overflowPolicy === "evict-oldest" && session.turns.size > MAX_TRACKED_TURNS_PER_SESSION) {
    const oldest = session.turns.keys().next().value;
    if (oldest === undefined || oldest === turnId) break;
    const evicted = session.turns.get(oldest);
    session.turns.delete(oldest);
    console.warn("terminal turn projection accelerator turn evicted", {
      terminal: evicted?.state !== undefined
    });
  }
  return created;
}

/** An answer given between turns lands on the turn the work resumes in. */
function deliverCarriedResolutions(session: SessionBuffer, turn: PendingTurn): void {
  for (const [requestId, value] of session.carriedResolutions) {
    putArtifact(turn, `approval:${requestId}`, value);
  }
  session.carriedResolutions.clear();
}

/**
 * Ends a turn with the ending that happened first. Eve can record two endings
 * for one turn and can write them to the stream out of time order: one turn
 * completed at 07:53:06 with its final answer, a stray model call for it failed
 * at 07:53:40, and Eve wrote the failure to the stream before the completion.
 * The live view saw the completion first, so the earlier event time wins and
 * stream position decides only between equal or missing times. The losing
 * ending never reaches the display; it is reported instead.
 */
function finishTurn(
  session: SessionBuffer,
  turn: PendingTurn,
  state: TerminalTurnState,
  terminal: Record<string, unknown> | undefined,
  event: ProjectionEvent
): void {
  const at = dateOrNull(event.meta?.at);
  if (turn.state !== undefined) {
    const earlier = at !== null && turn.terminalAt !== null && at < turn.terminalAt;
    // A stop that lands after the turn already finished is routine, not a conflict.
    if (turn.state !== state && (earlier || state !== "cancelled")) {
      const [kept, ignored] = earlier ? [state, turn.state] : [turn.state, state];
      const loserTerminal = earlier ? turn.artifacts.get("terminal")?.value : terminal;
      const loserAt = earlier ? turn.terminalAt?.toISOString() ?? null : at?.toISOString() ?? null;
      console.warn("terminal turn projection ignored a second terminal state", { kept, ignored });
      session.ignoredEndings?.push({
        turnId: turn.turnId,
        turnSequence: turn.sequence,
        kept,
        ignored,
        at: loserAt,
        ...(loserTerminal === undefined ? {} : { terminal: { ...loserTerminal } })
      });
    }
    if (!earlier) return;
  }
  if (terminal === undefined) dropArtifact(turn, "terminal");
  else putArtifact(turn, "terminal", terminal);
  turn.state = state;
  turn.terminalAt = at;
  if (session.activeTurnId === turn.turnId) session.activeTurnId = undefined;
}

function payloadFor(turn: PendingTurn): TerminalTurnPayload {
  return {
    schema: TERMINAL_TURN_PAYLOAD_SCHEMA,
    artifacts: [...turn.artifacts.values()].sort(compareArtifacts).map((entry) => entry.value)
  };
}

function compareArtifacts(left: OrderedArtifact, right: OrderedArtifact): number {
  const leftKind = text(left.value.kind);
  const rightKind = text(right.value.kind);
  if (leftKind === "user-message" || rightKind === "user-message") {
    if (leftKind === rightKind) return left.order - right.order;
    return leftKind === "user-message" ? -1 : 1;
  }
  const leftStep = nonnegativeInteger(left.value.stepIndex);
  const rightStep = nonnegativeInteger(right.value.stepIndex);
  if (leftStep !== undefined && rightStep !== undefined && leftStep !== rightStep) return leftStep - rightStep;
  if (leftStep !== undefined && rightStep === undefined) return -1;
  if (leftStep === undefined && rightStep !== undefined) return 1;
  return left.order - right.order;
}

function rememberSettledTurn(session: SessionBuffer, turnId: string, endedAt: Date | null): void {
  if (session.settledTurnIds.has(turnId)) return;
  session.settledTurnIds.add(turnId);
  if (endedAt !== null) (session.settledEndedAt ??= new Map()).set(turnId, endedAt);
  while (session.settledTurnIds.size > 64) {
    const oldest = session.settledTurnIds.values().next().value;
    if (oldest !== undefined) {
      session.settledTurnIds.delete(oldest);
      session.settledEndedAt?.delete(oldest);
    }
  }
}

/**
 * Keeps the time the turn sat parked on a person on its row. Replay rebuilds
 * only the turn's ending and the settled form of each request, so without this
 * a reopened chat would count the person's time as work. A wait still open
 * at the end stays open here, and replay closes it at whichever ending the
 * row kept, so a late duplicate ending cannot stretch it.
 */
function recordTurnWait(turn: PendingTurn, event: ProjectionEvent): void {
  if (!affectsTurnWait(event) || endsTurnWait(event)) return;
  const stored = turn.artifacts.get("wait")?.value;
  const before = storedTurnWait(stored);
  const after = advanceTurnWait(before, event);
  if (after === before || (after.ms === 0 && after.since === undefined && stored === undefined)) return;
  putArtifact(turn, "wait", {
    kind: "wait",
    ms: after.ms,
    ...(after.since === undefined ? {} : { since: new Date(after.since).toISOString(), requests: after.requests ?? [] })
  });
}

function putArtifact(turn: PendingTurn, key: string, value: Record<string, unknown>): void {
  const existing = turn.artifacts.get(key);
  if (existing === undefined || value.partial === true || JSON.stringify(existing.value) !== JSON.stringify(value)) {
    markArtifactChanged(turn);
  }
  turn.artifacts.set(key, { order: existing?.order ?? turn.nextOrder++, value });
}

function dropArtifact(turn: PendingTurn, key: string): void {
  if (turn.artifacts.delete(key)) markArtifactChanged(turn);
}

function markArtifactChanged(turn: PendingTurn): void {
  turn.progressRevision = (turn.progressRevision ?? 0) + 1;
}

function userArtifact(data: Record<string, unknown>, event: ProjectionEvent): Record<string, unknown> {
  const parts = Array.isArray(data.parts)
    ? data.parts.map(safeUserPart).filter((part): part is Record<string, unknown> => part !== undefined)
    : undefined;
  return {
    kind: "user-message",
    text: text(data.message) ?? "",
    ...(text(data.messageId) === undefined ? {} : { messageId: data.messageId }),
    ...(event.meta?.deliveryIds === undefined ? {} : { deliveryIds: event.meta.deliveryIds }),
    ...(nonnegativeInteger(data.stepIndex) === undefined ? {} : { stepIndex: data.stepIndex }),
    ...(typeof data.stepMessageText === "string" ? { stepMessageText: data.stepMessageText } : {}),
    ...(parts === undefined || parts.length === 0 ? {} : { parts }),
    ...atField(event)
  };
}

function safeUserPart(value: unknown): Record<string, unknown> | undefined {
  const part = recordOf(value);
  if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
  if (part?.type !== "file") return undefined;
  const safe: Record<string, unknown> = { type: "file" };
  if (typeof part.filename === "string") safe.filename = part.filename;
  if (typeof part.mediaType === "string") safe.mediaType = part.mediaType;
  if (typeof part.size === "number" && Number.isSafeInteger(part.size) && part.size >= 0) safe.size = part.size;
  if (typeof part.url === "string") safe.digest = createHash("sha256").update(part.url).digest("hex");
  return safe;
}

function recordActionRequests(turn: PendingTurn, data: Record<string, unknown> | undefined, event: ProjectionEvent): void {
  if (!Array.isArray(data?.actions)) return;
  const stepIndex = nonnegativeInteger(data.stepIndex);
  for (const raw of data.actions) {
    const action = recordOf(raw);
    const callId = text(action?.callId);
    const kind = text(action?.kind);
    if (callId === undefined || kind === undefined) continue;
    const existing = turn.artifacts.get(`tool:${callId}`)?.value;
    const priorStatus = text(existing?.status);
    const value: Record<string, unknown> = {
      ...existing,
      kind: "tool",
      callId,
      actionKind: kind,
      status: terminalToolStatus(priorStatus) ? priorStatus : "requested",
      ...(stepIndex === undefined ? {} : { stepIndex }),
      ...artifactAt(existing, event)
    };
    const name = text(action?.toolName) ?? text(action?.name);
    if (name !== undefined) value.name = name;
    if (name === "run" && existing?.startedAt === undefined && !terminalToolStatus(priorStatus) && typeof event.meta?.at === "string") value.startedAt = event.meta.at;
    const input = toolActivityInput(name, action?.input);
    if (input !== undefined) value.input = input;
    if (name === "bash" || name === "shell") {
      const command = redactPrompt(recordOf(action?.input)?.command)?.text.trim();
      if (command) value.command = command;
      const job = recordOf(action?.input)?.job;
      if (!command && typeof job === "string" && JOB_ID_PATTERN.test(job)) value.job = job;
    }
    if (name === "browser") {
      const input = recordOf(action?.input);
      const activity = input?.action === "close" ? "Closing browser" : browserActivityText(input?.activity);
      if (activity !== undefined) value.activity = activity;
    }
    putArtifact(turn, `tool:${callId}`, value);
  }
}

function recordActionResult(turn: PendingTurn, data: Record<string, unknown> | undefined, event: ProjectionEvent): void {
  const result = recordOf(data?.result);
  const callId = text(result?.callId);
  if (result === undefined || callId === undefined) return;
  const existing = turn.artifacts.get(`tool:${callId}`)?.value;
  // A task call's immediate result is only its "Started task" receipt; the
  // call settles with task.settled, which may also arrive first.
  if (existing?.taskId !== undefined || isTaskReceipt(result.output)) {
    if (!terminalToolStatus(text(existing?.status))) putArtifact(turn, `tool:${callId}`, {
      ...existing,
      kind: "tool",
      callId,
      ...(text(result.toolName) === undefined ? {} : { name: text(result.toolName) }),
      status: "requested",
      ...artifactAt(existing, event)
    });
    return;
  }
  const output = safeToolDisplay(text(result.toolName), result.output);
  const input = toolActivityInput(text(result.toolName), existing?.input, result.output);
  const error = safeError(data?.error);
  const incomingStatus = text(data?.status) ?? (result.isError === true ? "failed" : "completed");
  const priorStatus = text(existing?.status);
  if (terminalToolStatus(priorStatus) && terminalToolStatus(incomingStatus) && priorStatus !== incomingStatus) {
    throw new Error("conflicting terminal tool states for one transcript turn");
  }
  putArtifact(turn, `tool:${callId}`, {
    ...existing,
    kind: "tool",
    callId,
    ...(text(result.toolName) === undefined ? {} : { name: text(result.toolName) }),
    status: terminalToolStatus(priorStatus) && !terminalToolStatus(incomingStatus) ? priorStatus : incomingStatus,
    ...(output === undefined ? {} : { output }),
    ...(input === undefined ? {} : { input }),
    ...(error === undefined ? {} : { error }),
    ...artifactAt(existing, event)
  });
}

function isTaskReceipt(output: unknown): boolean {
  return typeof output === "string" && output.startsWith("Started task ");
}

/** A task call keeps working past its receipt; the console shows it as working. */
function recordTaskStarted(turn: PendingTurn, data: Record<string, unknown> | undefined, event: ProjectionEvent): void {
  const callId = text(data?.callId);
  const taskId = text(data?.taskId);
  if (callId === undefined || taskId === undefined || taskId.length > 256) return;
  const existing = turn.artifacts.get(`tool:${callId}`)?.value;
  if (terminalToolStatus(text(existing?.status)) && existing?.taskId !== undefined) return;
  putArtifact(turn, `tool:${callId}`, {
    ...existing,
    kind: "tool",
    callId,
    ...(text(data?.name) === undefined ? {} : { name: text(data?.name) }),
    status: "requested",
    taskId,
    output: { status: "working", taskId },
    ...artifactAt(existing, event)
  });
}

/** The task's own settlement is its call's result: output, failure, or stop. */
function recordTaskSettled(turn: PendingTurn, data: Record<string, unknown> | undefined, event: ProjectionEvent): void {
  const callId = text(data?.callId);
  const status = text(data?.status);
  if (callId === undefined || (status !== "completed" && status !== "failed" && status !== "cancelled")) return;
  const existing = turn.artifacts.get(`tool:${callId}`)?.value;
  const name = text(data?.name) ?? text(existing?.name);
  const { output: _working, ...rest } = existing ?? {};
  const output = status === "completed" ? safeToolDisplay(name, data?.output) : undefined;
  const error = status === "failed" ? safeError(data?.error) : undefined;
  putArtifact(turn, `tool:${callId}`, {
    ...rest,
    kind: "tool",
    callId,
    ...(name === undefined ? {} : { name }),
    status,
    taskId: text(data?.taskId) ?? text(existing?.taskId) ?? "",
    ...(output === undefined ? {} : { output }),
    ...(error === undefined ? {} : { error }),
    ...artifactAt(existing, event)
  });
}

function recordInputRequests(turn: PendingTurn, data: Record<string, unknown> | undefined, event: ProjectionEvent): void {
  if (!Array.isArray(data?.requests)) return;
  const stepIndex = nonnegativeInteger(data.stepIndex);
  for (const raw of data.requests) {
    const request = recordOf(raw);
    const requestId = text(request?.requestId);
    const requestKind = text(request?.kind);
    const prompt = text(request?.prompt);
    if (requestId === undefined || requestKind === undefined || prompt === undefined) continue;
    const displayPrompt = stripModelCitationTokens(prompt).trim();
    const existing = turn.artifacts.get(`approval:${requestId}`)?.value;
    const priorStatus = text(existing?.status);
    const action = recordOf(request?.action);
    const options = Array.isArray(request?.options)
      ? request.options.map(safeOption).filter((option): option is Record<string, unknown> => option !== undefined)
      : undefined;
    putArtifact(turn, `approval:${requestId}`, {
      ...existing,
      kind: "approval",
      requestId,
      requestKind,
      prompt: displayPrompt,
      status: terminalApprovalStatus(priorStatus) ? priorStatus : "requested",
      // Without the asking step the artifact sorts after the whole turn on
      // replay, and the answer row lands under the reply it preceded live.
      ...(existing?.stepIndex !== undefined ? {} : stepIndex === undefined ? {} : { stepIndex }),
      ...(text(request?.display) === undefined ? {} : { display: text(request?.display) }),
      ...(typeof request?.allowFreeform === "boolean" ? { allowFreeform: request.allowFreeform } : {}),
      ...(options === undefined || options.length === 0 ? {} : { options }),
      ...(action === undefined ? {} : {
        action: {
          ...(text(action.callId) === undefined ? {} : { callId: text(action.callId) }),
          ...(text(action.toolName) === undefined ? {} : { toolName: text(action.toolName) })
        }
      }),
      ...artifactAt(existing, event)
    });
  }
}

function safeOption(value: unknown): Record<string, unknown> | undefined {
  const option = recordOf(value);
  const id = text(option?.id);
  const label = text(option?.label);
  if (id === undefined || label === undefined) return undefined;
  const description = text(option?.description);
  return {
    id,
    label: stripModelCitationTokens(label).trim(),
    ...(description === undefined ? {} : { description: stripModelCitationTokens(description).trim() }),
    ...(text(option?.style) === undefined ? {} : { style: text(option?.style) })
  };
}

function recordInputResolutions(turn: PendingTurn, data: Record<string, unknown> | undefined, event: ProjectionEvent): void {
  if (!Array.isArray(data?.resolutions)) return;
  for (const raw of data.resolutions) {
    const resolution = recordOf(raw);
    const requestId = text(resolution?.requestId);
    if (resolution === undefined || requestId === undefined) continue;
    const existing = turn.artifacts.get(`approval:${requestId}`)?.value;
    const incomingStatus = text(resolution?.outcome) ?? "resolved";
    assertCompatibleTerminalApprovalStatus(text(existing?.status), incomingStatus);
    const response = questionResponse(existing, resolution);
    const requestKind = text(resolution.kind);
    putArtifact(turn, `approval:${requestId}`, {
      ...(existing ?? { kind: "approval", requestId, ...(requestKind === undefined ? {} : { requestKind }) }),
      status: incomingStatus,
      ...(response === undefined ? {} : { response }),
      ...artifactAt(existing, event)
    });
  }
}

/** Keep only the fields the client input reducer accepts for a question answer. */
function questionResponse(
  existing: Record<string, unknown> | undefined,
  resolution: Record<string, unknown>
): Record<string, unknown> | undefined {
  const requestKind = text(resolution.kind) ?? text(existing?.requestKind);
  if (requestKind !== "question") return undefined;
  const response = recordOf(resolution.response);
  if (response === undefined) return undefined;
  const optionId = text(response.optionId);
  const responseText = text(response.text);
  if (optionId === undefined && responseText === undefined) return undefined;
  return {
    ...(optionId === undefined ? {} : { optionId }),
    ...(responseText === undefined ? {} : { text: responseText })
  };
}

function recordApprovalSettlement(
  turn: PendingTurn,
  data: Record<string, unknown> | undefined,
  event: ProjectionEvent,
  unmatched: "own-request" | "unknown-request" = "own-request"
): void {
  const requestId = text(data?.requestId);
  if (requestId === undefined) return;
  const existing = turn.artifacts.get(`approval:${requestId}`)?.value;
  // A settlement in a turn that never requested it answers an earlier turn's
  // request; the `input.resolved` that follows carries it to that turn.
  if (existing === undefined && unmatched === "own-request") return;
  const incomingStatus = text(data?.outcome) ?? "resolved";
  assertCompatibleTerminalApprovalStatus(text(existing?.status), incomingStatus);
  putArtifact(turn, `approval:${requestId}`, {
    ...(existing ?? { kind: "approval", requestId, requestKind: "tool-approval" }),
    status: incomingStatus,
    ...artifactAt(existing, event)
  });
}

function terminalToolStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function terminalApprovalStatus(status: string | undefined): boolean {
  return status === "resolved" || status === "approved" || status === "rejected" || status === "answered";
}

function assertCompatibleTerminalApprovalStatus(previous: string | undefined, incoming: string): void {
  if (terminalApprovalStatus(previous) && terminalApprovalStatus(incoming) && previous !== incoming) {
    throw new Error("conflicting terminal approval states for one transcript turn");
  }
}

function artifactAt(existing: Record<string, unknown> | undefined, event: ProjectionEvent): Record<string, unknown> {
  const status = text(existing?.status);
  const settled = terminalToolStatus(status) || terminalApprovalStatus(status);
  return settled && typeof existing?.at === "string" ? { at: existing.at } : atField(event);
}

/** Outcomes the run tool reports for a failed call. Anything else is dropped. */
const RUN_FAILURE_OUTCOMES = new Set(["not_started", "side_effect_free", "outcome_unknown"]);

/**
 * Why a run call failed, as the runtime classified it: whether anything was
 * sent, and the dependency code an owner can act on. Both are fixed runtime
 * vocabulary, checked here, so a stored transcript can still say why a step
 * failed without keeping any provider text.
 */
function runFailureReason(output: Record<string, unknown>): { outcome?: string; code?: string } | undefined {
  const failure = recordOf(output.actionFailure);
  if (failure === undefined) return undefined;
  const outcome = typeof failure.outcome === "string" && RUN_FAILURE_OUTCOMES.has(failure.outcome) ? failure.outcome : undefined;
  // The owner-fixable code first; otherwise the runtime's own failure code
  // (rate limited, timeout and the like), which is also fixed vocabulary.
  const rawCode = failure.dependencyFailureCode ?? recordOf(output.failure)?.code;
  const code = typeof rawCode === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(rawCode) && rawCode !== "outcome_unknown"
    ? rawCode : undefined;
  return outcome === undefined && code === undefined ? undefined
    : { ...(outcome ? { outcome } : {}), ...(code ? { code } : {}) };
}

/**
 * Tool output is model-authored arbitrary JSON, so key filtering cannot make
 * it safe. Only known display metadata schemas are projected. The rendered
 * tool lifecycle remains available for every tool, while raw output stays in
 * Eve where it is already access controlled.
 */
export function safeToolDisplay(toolName: string | undefined, value: unknown): Record<string, unknown> | undefined {
  const output = recordOf(value);
  if (output === undefined) return undefined;
  if (toolName === "bash" || toolName === "shell") return recordedToolResult(toolName, output);
  if (toolName === "run") {
    const activity = executorActivity(output);
    const connectionRecovery = connectionRecoveryDisplays(output);
    const result = recordedToolResult(toolName, output);
    const failed = output.failed === true || output.ok === false || recordOf(output.result)?.ok === false;
    const reason = failed ? runFailureReason(output) : undefined;
    const status = failed ? { failed: true, ...(reason ? { failure: reason } : {}) } : output.parked === true ? { parked: true } : {};
    return activity === undefined && result === undefined && connectionRecovery.length === 0 && Object.keys(status).length === 0 ? undefined
      : { ...result, ...(activity ? { activity } : {}), ...status, ...(connectionRecovery.length === 1 ? { connectionRecovery: connectionRecovery[0] } : connectionRecovery.length > 1 ? { connectionRecoveries: connectionRecovery } : {}) };
  }
  if (toolName === "run_skill" || toolName === "skill" || toolName === "workspace_skill") {
    const execution = recordOf(output.execution);
    if (typeof output.runId !== "string" || !/^[a-f0-9]{64}$/u.test(output.runId) || !execution) return undefined;
    const source = recordOf(output.source);
    const identifier = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,79}$/u.test(value) ? value : undefined;
    const boundedCount = (value: unknown, max: number) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
    const contract = recordOf(execution.contract);
    return {
      runId: output.runId, ok: output.ok === true,
      code: identifier(output.code), workflowState: identifier(output.workflowState),
      exitCode: boundedCount(output.exitCode, 255), brokerFailures: boundedCount(output.brokerFailures, 80),
      networkDenials: Array.isArray(output.networkDenials) ? output.networkDenials.slice(0, 30)
        .filter((host): host is string => typeof host === "string" && /^[a-z0-9.-]{3,253}$/u.test(host)) : [],
      execution: {
        name: identifier(execution.name),
        runtime: execution.runtime === "python" || execution.runtime === "node" ? execution.runtime : undefined,
        purpose: execution.purpose === "task" || execution.purpose === "diagnostic" ? execution.purpose : undefined,
        hostCapabilities: Array.isArray(execution.hostCapabilities) && execution.hostCapabilities.includes("web_search") ? ["web_search"] : [],
        contract: { commandId: identifier(contract?.commandId) }
      },
      source: {
        repository: typeof source?.repository === "string" && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u.test(source.repository) ? source.repository : undefined,
        commit: typeof source?.commit === "string" && /^[a-f0-9]{40}$/u.test(source.commit) ? source.commit : undefined
      },
      brokerRequests: Array.isArray(output.brokerRequests) ? output.brokerRequests.slice(0, 80).flatMap(value => {
        const request = recordOf(value);
        if (!request || !["http", "operation", "web_search"].includes(String(request.kind)) || boundedCount(request.id, 79) === undefined || boundedCount(request.status, 599) === undefined) return [];
        return [{ id: request.id, kind: request.kind, status: request.status, code: identifier(request.code) }];
      }) : []
    };
  }
  if (toolName === "agent" && output.status === "working" && typeof output.taskId === "string"
    && output.taskId.length > 0 && output.taskId.length <= 256) {
    return { status: "working", taskId: output.taskId };
  }
  if (toolName === "workspace") {
    const connection = connectionActionDisplay(output);
    const automationContext = output.ok === true
      && output.source === "system"
      && (output.section === "agents" || output.section === "automations")
      && (output.intent === "agent_authoring" || output.intent === "automation_authoring")
      ? { ok: true, source: "system", section: output.section, intent: output.intent }
      : undefined;
    return safeConnectionKeyCard(output)
      ?? secretRequestDisplay(toolName, output)
      ?? connectionFailureDisplay(output)
      ?? (connection === undefined ? undefined : { ...connection })
      ?? automationContext;
  }
  if (toolName === "agents" || toolName === "automation") {
    const receipt = readAgentCreationReceipt(toolName, output);
    return receipt === null ? undefined : { receipt };
  }
  if (toolName === "show_image") {
    if (output.ok === false) return { imageUnavailable: true };
    return allowDisplayFields(output, ["filename", "caption", "mediaType", "digest"], ["bytes"]);
  }
  if (toolName === "deliver_file") {
    if (output.ok === false) return { fileUnavailable: true };
    if (output.ok !== true) return undefined;
    const display = allowDisplayFields(output, ["filename", "mediaType"], ["bytes"]);
    return display === undefined ? undefined : { ok: true, ...display };
  }
  if (toolName === "site") {
    if (output.ok !== true || (output.action !== "publish" && output.action !== "restore")) return undefined;
    const display = allowDisplayFields(output, ["action", "siteId", "title", "shared"], ["version"]);
    const url = siteDisplayUrl(output.url);
    return display === undefined || url === undefined ? undefined : { ok: true, ...display, url };
  }
  if (toolName === "computer") {
    return allowDisplayFields(output, ["action", "mediaType"], ["seconds"]);
  }
  if (toolName === "browser") {
    const screenshot = recordOf(output.screenshot);
    const display = screenshot === undefined
      ? undefined
      : allowDisplayFields(screenshot, ["mediaType"], ["bytes", "width", "height"]);
    const activity = browserActivityText(output.activity);
    const projected: Record<string, unknown> = {
      ...(activity === undefined ? {} : { activity }),
      ...(display === undefined ? {} : { screenshot: display })
    };
    if (output.ok === true && output.code === "closed") {
      projected.ok = true;
      projected.code = "closed";
    }
    if (output.ok === false) {
      projected.ok = false;
      // Preserve sign-in requests so the chat card survives reload. Provider
      // diagnostics and page content stay in Eve.
      const code = text(output.code);
      if (code !== undefined && ["browser_sign_in_required", "browser_login_removed", "waiting_for_sign_in", "sign_in_form_not_found", "sign_in_first", "browser_observation_unavailable", "connection_discovery_required", "outcome_unknown"].includes(code)) projected.code = code;
      if (code === "browser_control_unavailable" && output.browserOutcomeUnknown === false) {
        projected.code = code;
        projected.browserOutcomeUnknown = false;
      }
      if (["browser_sign_in_required", "browser_login_removed", "waiting_for_sign_in"].includes(code ?? "") && typeof output.browserOrigin === "string") {
        try {
          const origin = new URL(output.browserOrigin);
          if (["http:", "https:"].includes(origin.protocol) && !origin.username && !origin.password) projected.browserOrigin = origin.origin;
        } catch { /* Keep the request without an invalid website hint. */ }
      }
      if (output.code === "outcome_unknown" && output.reason === "cancelled") projected.reason = "cancelled";
    }
    return Object.keys(projected).length === 0 ? undefined : projected;
  }
  if (toolName === "web_search") {
    const sources = webSearchSources(output);
    return sources.length === 0 ? undefined : { sources };
  }
  return undefined;
}

/** Keeps the card layout and lookup id, but never a value entered into it. */
function safeConnectionKeyCard(output: Record<string, unknown>): Record<string, unknown> | undefined {
  const attempt = text(output.attempt);
  const service = text(output.service);
  if (
    output.ok !== true
    || output.status !== "needs_key"
    || attempt === undefined
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(attempt)
    || service === undefined
    || !/^[A-Za-z0-9_-]{1,64}$/u.test(service)
    || !Array.isArray(output.fields)
    || output.fields.length === 0
    || output.fields.length > 4
  ) return undefined;

  const names = new Set<string>();
  const fields: Record<string, unknown>[] = [];
  for (const value of output.fields) {
    const field = recordOf(value);
    const name = text(field?.name);
    const label = safeConnectionLabel(field?.label);
    if (
      field === undefined
      || name === undefined
      || !/^[A-Za-z0-9_.-]{1,64}$/u.test(name)
      || names.has(name)
      || label === undefined
    ) return undefined;
    names.add(name);

    let options: Record<string, string>[] | undefined;
    if (field.options !== undefined) {
      if (!Array.isArray(field.options) || field.options.length === 0 || field.options.length > 20) return undefined;
      const optionValues = new Set<string>();
      options = [];
      for (const value of field.options) {
        const option = recordOf(value);
        const optionValue = text(option?.value);
        const optionLabel = safeConnectionLabel(option?.label);
        if (
          option === undefined
          || optionValue === undefined
          || !/^[A-Za-z0-9_.-]{1,64}$/u.test(optionValue)
          || optionValues.has(optionValue)
          || optionLabel === undefined
        ) return undefined;
        optionValues.add(optionValue);
        options.push({ value: optionValue, label: optionLabel });
      }
    }

    const defaultValue = options === undefined
      ? undefined
      : text(field.defaultValue);
    fields.push({
      name,
      label,
      ...(field.secret === false ? { secret: false } : {}),
      ...(options === undefined ? {} : { options }),
      ...(defaultValue !== undefined && options?.some((option) => option.value === defaultValue)
        ? { defaultValue }
        : {})
    });
  }

  return { ok: true, status: "needs_key", service, attempt, fields,
    ...(output.scope === "workspace" || output.scope === "personal" ? { scope: output.scope } : {}) };
}

function safeConnectionLabel(value: unknown): string | undefined {
  const label = safeDisplayText(value)?.trim();
  return label === undefined || label.length === 0 || label.length > 120 ? undefined : label;
}

function allowDisplayFields(
  source: Record<string, unknown>,
  stringFields: readonly string[],
  numberFields: readonly string[]
): Record<string, unknown> | undefined {
  const projected: Record<string, unknown> = {};
  for (const field of stringFields) {
    const value = safeDisplayText(source[field]);
    if (value !== undefined) projected[field] = value;
  }
  for (const field of numberFields) {
    const value = source[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) projected[field] = value;
  }
  return Object.keys(projected).length === 0 ? undefined : projected;
}

/** A published site's link: a bare https origin, which carries nothing but the host. */
function siteDisplayUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function safeDisplayText(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (/^data:|^blob:/i.test(value)) return undefined;
  if (/\bBearer\s+\S+/i.test(value)) return undefined;
  if (/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/.test(value)) return undefined;
  if (/https?:\/\/\S+/i.test(value)) return undefined;
  return value;
}

function displayFailureMessage(data: Record<string, unknown> | undefined): string | undefined {
  const upstreamMessage = safeDisplayText(recordOf(data?.details)?.upstreamMessage);
  return upstreamMessage === undefined
    ? safeDisplayText(data?.message)
    : `Your model provider couldn't complete this response: ${upstreamMessage}`;
}

function safeFailureCode(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value) ? value : fallback;
}

function safeError(value: unknown): Record<string, unknown> | undefined {
  const error = recordOf(value);
  if (error === undefined) return undefined;
  const code = text(error.code);
  const message = safeDisplayText(error.message);
  return code === undefined && message === undefined ? undefined : {
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message })
  };
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function assistantText(value: string): string {
  return stripModelCitationTokens(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Eve resumes from a settled approval as a new run sequence without opening a
 * turn, so those events carry an empty turn id. The sequence is the only handle
 * on that work, and Eve itself names such a turn `turn_<sequence>` when it
 * cancels one.
 */
export function eventTurnId(data: Record<string, unknown> | undefined): string | undefined {
  const turnId = text(data?.turnId);
  if (turnId !== "") return turnId;
  const sequence = nonnegativeInteger(data?.sequence);
  return sequence === undefined ? undefined : `turn_${sequence}`;
}

/**
 * The console's direct stop aborts the model call itself, which eve records as
 * a failed turn naming the stop; the member asked for that, so it is stored as
 * the cancellation it was rather than a failure.
 */
function isMemberStopFailure(data: Record<string, unknown> | undefined): boolean {
  return isMemberStopFailureData(data);
}

function nonemptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonnegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function atField(event: ProjectionEvent): Record<string, unknown> {
  return typeof event.meta?.at === "string" ? { at: event.meta.at } : {};
}

function dateOrNull(value: string | undefined): Date | null {
  if (value === undefined) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date;
}

async function writeForActiveTenant(input: TerminalTurnWrite): Promise<TerminalTurnWriteOutcome> {
  const outcome = await withActiveTenant(input.orgId, (tenant) =>
    withTenant(tenant, () => writeTerminalTranscriptTurn(input))
  );
  return outcome ?? { status: "missing_chat", payloadBytes: 0 };
}

async function appendLateEndingsForActiveTenant(input: Parameters<LateEndingWriter>[0]): Promise<void> {
  await withActiveTenant(input.orgId, (tenant) => withTenant(tenant, () => appendChatLogLateEndings(input)));
}

const projectionBuffer = new TerminalTurnProjectionBuffer(writeForActiveTenant, MAX_TRACKED_SESSIONS,
  appendLateEndingsForActiveTenant,
  async input => await withActiveTenant(input.orgId, tenant => withTenant(tenant, () => writeActiveTranscriptTurn(input))) ?? { status: "skipped" },
  async input => await withActiveTenant(input.orgId, tenant => withTenant(tenant, () => readActiveTranscriptTurn(input))) ?? null);

export function rememberTranscriptProjectionScope(sessionId: string, orgId: string, environment: string, telemetrySession?: SessionEventScope): void {
  projectionBuffer.rememberScope(sessionId, orgId, environment, telemetrySession);
}

/** Whether a turn another process started was left to the stream rebuild because nothing was saved for it. */
export function transcriptTurnWithoutSavedProgress(sessionId: string, turnId: string): boolean {
  return projectionBuffer.withoutSavedProgress(sessionId, turnId);
}

export function recordTranscriptProjectionEvent(sessionId: string, event: ProjectionEvent): boolean {
  return projectionBuffer.record(sessionId, event);
}

export function flushTranscriptTurnProjections(sessionId: string): Promise<{ pending: number }> {
  return projectionBuffer.flush(sessionId);
}

export function drainTranscriptTurnProjections(sessionId: string): Promise<{ pending: number }> {
  return projectionBuffer.drain(sessionId);
}

export function forgetTranscriptTurnProjections(sessionId: string): void {
  projectionBuffer.forget(sessionId);
}

export function pendingTranscriptTurnProjections(sessionId: string): number {
  return projectionBuffer.pending(sessionId);
}
