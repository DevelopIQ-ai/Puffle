import {
  eventTurnId,
  projectionEvents,
  EMPTY_TRANSCRIPT_TURN_REDUCER_STATE,
  reduceTranscriptTurnProjectionSlice as reduceTranscriptTurnSlice,
  type IgnoredTurnEnding,
  type IndexedProjectionEvent,
  type ProjectionEvent,
  type ReducedTerminalTurn,
  type TranscriptTurnReducerState
} from "./transcript-turn-projection.ts";
import {
  appendChatLogLateEndings,
  claimTranscriptTurnBackfill,
  checkpointTranscriptTurnBackfillSource,
  getTranscriptTurnBackfillBoundary,
  loadTranscriptTurnBackfillStagedTurns,
  markTranscriptTurnBackfillFailure,
  releaseTranscriptTurnBackfill,
  publishTranscriptTurnBackfillSlice,
  stageTranscriptTurnBackfillSlice,
  TERMINAL_TURN_PROJECTION_VERSION,
  type StaleCoverageReplacement,
  type TranscriptTurnBackfillClaim,
  type TranscriptTurnBackfillCommitOutcome
} from "@puffle/memory";
import { Client } from "eve/client";
import { TranscriptStreamProjector, transcriptStreamCheckpoint, transcriptWireRecords, type TranscriptStreamCheckpoint } from "./transcript-stream-events.ts";

/** Inconsistencies a repair slice tolerated instead of failing on. Content free. */
export interface TranscriptRepairAnomalies {
  readonly ignoredEndings: readonly IgnoredTurnEnding[];
  readonly staleCoverage?: StaleCoverageReplacement;
}

export {
  EMPTY_TRANSCRIPT_TURN_REDUCER_STATE,
  reduceTranscriptTurnSlice,
  type IndexedProjectionEvent,
  type ReducedTerminalTurn,
  type TranscriptTurnReducerState
};

export interface TranscriptEventSlice {
  readonly events: readonly IndexedProjectionEvent[];
  readonly nextEventIndex: number;
  readonly sourceCheckpoint?: TranscriptStreamCheckpoint;
}

export interface TranscriptEventSource {
  captureTail(sourceSessionId: string): Promise<number>;
  readSlice(input: {
    readonly sourceSessionId: string;
    readonly startIndex: number;
    readonly capturedTailIndex: number;
    readonly maxEvents: number;
    readonly maxBytes: number;
    readonly sourceCheckpoint?: unknown;
  }): Promise<TranscriptEventSlice>;
}

export interface TranscriptBackfillStore {
  readonly boundary?: typeof getTranscriptTurnBackfillBoundary;
  readonly claim: typeof claimTranscriptTurnBackfill;
  readonly loadStaged: typeof loadTranscriptTurnBackfillStagedTurns;
  readonly stage: typeof stageTranscriptTurnBackfillSlice;
  readonly checkpointSource?: typeof checkpointTranscriptTurnBackfillSource;
  readonly publish: typeof publishTranscriptTurnBackfillSlice;
  readonly fail: typeof markTranscriptTurnBackfillFailure;
  readonly release: typeof releaseTranscriptTurnBackfill;
  /** Saves a turn's later failure to the chat log. A store without it skips them. */
  readonly appendLateEndings?: typeof appendChatLogLateEndings;
}

export interface TranscriptBackfillDiagnostic {
  readonly phase: "boundary" | "capture_tail" | "claim" | "source_read" | "load_staged" | "reduce" | "stage" | "publish";
  readonly outcome: "succeeded" | "failed";
  readonly durationMs: number;
  readonly sourceUpdatedAt?: string;
  readonly capturedTailIndex?: number;
  readonly nextEventIndex?: number;
  readonly recoveryGeneration?: number;
  readonly publicationCursor?: number;
  readonly eventsRead?: number;
}

export const TRANSCRIPT_BACKFILL_LIMITS = Object.freeze({
  maxEvents: Object.freeze({ default: 200, maximum: 1_000 }),
  maxBytes: Object.freeze({ default: 1024 * 1024, maximum: 16 * 1024 * 1024 }),
  leaseSeconds: Object.freeze({ default: 60, maximum: 15 * 60 })
});

/** Runs one bounded canonical reconciliation slice for one trusted source. */
export async function reconcileTranscriptTurnSlice(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly source: TranscriptEventSource;
  readonly capturedTailIndex?: number;
  readonly store?: TranscriptBackfillStore;
  readonly projectionVersion?: number;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  readonly leaseSeconds?: number;
  readonly batchSignal?: AbortSignal;
  readonly onDiagnostic?: (diagnostic: TranscriptBackfillDiagnostic) => void;
}): Promise<{
  readonly status: TranscriptTurnBackfillClaim["status"] | TranscriptTurnBackfillCommitOutcome;
  readonly eventsRead: number;
  readonly turnsProjected: number;
  readonly sourceAdvanced?: boolean;
  readonly nextEventIndex?: number;
  readonly anomalies?: TranscriptRepairAnomalies;
}> {
  const projectionVersion = input.projectionVersion ?? TERMINAL_TURN_PROJECTION_VERSION;
  const maxEvents = boundedInteger(
    "maxEvents",
    input.maxEvents ?? TRANSCRIPT_BACKFILL_LIMITS.maxEvents.default,
    1,
    TRANSCRIPT_BACKFILL_LIMITS.maxEvents.maximum
  );
  const maxBytes = boundedInteger(
    "maxBytes",
    input.maxBytes ?? TRANSCRIPT_BACKFILL_LIMITS.maxBytes.default,
    1,
    TRANSCRIPT_BACKFILL_LIMITS.maxBytes.maximum
  );
  const leaseSeconds = boundedInteger(
    "leaseSeconds",
    input.leaseSeconds ?? TRANSCRIPT_BACKFILL_LIMITS.leaseSeconds.default,
    1,
    TRANSCRIPT_BACKFILL_LIMITS.leaseSeconds.maximum
  );
  const store = input.store ?? defaultBackfillStore;
  const measure = async <T>(phase: TranscriptBackfillDiagnostic["phase"], work: () => T | Promise<T>,
    progress?: (result: T) => Partial<TranscriptBackfillDiagnostic>): Promise<T> => {
    if (input.onDiagnostic === undefined) return work();
    const started = performance.now();
    let outcome: TranscriptBackfillDiagnostic["outcome"] = "failed";
    let result: T | undefined;
    try {
      result = await work();
      outcome = "succeeded";
      return result;
    } finally {
      try {
        input.onDiagnostic({ phase, outcome, durationMs: performance.now() - started,
          ...(outcome === "succeeded" && progress !== undefined ? progress(result as T) : {}) });
      } catch { /* Diagnostics cannot change recovery. */ }
    }
  };
  if ([store.loadStaged, store.stage, store.publish].some((method) => typeof method !== "function")) {
    throw new Error("transcript backfill staging methods must be configured together");
  }
  const expectedBoundary = input.capturedTailIndex === undefined
    ? await measure("boundary", () => store.boundary?.({ ...input, projectionVersion }), boundary =>
      boundary?.updatedAt === undefined ? {} : { sourceUpdatedAt: boundary.updatedAt }) ?? undefined
    : undefined;
  const capturedTailIndex = input.capturedTailIndex
    ?? await measure("capture_tail", () => input.source.captureTail(input.sourceSessionId), tail => ({ capturedTailIndex: tail }));
  if (!Number.isSafeInteger(capturedTailIndex) || capturedTailIndex < -1) {
    throw new Error("Eve returned an invalid transcript tail");
  }
  const claim = await measure("claim", () => store.claim({
    orgId: input.orgId,
    environment: input.environment,
    chatSessionId: input.chatSessionId,
    sourceSessionId: input.sourceSessionId,
    projectionVersion,
    capturedTailIndex,
    expectedBoundary,
    leaseSeconds
  }), claim => claim.status === "claimed" ? {
    capturedTailIndex: claim.capturedTailIndex, nextEventIndex: claim.nextEventIndex,
    recoveryGeneration: claim.recoveryGeneration, publicationCursor: claim.publicationCursor
  } : {});
  if (claim.status !== "claimed") return { status: claim.status, eventsRead: 0, turnsProjected: 0 };

  let phase: "source_read" | "source_validation" | "reducer" | "commit" = "source_read";
  let eventIndex = claim.nextEventIndex;
  try {
    if (claim.phase === "publishing") {
      phase = "commit";
      const published = await measure("publish", () => store.publish({
        orgId: input.orgId,
        environment: input.environment,
        chatSessionId: input.chatSessionId,
        sourceSessionId: input.sourceSessionId,
        projectionVersion,
        recoveryGeneration: claim.recoveryGeneration,
        leaseToken: claim.leaseToken,
        leaseEpoch: claim.leaseEpoch,
        maxTurns: maxEvents,
        capturedTailIndex,
        expectedBoundary
      }));
      // Publishing a frozen prefix is not completion at a newer observed tail.
      const status = published.status === "ready" && claim.capturedTailIndex < capturedTailIndex
        ? "partial" : published.status;
      return { status, eventsRead: 0, turnsProjected: published.turnsPublished, nextEventIndex: claim.nextEventIndex,
        ...(published.staleCoverage === undefined ? {} : {
          anomalies: { ignoredEndings: [], staleCoverage: published.staleCoverage }
        }) };
    }
    const slice = await measure("source_read", () => input.source.readSlice({
      sourceSessionId: input.sourceSessionId,
      startIndex: claim.nextEventIndex,
      capturedTailIndex: claim.capturedTailIndex,
      maxEvents,
      maxBytes,
      sourceCheckpoint: (claim.reducerState as { sourceCheckpoint?: unknown }).sourceCheckpoint
    }), slice => ({ eventsRead: slice.events.length, nextEventIndex: slice.nextEventIndex }));
    phase = "source_validation";
    const previousSourceIndex = transcriptStreamCheckpoint((claim.reducerState as { sourceCheckpoint?: unknown }).sourceCheckpoint)?.nextIndex ?? 0;
    if (slice.events.length === 0 && slice.nextEventIndex === claim.nextEventIndex && slice.sourceCheckpoint !== undefined
      && slice.sourceCheckpoint.nextIndex > previousSourceIndex && slice.sourceCheckpoint.nextIndex <= claim.nextEventIndex
      && store.checkpointSource !== undefined) {
      phase = "commit";
      const status = await store.checkpointSource({ orgId: input.orgId, environment: input.environment,
        chatSessionId: input.chatSessionId, sourceSessionId: input.sourceSessionId, projectionVersion,
        recoveryGeneration: claim.recoveryGeneration, leaseToken: claim.leaseToken, leaseEpoch: claim.leaseEpoch,
        expectedStartIndex: claim.nextEventIndex, expectedSourceIndex: previousSourceIndex,
        nextSourceIndex: slice.sourceCheckpoint.nextIndex, sourceCheckpoint: slice.sourceCheckpoint });
      return { status, eventsRead: 0, turnsProjected: 0, sourceAdvanced: status === "partial", nextEventIndex: claim.nextEventIndex };
    }
    let expectedIndex = claim.nextEventIndex;
    const discontinuousEvent = slice.events.find(entry => {
      const endIndex = entry.endIndex ?? entry.index;
      const invalid = entry.index !== expectedIndex || !Number.isSafeInteger(endIndex) || endIndex < entry.index
        || endIndex !== entry.index && entry.event.type !== "puffle.native.progress-skip";
      expectedIndex = endIndex + 1;
      return invalid;
    });
    const eventPastTail = slice.events.find((entry) => (entry.endIndex ?? entry.index) > claim.capturedTailIndex);
    eventIndex = discontinuousEvent?.index
      ?? eventPastTail?.index
      ?? slice.events.at(-1)?.index
      ?? claim.nextEventIndex;
    if (slice.events.length === 0 || slice.nextEventIndex <= claim.nextEventIndex) {
      throw new TranscriptBackfillSourceError("source_incomplete");
    }
    if (slice.nextEventIndex !== expectedIndex || eventPastTail !== undefined || discontinuousEvent !== undefined
      || slice.nextEventIndex > claim.capturedTailIndex + 1) {
      throw new TranscriptBackfillSourceError("source_noncontiguous");
    }
    phase = "reducer";
    eventIndex = slice.events[0]?.index ?? claim.nextEventIndex;
    const stagedTurns = await measure("load_staged", () => store.loadStaged({
      orgId: input.orgId,
      environment: input.environment,
      sourceSessionId: input.sourceSessionId,
      projectionVersion,
      recoveryGeneration: claim.recoveryGeneration,
      turnIds: projectionTurnIds(slice.events)
    }));
    const reduced = await measure("reduce", () => reduceTranscriptTurnSlice({
      state: claim.reducerState,
      events: slice.events,
      finalization: "captured-boundary",
      stagedTurns,
      stopRequestedSequence: expectedBoundary?.stopRequestedSequence
    }));
    phase = "commit";
    eventIndex = reduced.stagedTurns.at(-1)?.sourceEndIndex ?? eventIndex;
    // Later endings are saved before the checkpoint moves past their events:
    // a failed save fails this slice, and the retry reads the same events
    // again. An ending saved twice keeps one entry, and one saved before its
    // reply is published is not drawn until the reply is.
    await appendLateEndings(store, input, reduced.ignoredEndings);
    const status = await measure("stage", () => store.stage({
      orgId: input.orgId,
      environment: input.environment,
      chatSessionId: input.chatSessionId,
      sourceSessionId: input.sourceSessionId,
      projectionVersion,
      recoveryGeneration: claim.recoveryGeneration,
      leaseToken: claim.leaseToken,
      leaseEpoch: claim.leaseEpoch,
      expectedStartIndex: claim.nextEventIndex,
      nextEventIndex: slice.nextEventIndex,
      reducerState: { ...reduced.state, ...(slice.sourceCheckpoint === undefined ? {} : { sourceCheckpoint: slice.sourceCheckpoint }) },
      turns: reduced.stagedTurns.map((turn) => {
        if (turn.sourceStartIndex === null) {
          throw new Error("historical terminal turn is missing its source start index");
        }
        return { ...turn, sourceStartIndex: turn.sourceStartIndex };
      })
    }));
    return {
      status,
      eventsRead: slice.events.length,
      turnsProjected: reduced.stagedTurns.length,
      nextEventIndex: slice.nextEventIndex,
      ...(reduced.ignoredEndings.length === 0 ? {} : { anomalies: { ignoredEndings: reduced.ignoredEndings } })
    };
  } catch (cause) {
    if (phase === "source_read" && input.batchSignal?.aborted
      && cause instanceof TranscriptBackfillSourceError && cause.code === "source_timeout") {
      const released = await store.release({
        orgId: input.orgId,
        environment: input.environment,
        sourceSessionId: input.sourceSessionId,
        projectionVersion,
        leaseToken: claim.leaseToken,
        leaseEpoch: claim.leaseEpoch
      });
      return { status: released ? "partial" : "lease_lost", eventsRead: 0,
        turnsProjected: 0, nextEventIndex: claim.nextEventIndex };
    }
    console.warn("terminal turn reconciliation failed", {
      eventIndex,
      exceptionType: cause instanceof Error ? cause.name : typeof cause,
      message: contentFreeErrorMessage(cause),
      phase
    });
    await store.fail({
      orgId: input.orgId,
      environment: input.environment,
      sourceSessionId: input.sourceSessionId,
      projectionVersion,
      leaseToken: claim.leaseToken,
      leaseEpoch: claim.leaseEpoch,
      errorCode: errorCode(cause)
    }).catch(() => false);
    // Tag the rethrown error so an incident report can name where it died.
    if (cause instanceof Error) {
      const thrown = cause as TranscriptBackfillThrownError;
      thrown.transcriptCode = errorCode(cause);
      thrown.transcriptPhase = phase;
      thrown.transcriptEventIndex = eventIndex;
    }
    throw cause;
  }
}

function projectionTurnIds(events: readonly IndexedProjectionEvent[]): string[] {
  return events.flatMap(({ event }) => projectionEvents(event)).flatMap(event => {
    if (typeof event.data !== "object" || event.data === null || Array.isArray(event.data)) return [];
    const turnId = eventTurnId(event.data as Record<string, unknown>);
    return turnId === undefined ? [] : [turnId];
  });
}

/** Reads Eve directly with the same authenticated session stream contract. */
export class EveHttpTranscriptEventSource implements TranscriptEventSource {
  private readonly client: Client;
  private readonly requestTimeoutMs: number;
  private readonly diagnosticTraceId?: string;
  private readonly signal?: AbortSignal;
  private projection?: { readonly sessionId: string; readonly projector: TranscriptStreamProjector };

  constructor(options: {
    readonly host: string;
    readonly bearer: string;
    readonly orgId: string;
    readonly requestTimeoutMs?: number;
    readonly diagnosticTraceId?: string;
    readonly signal?: AbortSignal;
  }) {
    this.diagnosticTraceId = options.diagnosticTraceId;
    this.signal = options.signal;
    this.requestTimeoutMs = boundedInteger(
      "requestTimeoutMs",
      options.requestTimeoutMs ?? 120_000,
      50,
      5 * 60_000
    );
    this.client = new Client({
      baseUrl: options.host,
      auth: { bearer: options.bearer },
      headers: {
        "x-puffle-org": options.orgId,
        ...(options.diagnosticTraceId === undefined ? {} : { "x-puffle-repair-trace": options.diagnosticTraceId })
      },
      redirect: "error"
    });
  }

  async captureTail(sourceSessionId: string): Promise<number> {
    const path = `/eve/v1/session/${encodeURIComponent(sourceSessionId)}/stream?startIndex=0&includeTailIndex=1&follow=0`;
    const response = await this.client.fetch(path, {
      cache: "no-store",
      signal: this.requestSignal()
    }).catch((cause: unknown) => {
      if (isTimeout(cause)) throw new TranscriptBackfillSourceError("source_timeout");
      throw cause;
    });
    try {
      if (!response.ok) {
        if (this.diagnosticTraceId !== undefined) {
          console.info(JSON.stringify({
            event: "transcript_repair_eve_response",
            traceId: this.diagnosticTraceId,
            status: response.status,
            contentType: response.headers.get("content-type")
          }));
        }
        throw new TranscriptBackfillSourceError(sourceStatusCode(response.status));
      }
      const value = response.headers.get("x-eve-stream-tail-index");
      if (value === null || !/^-?\d+$/.test(value)) {
        throw new TranscriptBackfillSourceError("source_tail_missing");
      }
      const tail = Number(value);
      if (!Number.isSafeInteger(tail) || tail < -1) {
        throw new TranscriptBackfillSourceError("source_tail_invalid");
      }
      return tail;
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  }

  async readSlice(input: {
    readonly sourceSessionId: string;
    readonly startIndex: number;
    readonly capturedTailIndex: number;
    readonly maxEvents: number;
    readonly maxBytes: number;
    readonly sourceCheckpoint?: unknown;
  }): Promise<TranscriptEventSlice> {
    const events: IndexedProjectionEvent[] = [];
    let nextEventIndex = input.startIndex;
    const signal = this.requestSignal();
    const checkpoint = transcriptStreamCheckpoint(input.sourceCheckpoint);
    if (checkpoint !== undefined && checkpoint.nextIndex > input.startIndex) throw new Error("eve_stream_invalid_checkpoint");
    const cached = this.projection?.sessionId === input.sourceSessionId && this.projection.projector.nextIndex <= input.startIndex
      && this.projection.projector.nextIndex >= (checkpoint?.nextIndex ?? 0)
      ? this.projection.projector : undefined;
    const projector = cached ?? new TranscriptStreamProjector();
    const readAt = (startIndex: number) => this.client.fetch(
      `/eve/v1/session/${encodeURIComponent(input.sourceSessionId)}/stream?startIndex=${startIndex}&follow=0`, { cache: "no-store", signal });
    let initialProjectionIndex = projector.nextIndex;
    let bytes = 0;
    let prefixRecords = 0;
    try {
    if (cached === undefined && checkpoint !== undefined) {
      const positions = [...new Set(checkpoint.owners.flatMap(owner => owner.positions))].sort((a, b) => a - b);
      const records: { index: number; value: unknown }[] = [];
      for (let offset = 0; offset < positions.length; offset += 8) {
        records.push(...await Promise.all(positions.slice(offset, offset + 8).map(async index => {
          const response = await readAt(index);
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new TranscriptBackfillSourceError(sourceStatusCode(response.status));
          }
          for await (const record of transcriptWireRecords(response, { signal })) {
            if (record.value !== null && typeof record.value === "object" && "$eve" in record.value) {
              if (record.value.$eve === "position" && Reflect.get(record.value, "next") !== index) throw new TranscriptBackfillSourceError("source_incomplete");
              continue;
            }
            return { index, value: record.value };
          }
          throw new TranscriptBackfillSourceError("source_incomplete");
        })));
      }
      projector.restore(checkpoint, records);
    }
    initialProjectionIndex = projector.nextIndex;
      let response = await readAt(cached !== undefined || checkpoint !== undefined ? projector.nextIndex : input.startIndex);
      if (response.ok && cached === undefined && checkpoint === undefined && input.startIndex > 0) {
        const version = response.headers.get("x-eve-stream-version");
        if (version === "25" || version === "26") { projector.startLegacyAt(input.startIndex); initialProjectionIndex = input.startIndex; }
        else {
          await response.body?.cancel().catch(() => undefined);
          response = await readAt(0);
        }
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new TranscriptBackfillSourceError(sourceStatusCode(response.status));
      }
      this.projection = { sessionId: input.sourceSessionId, projector };
      for await (const record of transcriptWireRecords(response, { signal })) {
        if (projector.nextIndex > input.capturedTailIndex) break;
        if (projector.nextIndex < input.startIndex && prefixRecords > 0
          && (prefixRecords >= input.maxEvents || bytes + record.bytes > input.maxBytes)) break;
        if (projector.nextIndex >= input.startIndex && events.length > 0
          && (events.length >= input.maxEvents || bytes + record.bytes > input.maxBytes)) break;
        bytes += record.bytes;
        const entry = projector.append(record.value, input.capturedTailIndex);
        if (entry === undefined) continue;
        prefixRecords++;
        if ((entry.endIndex ?? entry.index) < input.startIndex) continue;
        const indexed = { ...entry, index: Math.max(entry.index, input.startIndex) };
        const previous = events.at(-1);
        if (indexed.event.type === "puffle.native.progress-skip" && previous?.event.type === "puffle.native.progress-skip"
          && (previous.endIndex ?? previous.index) + 1 === indexed.index) {
          events[events.length - 1] = { ...previous, endIndex: indexed.endIndex ?? indexed.index };
        } else events.push(indexed);
        nextEventIndex = (entry.endIndex ?? entry.index) + 1;
        if (events.length >= input.maxEvents || nextEventIndex > input.capturedTailIndex) break;
      }
    } catch (cause) {
      if (!isTimeout(cause) && !signal.aborted) throw cause;
      if (events.length === 0 && projector.nextIndex <= initialProjectionIndex) throw new TranscriptBackfillSourceError("source_timeout");
      // Commit the complete prefix so the next slice resumes after it.
    }
    const sourceCheckpoint = projector.checkpoint();
    if (events.length === 0 && sourceCheckpoint !== undefined && sourceCheckpoint.nextIndex > initialProjectionIndex) {
      return { events, nextEventIndex, sourceCheckpoint };
    }
    if (events.length === 0 && signal.aborted) {
      throw new TranscriptBackfillSourceError("source_timeout");
    }
    if (nextEventIndex <= input.capturedTailIndex && events.length === 0) {
      throw new TranscriptBackfillSourceError("source_incomplete");
    }
    return { events, nextEventIndex, ...(sourceCheckpoint === undefined ? {} : { sourceCheckpoint }) };
  }

  private requestSignal(): AbortSignal {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    return this.signal === undefined ? timeout : AbortSignal.any([this.signal, timeout]);
  }
}

function isTimeout(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "TimeoutError";
}

export class TranscriptBackfillSourceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "TranscriptBackfillSourceError";
  }
}

/** Extra fields reconcile tags onto a rethrown error so incidents can name the failure. */
export interface TranscriptBackfillThrownError extends Error {
  transcriptCode?: string;
  transcriptPhase?: "source_read" | "source_validation" | "reducer" | "commit";
  transcriptEventIndex?: number;
}

function sourceStatusCode(status: number): string {
  if (status === 401 || status === 403) return "source_unauthorized";
  if (status === 404) return "source_missing";
  // Eve answers 410 session_expired once a session's history is gone for good.
  if (status === 410) return "source_expired";
  if (status === 429) return "source_rate_limited";
  return status >= 500 ? "source_unavailable" : "source_rejected";
}

function errorCode(cause: unknown): string {
  return cause instanceof TranscriptBackfillSourceError ? cause.code : "reconciliation_failed";
}

function contentFreeErrorMessage(cause: unknown): string {
  if (cause instanceof TranscriptBackfillSourceError) return cause.message;
  if (cause instanceof Error
    && cause.message === "conflicting terminal turn projection for the same immutable identity") {
    return cause.message;
  }
  return "unexpected reconciliation error";
}

function boundedInteger(name: string, value: number, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

/**
 * Every repair path, the console route and background recovery, saves the
 * endings a slice set aside. Only later failures become chat log entries. A
 * failed save throws, so the slice does not advance past its events.
 */
async function appendLateEndings(
  store: TranscriptBackfillStore,
  input: { readonly orgId: string; readonly environment: string; readonly chatSessionId: string; readonly sourceSessionId: string },
  ignored: readonly IgnoredTurnEnding[]
): Promise<void> {
  if (ignored.length === 0 || store.appendLateEndings === undefined) return;
  await store.appendLateEndings({
    orgId: input.orgId,
    environment: input.environment,
    chatSessionId: input.chatSessionId,
    endings: ignored.map((ending) => ({
      sourceSessionId: input.sourceSessionId,
      turnId: ending.turnId,
      turnSequence: ending.turnSequence,
      state: ending.ignored,
      at: ending.at === null ? null : new Date(ending.at),
      ...(ending.terminal === undefined ? {} : { terminal: ending.terminal })
    }))
  });
}

const defaultBackfillStore: TranscriptBackfillStore = {
  boundary: getTranscriptTurnBackfillBoundary,
  claim: claimTranscriptTurnBackfill,
  loadStaged: loadTranscriptTurnBackfillStagedTurns,
  stage: stageTranscriptTurnBackfillSlice,
  checkpointSource: checkpointTranscriptTurnBackfillSource,
  publish: publishTranscriptTurnBackfillSlice,
  fail: markTranscriptTurnBackfillFailure,
  release: releaseTranscriptTurnBackfill,
  appendLateEndings: appendChatLogLateEndings
};
