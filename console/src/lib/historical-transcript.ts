import { dispatchChatTrace } from "./chat-trace-events";
import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";
import type { TranscriptMessage as EveMessage, TranscriptPart as EveMessagePart } from "./transcript-message";
import { isGoalDispatchMarker } from "../../../agent/lib/goal-dispatch-marker.ts";
import { hasEmptyDeliverySentinel } from "../../../agent/lib/empty-delivery.ts";
import { browserActivityText } from "../../../agent/lib/browser-activity.ts";
import { toolActivityInput } from "../../../agent/lib/tool-activity.ts";
import { JOB_ID_PATTERN } from "../../../agent/lib/bash-command.ts";
import type { TerminalTurnPayload, TerminalTurnState } from "@puffle/memory";
import type { ChatRun, ConsoleApiSessionToken } from "./console-api";
import { continuationContextWindowReady, hasPartialStreamPrefix, isMemberStopFailure, loadContinuationContext, messageDeliveryIds, messageText, messageTimestampsFromEvents, projectionTurnId, projectMessages, runsFromEvents, searchTextFromMessages, turnMedia, turnSeconds } from "./eve-chat";
import { recoverChatRead, waitForChatReadRecovery } from "./chat-read-recovery";
import { connectionKeyDisplay } from "../../../agent/lib/connection-key-display";
import { storedTurnWait, waitedUntil } from "../../../agent/lib/turn-waits";
import { secretRequestDisplay } from "../../../agent/lib/secret-request-display";
import { webSearchSources } from "../../../agent/lib/web-search-sources";
import { stripModelCitationTokens } from "./channel-message";
import type { ChatOpenPerformance } from "./chat-open-performance";
import { resolveSessionToken, sessionTokenNeedsRefresh } from "./session-auth";

export type HistoricalTranscriptPhase =
  | "idle"
  | "loading"
  | "loaded"
  | "beginning"
  | "incomplete"
  | "retryable_failure"
  | "cancelled";

export interface HistoricalTranscriptTurn {
  readonly id: string;
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly turnSequence: number;
  readonly sourceTurnSequence?: number;
  readonly state: TerminalTurnState | "running";
  readonly terminalAt: string | null;
  /** Current-source revision proved by a settled canonical checkpoint. */
  readonly authoritativeAt?: string;
  readonly payload: TerminalTurnPayload;
  readonly payloadBytes: number;
  /** A later ending of a turn that already ended, read from the chat log. Never replayed. */
  readonly laterEnding?: true;
}

/** A failure recorded after a reply ended, drawn as one line under that reply. */
export interface HistoricalLaterEnding {
  /** The reply's message turn id, as replay names it. */
  readonly turnId: string;
  readonly state: TerminalTurnState;
  readonly at: string | null;
  readonly code?: string;
  readonly message?: string;
}

interface HistoricalTranscriptBase {
  readonly sessionId: string;
  readonly tenantKey: string;
  readonly cursor: string | null;
  readonly refreshCursor?: string | null;
  readonly seenTurnIds: readonly string[];
  /** Compact server rows retained for the browser cache, without raw token events. */
  readonly turns: readonly HistoricalTranscriptTurn[];
  readonly messages: readonly EveMessage[];
  /** Stored messages from sessions the current Eve session did not live through. */
  readonly continuationMessages: readonly EveMessage[];
  /** Later failures of replies in this transcript, from the chat log. */
  readonly laterEndings?: readonly HistoricalLaterEnding[];
  /** A contiguous, freshly verified suffix, separate from cached display rows. */
  readonly preparedContext?: {
    readonly scope: HistoricalContextScope;
    readonly messages: readonly EveMessage[];
  };
  /** Saved rows are visible, but a known source gap prevents an authoritative beginning. */
  readonly incomplete: boolean;
  /** How each stored turn ended, so a stopped or failed turn reads the same after a reload. */
  readonly runs: readonly ChatRun[];
  /**
   * Resolutions seen on turns already loaded, keyed by the raw resolved turn
   * id and request id pair. History pages arrive newest first, so the turn
   * carrying an answer is always read before the turn that asked: resolutions
   * are held until the request's turn is projected.
   */
  readonly deferredResolutions: ReadonlyMap<string, Record<string, unknown>>;
}

export type HistoricalContextScope = "prior" | "replacement";

export function historicalContextReady(state: HistoricalTranscriptState | null | undefined, scope: HistoricalContextScope): boolean {
  return state !== null && state !== undefined && !state.incomplete
    && (state.phase === "beginning" || state.preparedContext?.scope === scope);
}

/** A cold archive has two sources of truth: Eve and saved-only mention exchanges.
 * Read both afresh before releasing a follow-up; cached display rows are not proof.
 */
export async function loadRecentTranscriptContext(input: {
  readonly sessionId: string;
  readonly sourceSessionIds: readonly string[];
  readonly getToken: ConsoleApiSessionToken;
  readonly signal: AbortSignal;
}): Promise<readonly EveMessage[]> {
  const controller = new AbortController();
  const signal = AbortSignal.any([input.signal, controller.signal]);
  const sources = [...new Set(input.sourceSessionIds)];
  try {
    const url = new URL(`/api/chats/${encodeURIComponent(input.sessionId)}/context`, browserOrigin());
    if (sources.includes(input.sessionId)) url.searchParams.set("scope", "replacement");
    const readContext = async (forceRefresh: boolean) => {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TRANSCRIPT_REQUEST_TIMEOUT_MS)]);
      const token = await requestSessionToken(options => resolveSessionToken(input.getToken, options?.skipCache), requestSignal, forceRefresh);
      const response = await fetch(url, { credentials: "include", headers: { authorization: `Bearer ${token}` }, signal: requestSignal });
      if (!response.ok) throw new HistoricalTranscriptRequestError(response.status, "context_request_failed");
      return response.json();
    };
    const context = await recoverChatRead(async () => {
      try { return await readContext(false); }
      catch (cause) {
        if (!(cause instanceof HistoricalTranscriptRequestError) || cause.status !== 401) throw cause;
        return readContext(true);
      }
    }, signal);
    if (context.status === "ready") {
      if (!Array.isArray(context.sourceSessionIds) || JSON.stringify(context.sourceSessionIds) !== JSON.stringify(sources)
        || !Array.isArray(context.messages) || !context.messages.every((message: unknown) =>
          typeof message === "object" && message !== null && "role" in message
          && (message.role === "user" || message.role === "assistant") && "text" in message && typeof message.text === "string")) {
        throw new Error("Conversation context does not match the trusted sources");
      }
      return context.messages.filter((message: { text: string }) => !isGoalDispatchMarker(message.text))
        .map((message: { role: "user" | "assistant"; text: string }, index: number) => ({
          id: `stored-context:${index}`, role: message.role, parts: [{ type: "text" as const, text: message.text }]
        }));
    }
    if (context.status !== "unavailable") throw new Error("Invalid conversation context response");
    const [native, stored] = await Promise.all([
      loadContinuationContext(sources, input.getToken, signal),
      (async () => {
        let cursor: string | null = null;
        let state = initialHistoricalTranscript(input.sessionId, "");
        const cursors = new Set<string>();
        for (;;) {
          const page = await recoverChatRead(() => loadHistoricalTranscriptPage({
            sessionId: input.sessionId, cursor, getToken: input.getToken, signal,
            scope: "agent-exchanges"
          }), signal);
          signal.throwIfAborted();
          // The route verifies the lineage. The caller narrows it to the context
          // scope, which excludes the live session on an ordinary continuation.
          state = settleHistoricalTranscriptPage(state, { ...page,
            turns: page.turns.filter(turn => sources.includes(turn.sourceSessionId)) });
          if (!page.hasMore || continuationContextWindowReady(state.messages)) return state.turns;
          if (page.nextCursor === null || cursors.has(page.nextCursor)) {
            throw new Error("Conversation context pagination did not advance");
          }
          cursors.add(page.nextCursor);
          cursor = page.nextCursor;
        }
      })()
    ]);
    signal.throwIfAborted();
    const cutoff = native.find(message => message.contextTruncatedBefore);
    return sources.flatMap((sourceId, sourceIndex) => {
      if (cutoff !== undefined && sourceIndex < sources.indexOf(cutoff.contextSourceId)) return [];
      const messages = native.filter(message => message.contextSourceId === sourceId);
      const deliveries = stored.filter(turn => turn.sourceSessionId === sourceId && turn.payload.agentReply === true)
        .sort((a, b) => a.turnSequence - b.turnSequence)
        .flatMap(turn => projectHistoricalTranscriptTurns(input.sessionId, [turn]).map(message => ({
          message, at: Date.parse(turn.terminalAt ?? "")
        }))).filter(delivery => !Number.isFinite(delivery.at) || cutoff?.contextSourceId !== sourceId
          || cutoff.contextAt === null || delivery.at >= cutoff.contextAt);
      if (deliveries.length === 0) return messages;
      if (deliveries.some(delivery => !Number.isFinite(delivery.at)) || messages.some(message => message.contextAt === null)) {
        // Older un-stamped sources still use canonical preparation. Inventing an
        // order here could make an earlier instruction override a later answer.
        throw new Error("Conversation context has no recorded message order");
      }
      const merged: EveMessage[] = [];
      let index = 0;
      // Keep Eve's native order, including steering within a turn. Saved display
      // positions are not Eve sequences, so interleave by recorded delivery time.
      for (const message of messages) {
        while (index < deliveries.length && deliveries[index]!.at <= message.contextAt!) {
          merged.push(deliveries[index++]!.message);
        }
        merged.push(message);
      }
      merged.push(...deliveries.slice(index).map(delivery => delivery.message));
      return merged;
    });
  } finally {
    controller.abort();
  }
}

export type HistoricalTranscriptState = HistoricalTranscriptBase & (
  | { readonly phase: "idle" | "loading" | "retryable_failure" }
  | { readonly phase: "loaded"; readonly cursor: string }
  | { readonly phase: "beginning"; readonly cursor: null }
  | { readonly phase: "incomplete"; readonly cursor: null }
  | { readonly phase: "cancelled" }
);

export type TranscriptLoadingPhase = "initial" | "older" | "replay";

export function transcriptLoadingPhase(
  history: HistoricalTranscriptState | null,
  replayLoading = false
): TranscriptLoadingPhase | undefined {
  if (history === null || history.phase === "idle") return "initial";
  if (history.phase === "loading") return history.cursor === null ? "initial" : "older";
  return replayLoading ? "replay" : undefined;
}

export function historicalTranscriptStatus(
  activeSessionId: string | null,
  phase: HistoricalTranscriptPhase | undefined,
  addressedSessionId: string | null,
  visibleMessageCount = 0,
  incomplete = false
): "loading" | "failed" | undefined {
  if (activeSessionId === null || addressedSessionId === null) return undefined;
  if (phase === "retryable_failure") return "failed";
  if (phase === "incomplete" || incomplete) return "loading";
  if (visibleMessageCount > 0) return undefined;
  return phase === "loading" || phase === "loaded"
    ? "loading"
    : undefined;
}

/** A partial older page does not invalidate a proved current turn. */
export function historicalTranscriptHasCurrentTurn(
  state: HistoricalTranscriptState | null,
  sessionId: string,
  sequence: number,
  observedAt?: string
): boolean {
  if (state === null || state.sessionId !== sessionId) return false;
  return state.turns.some((turn) => {
    if (turn.state === "running" || turn.sourceSessionId !== sessionId || (turn.sourceTurnSequence ?? turn.turnSequence) !== sequence
      || turn.payload.agentReply === true
      || turn.authoritativeAt === undefined) return false;
    const authoritativeAt = Date.parse(turn.authoritativeAt);
    return Number.isFinite(authoritativeAt)
      && (observedAt === undefined || authoritativeAt >= Date.parse(observedAt));
  });
}

/** Only a complete beginning through the observed turn may replace a chat's search text. */
export function historicalTranscriptSearchText(state: HistoricalTranscriptState, sequence: number): string | null {
  if (state.phase !== "beginning" || state.incomplete
    || !state.turns.some(turn => turn.sourceSessionId === state.sessionId && turn.payload.agentReply !== true
      && (turn.sourceTurnSequence ?? turn.turnSequence) >= sequence)) return null;
  const text = searchTextFromMessages(state.messages);
  return text.length > 0 ? text : null;
}

export interface HistoricalTranscriptPage {
  readonly state: "ready" | "partial";
  readonly complete: boolean;
  readonly repairSourceSessionId?: string;
  readonly turns: readonly HistoricalTranscriptTurn[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly responseBytes: number;
  readonly duration: number;
}

export class HistoricalTranscriptRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly repairProgress?: string,
    readonly repairActive = false,
    readonly retryAfterMs?: number
  ) {
    super(code);
    this.name = "HistoricalTranscriptRequestError";
  }
}

export interface HistoricalTranscriptRepair {
  readonly state: "ready" | "rebuilding";
  readonly repairProgress?: string;
  readonly contentRevision?: string;
  readonly active: boolean;
  readonly retryAfterMs?: number;
}

export function createHistoricalTranscriptRepairPacer(): (repair: HistoricalTranscriptRepair) => number {
  let progress: string | undefined;
  return repair => {
    const delay = historicalTranscriptRepairDelay(repair, progress);
    if (delay === 0) progress = repair.repairProgress;
    return delay;
  };
}

export function historicalTranscriptRepairDelay(repair: HistoricalTranscriptRepair, previousProgress?: string): number {
  const backoff = Math.max(2_000, repair.retryAfterMs ?? 0);
  if (repair.active || repair.retryAfterMs !== undefined) return backoff;
  const progress = repairProgressCursor(repair.repairProgress);
  if (progress === null) return backoff;
  if (previousProgress === undefined) return progress.next > 0 || progress.published > 0 ? 0 : backoff;
  const previous = repairProgressCursor(previousProgress);
  return previous !== null && progress.source === previous.source && progress.generation === previous.generation
    && progress.next >= previous.next && progress.published >= previous.published
    && (progress.next > previous.next || progress.published > previous.published) ? 0 : backoff;
}

function repairProgressCursor(value?: string): { source: string; generation: number; next: number; published: number } | null {
  const match = value?.match(/^(.+):(\d+):(\d+):(\d+)$/);
  if (match === undefined || match === null) return null;
  const counters = match.slice(2).map(Number);
  if (counters.some(counter => !Number.isSafeInteger(counter))) return null;
  return { source: match[1]!, generation: counters[0]!, next: counters[1]!, published: counters[2]! };
}

const TRANSCRIPT_REPAIR_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;
/** Bound each HTTP/auth attempt, without ending transient read recovery. */
const TRANSCRIPT_REQUEST_TIMEOUT_MS = 3 * 60_000;
// Repair forwards this bearer through tail discovery and an internal source read.
const MIN_REPAIR_TOKEN_LIFETIME_MS = 50_000;

type FileMessagePart = Extract<EveMessagePart, { type: "file" }>;

export interface HistoricalTranscriptLoadClaim {
  readonly generation: number;
  readonly sessionId: string;
  readonly tenantKey: string;
}

/** Fences late page responses after navigation, tenant changes, or superseding loads. */
export class HistoricalTranscriptLoadSequence {
  private generation = 0;

  begin(sessionId: string, tenantKey: string): HistoricalTranscriptLoadClaim {
    return { generation: ++this.generation, sessionId, tenantKey };
  }

  invalidate(): void {
    this.generation += 1;
  }

  isCurrent(claim: HistoricalTranscriptLoadClaim, sessionId: string | null, tenantKey: string): boolean {
    return claim.generation === this.generation
      && claim.sessionId === sessionId
      && claim.tenantKey === tenantKey;
  }
}

export function initialHistoricalTranscript(
  sessionId: string,
  tenantKey: string
): HistoricalTranscriptState {
  return {
    phase: "idle",
    sessionId,
    tenantKey,
    cursor: null,
    seenTurnIds: [],
    turns: [],
    messages: [],
    continuationMessages: [],
    incomplete: false,
    runs: [],
    deferredResolutions: new Map()
  };
}

export function beginHistoricalTranscriptLoad(
  state: HistoricalTranscriptState
): HistoricalTranscriptState {
  if (state.phase === "loading" || state.phase === "beginning" || state.phase === "cancelled") return state;
  return { ...state, phase: "loading" };
}

export function settleHistoricalTranscriptPage(
  state: HistoricalTranscriptState,
  page: HistoricalTranscriptPage,
  /** The page's turns are already in display order, so stored sequences must not reorder them. */
  options: { readonly keepTurnOrder?: boolean } = {}
): HistoricalTranscriptState {
  const existing = new Set(state.seenTurnIds);
  const older = page.turns.filter((turn) => !existing.has(turn.id));
  const seenTurnIds = [...older.map((turn) => turn.id), ...state.seenTurnIds];
  const turns = [...older, ...state.turns];
  const resolutions = rememberResolvedRequests(state.deferredResolutions, older);
  const projected = settleResolvedRequests(projectHistoricalTranscriptTurns(state.sessionId, older), resolutions);
  const messages = prependHistoricalMessages(
    projected,
    settleResolvedRequests(state.messages, resolutions),
    options.keepTurnOrder
  );
  const continuationMessages = prependHistoricalMessages(
    projected.filter(message => transcriptMessageSessionId(message) !== state.sessionId),
    settleResolvedRequests(state.continuationMessages, resolutions),
    options.keepTurnOrder
  );
  for (const message of [...messages, ...continuationMessages]) savedRows.add(message);
  const incomplete = state.incomplete || page.state === "partial" || page.complete === false;
  const runs = [...projectHistoricalTranscriptRuns(state.sessionId, older), ...state.runs];
  if (!page.hasMore) {
    return {
      ...state,
      phase: incomplete ? "incomplete" : "beginning",
      cursor: null,
      incomplete,
      seenTurnIds,
      turns,
      messages,
      continuationMessages,
      runs,
      deferredResolutions: resolutions
    };
  }
  const cursor = page.nextCursor;
  if (cursor === null) throw new Error("a historical page with more turns requires a cursor");
  return {
    ...state,
    phase: "loaded",
    cursor,
    incomplete,
    seenTurnIds,
    turns,
    messages,
    continuationMessages,
    runs,
    deferredResolutions: resolutions
  };
}

/**
 * Projects a chat log's loaded suffix exactly as one history page read from
 * an empty state, so the same turns always yield the same message identities.
 */
export function historicalTranscriptFromTurns(input: {
  readonly sessionId: string;
  readonly tenantKey: string;
  readonly turns: readonly HistoricalTranscriptTurn[];
  /** Every turn of the chat is present, so the transcript has its beginning. */
  readonly complete: boolean;
  /** Names the next older read while the beginning is not loaded. */
  readonly cursor: string;
  readonly prepareContext?: HistoricalContextScope;
}): HistoricalTranscriptState {
  const state = settleHistoricalTranscriptPage(initialHistoricalTranscript(input.sessionId, input.tenantKey), {
    state: "ready",
    complete: true,
    turns: input.turns,
    hasMore: !input.complete,
    nextCursor: input.complete ? null : input.cursor,
    responseBytes: 0,
    duration: 0
  }, { keepTurnOrder: true });
  markChatLogRows([...state.messages, ...state.continuationMessages]);
  if (input.prepareContext === undefined) return state;
  const contextMessages = input.prepareContext === "replacement" ? state.messages : state.continuationMessages;
  return state.phase === "beginning" || continuationContextWindowReady(contextMessages)
    ? { ...state, preparedContext: { scope: input.prepareContext, messages: contextMessages } }
    : state;
}

export function failHistoricalTranscriptLoad(
  state: HistoricalTranscriptState
): HistoricalTranscriptState {
  return { ...state, phase: "retryable_failure" };
}

/** Keep saved turns and the retry cursor while reporting a failed later read. */
export function historicalTranscriptAfterLoadFailure(
  state: HistoricalTranscriptState,
  lastSuccessfulRead: HistoricalTranscriptState | null
): HistoricalTranscriptState {
  const visible = lastSuccessfulRead ?? state;
  return failHistoricalTranscriptLoad(visible);
}

/** Remembers database rows already published while a later page is still loading. */
export function rememberVisibleHistoricalTranscript(
  previous: HistoricalTranscriptState | null,
  next: HistoricalTranscriptState
): HistoricalTranscriptState | null {
  return next.phase !== "loading" && next.messages.length > 0 ? next : previous;
}

export function cancelHistoricalTranscript(
  state: HistoricalTranscriptState
): HistoricalTranscriptState {
  return { ...state, phase: "cancelled" };
}

/** Retains visible saved turns while a completed repair rechecks their coverage. */
export function restartHistoricalTranscript(
  state: HistoricalTranscriptState
): HistoricalTranscriptState {
  return {
    ...state,
    phase: "idle",
    cursor: null,
    preparedContext: undefined,
    refreshCursor: (state.phase === "loaded" || state.phase === "beginning") && !state.incomplete
      ? state.cursor
      : undefined,
    incomplete: false
  };
}

const transcriptMessageIdentities = new WeakMap<EveMessage, string>();
const transcriptMessageReceipts = new WeakMap<EveMessage, readonly string[]>();
const transcriptMessageSequences = new WeakMap<EveMessage, number>();
type TranscriptSequenceDomain = "runtime" | "stored";
const transcriptSequenceDomains = new WeakMap<EveMessage, TranscriptSequenceDomain>();
/** Rows drawn from a chat log. The log fixed their order, so no sequence sort moves them. */
const logOrderedMessages = new WeakSet<EveMessage>();

/** Rows read from saved history, through the chat log or the paged route. */
const savedRows = new WeakSet<EveMessage>();
const activeTranscriptMessages = new WeakSet<EveMessage>();

/** Marks rows read from the chat log, whose order is final. */
export function markChatLogRows(messages: readonly EveMessage[]): readonly EveMessage[] {
  for (const message of messages) {
    logOrderedMessages.add(message);
    savedRows.add(message);
  }
  return messages;
}
/**
 * Each user row's own delivery, read while its turn's rows are still in Eve's
 * order. Rows drawn in another order keep it, so a row never takes another
 * send's delivery from its new place in the turn.
 */
const rowDeliveries = new WeakMap<EveMessage, string>();

/** The delivery a user row was sent with, once its row's order was kept. */
export function rowDeliveryId(message: EveMessage): string | undefined {
  return rowDeliveries.get(message);
}
const unnamedTranscriptTurns = new WeakSet<EveMessage>();
const synthesizedTranscriptTurns = new WeakSet<EveMessage>();
const transcriptMessageSessionIds = new WeakMap<EveMessage, string>();
const deliveredTranscriptMessages = new WeakSet<EveMessage>();
const cancelledTranscriptMessages = new WeakMap<EveMessage, { readonly sourceSessionId: string; readonly sequence: number }>();

function transcriptIdentity(sessionId: string, sequence: number, role: EveMessage["role"], turnId: string, messageId?: string): string {
  return JSON.stringify(messageId === undefined ? [sessionId, sequence, role, turnId] : [sessionId, sequence, role, turnId, messageId]);
}

function receivedMessageIds(events: readonly MessageStreamEvent[]): ReadonlyMap<string, string> {
  const ids = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "message.received") continue;
    const messageId = stringValue((event.data as unknown as Record<string, unknown>).messageId);
    if (messageId !== undefined) ids.set(`${event.meta?.id ?? `${event.data.turnId}:${event.data.sequence}`}:user`, messageId);
  }
  return ids;
}

function registeredTranscriptIdentity(message: EveMessage): string | undefined {
  return transcriptMessageIdentities.get(message);
}

/** Carries a message's display identity onto a rewritten copy of it. */
export function copyTranscriptIdentity(source: EveMessage, target: EveMessage): EveMessage {
  if (activeTranscriptMessages.has(source)) activeTranscriptMessages.add(target);
  if (deliveredTranscriptMessages.has(source)) deliveredTranscriptMessages.add(target);
  if (logOrderedMessages.has(source)) logOrderedMessages.add(target);
  if (savedRows.has(source)) savedRows.add(target);
  const delivery = rowDeliveries.get(source);
  if (delivery !== undefined) rowDeliveries.set(target, delivery);
  const cancellation = cancelledTranscriptMessages.get(source);
  if (cancellation !== undefined) cancelledTranscriptMessages.set(target, cancellation);
  const identity = registeredTranscriptIdentity(source);
  if (identity !== undefined) transcriptMessageIdentities.set(target, identity);
  const sequence = transcriptMessageSequences.get(source);
  if (sequence !== undefined) transcriptMessageSequences.set(target, sequence);
  const domain = transcriptSequenceDomains.get(source);
  if (domain !== undefined) transcriptSequenceDomains.set(target, domain);
  if (unnamedTranscriptTurns.has(source)) unnamedTranscriptTurns.add(target);
  if (synthesizedTranscriptTurns.has(source)) synthesizedTranscriptTurns.add(target);
  const sessionId = transcriptMessageSessionIds.get(source);
  if (sessionId !== undefined) transcriptMessageSessionIds.set(target, sessionId);
  const receipts = transcriptMessageReceipts.get(source);
  if (receipts !== undefined) transcriptMessageReceipts.set(target, receipts);
  return target;
}

/** Where each row of one chat was first drawn, kept for as long as the chat is open. */
export interface DrawnRows {
  readonly positions: Map<string, number>;
  first: number;
  next: number;
  /** Save identity/position changes together with this chat's steering placements. */
  remember?: () => void;
}

export function drawnRows(): DrawnRows {
  return { positions: new Map(), first: 0, next: 0 };
}

/**
 * Keeps every row where it was first drawn, the way Devin's transcript does.
 * A row's copies (on its way, live from Eve, replayed, saved in the chat log)
 * share a place through their delivery or their turn, so a copy replacing
 * another changes what the row says, never where it is. A row drawn later goes
 * after every row already drawn, so an answer or a message Eve gives a later
 * turn never lifts itself above messages already on screen. Older history read
 * in later goes above the first row drawn, and rows from the chat log that
 * fill a gap between drawn rows go into that gap.
 */
export function keepDrawnOrder(messages: readonly EveMessage[], drawn: DrawnRows): readonly EveMessage[] {
  let changed = false;
  const userRows = new Map<string, number>();
  const answers = new Map<string, number>();
  const aliases = messages.map((message) => {
    const keys = [transcriptMessageKey(message)];
    const delivery = deliveryRowKey(message, userRows);
    if (delivery !== undefined) keys.push(delivery);
    const turnId = message.metadata?.turnId;
    if (message.role === "assistant" && turnId !== undefined) {
      const answer = `${transcriptMessageSessionId(message) ?? ""}:${turnId}`;
      const index = answers.get(answer) ?? 0;
      answers.set(answer, index + 1);
      keys.push(`answer:${answer}:${index}`);
    }
    return keys;
  });
  const positions: (number | undefined)[] = aliases.map(keys => keys.map(key => drawn.positions.get(key)).find(value => value !== undefined));
  // An answer with nothing drawn yet takes no place: it stays last until its
  // first text or card, so what it writes after a message lands below it.
  const waiting = messages.map((message, index) => positions[index] === undefined && message.role === "assistant" && !drawsContent(message));
  const initial = drawn.positions.size === 0;
  for (let index = 0; index < messages.length;) {
    if (positions[index] !== undefined || waiting[index]) { index += 1; continue; }
    let end = index;
    while (end < messages.length && positions[end] === undefined && !waiting[end]) end += 1;
    let previous = index - 1;
    while (previous >= 0 && waiting[previous]) previous -= 1;
    let next = end;
    while (next < messages.length && waiting[next]) next += 1;
    const before = previous < 0 ? undefined : positions[previous];
    const after = next === messages.length ? undefined : positions[next];
    const count = end - index;
    for (let offset = 0; offset < count; offset += 1) {
      positions[index + offset] = initial ? drawn.next++
        // Older history read in later goes above everything drawn.
        : before === undefined && after !== undefined ? drawn.first - count + offset
        // Saved rows that fill a gap between drawn rows go into that gap. A
        // live row is new: it goes after everything already on screen.
        : before !== undefined && after !== undefined && after > before && savedRows.has(messages[index + offset]!)
          // A new saved copy of the running answer is not older history. It
          // cannot insert itself above a user message already drawn in its turn.
          && !(messages[index + offset]!.role === "assistant" && messages[next]?.role === "user"
            && messages[index + offset]!.metadata?.turnId !== undefined
            && messages[index + offset]!.metadata?.turnId === messages[next]?.metadata?.turnId)
          ? before + (after - before) * (offset + 1) / (count + 1)
        // Anything else is newer than every row on screen.
        : drawn.next++;
    }
    if (!initial && before === undefined && after !== undefined) drawn.first -= count;
    index = end;
  }
  positions.forEach((position, index) => {
    if (waiting[index]) positions[index] = Number.POSITIVE_INFINITY;
    else for (const key of aliases[index]!) {
      if (drawn.positions.get(key) !== position) changed = true;
      drawn.positions.set(key, position!);
    }
  });
  const order = messages.map((_, index) => index).sort((left, right) =>
    (positions[left] === positions[right] ? 0 : positions[left]! - positions[right]!) || left - right);
  if (changed) drawn.remember?.();
  return order.every((index, position) => index === position) ? messages : order.map(index => messages[index]!);
}

/** Whether a row shows anything yet: text, or a card for its work. */
function drawsContent(message: EveMessage): boolean {
  return message.parts.some(part => part.type !== "step-start" && part.type !== "reasoning"
    && (part.type !== "text" || part.text.trim() !== ""));
}

/**
 * A user row's own delivery, which its sending, live, replayed and saved
 * copies share even when their ids differ. A steer carries its turn's earlier
 * deliveries first, so its own is the one at its place among the turn's user
 * rows.
 */
function deliveryRowKey(message: EveMessage, userRows: Map<string, number>): string | undefined {
  if (message.role !== "user") return undefined;
  let delivery: string | undefined;
  if (message.metadata?.optimistic === true) {
    const ids = messageDeliveryIds(message);
    if (ids.length === 1) delivery = ids[0];
  } else if (message.metadata?.turnId !== undefined) {
    const turnId = message.metadata.turnId;
    const index = userRows.get(turnId) ?? 0;
    userRows.set(turnId, index + 1);
    delivery = messageDeliveryIds(message)[index];
  }
  if (delivery === undefined) return undefined;
  rowDeliveries.set(message, delivery);
  return `delivery:${delivery}`;
}

/** Gives projected messages a display identity without changing Eve's canonical message id. */
export function identifyTranscriptMessages(
  sessionId: string | undefined,
  events: readonly MessageStreamEvent[],
  messages: readonly EveMessage[],
  sequenceDomain: TranscriptSequenceDomain = "runtime"
): readonly EveMessage[] {
  const sequenceByTurnId = new Map<string, number>();
  const userMessageIds = receivedMessageIds(events);
  const receiptsByMessage = new Map<string, string>();
  const receiptsByTurn = new Map<string, string[]>();
  const rowsByDelivery = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "message.received") continue;
    const messageId = stringValue((event.data as unknown as Record<string, unknown>).messageId);
    const at = Date.parse(event.meta?.at ?? "");
    if (messageId === undefined || !Number.isFinite(at)) continue;
    const turnId = projectionTurnId(event.data.turnId, event.data.sequence);
    const receipt = JSON.stringify([unqualifiedArtifactId(turnId), messageId, at]);
    const rowId = `${event.meta?.id ?? `${event.data.turnId}:${event.data.sequence}`}:user`;
    receiptsByMessage.set(rowId, receipt);
    for (const deliveryId of event.meta?.deliveryIds ?? []) {
      rowsByDelivery.set(JSON.stringify([turnId, deliveryId]), rowId);
    }
    const receipts = receiptsByTurn.get(turnId) ?? [];
    receipts.push(receipt);
    receiptsByTurn.set(turnId, receipts);
  }
  const startedTurnIds = new Set<string>();
  const unnamedTurnIds = new Set<string>();
  for (const event of events) {
    const data = (event as { readonly data?: { readonly sequence?: unknown; readonly turnId?: unknown } }).data;
    if (typeof data?.turnId !== "string" || typeof data.sequence !== "number") continue;
    if (!Number.isSafeInteger(data.sequence)) continue;
    const turnId = projectionTurnId(data.turnId, data.sequence);
    if (data.turnId === "") unnamedTurnIds.add(turnId);
    if (event.type === "turn.started") {
      startedTurnIds.add(turnId);
      sequenceByTurnId.set(turnId, data.sequence);
    } else if (!startedTurnIds.has(turnId)) {
      // Partial replays may begin after the boundary. Once seen, the boundary
      // owns the sequence even if later activity refers back to that turn.
      sequenceByTurnId.set(turnId, data.sequence);
    }
  }
  for (const message of messages) {
    const turnId = message.metadata?.turnId;
    const sequence = turnId === undefined ? undefined : sequenceByTurnId.get(turnId);
    // Rollover qualifies replayed turn ids before a replacement session exists.
    // Keep the original session identity so saved and replayed rows still match.
    const separator = turnId?.indexOf("/") ?? -1;
    const sourceSessionId = separator > 0 ? turnId!.slice(0, separator) : sessionId;
    if (sequence !== undefined && sourceSessionId !== undefined) {
      const sameContext = transcriptMessageSessionIds.get(message) === sourceSessionId
        && transcriptMessageSequences.get(message) === sequence
        && transcriptSequenceDomains.get(message) === sequenceDomain;
      const deliveryIds = message.role === "user" ? messageDeliveryIds(message) : [];
      const receivedRowId = deliveryIds.length === 1
        ? rowsByDelivery.get(JSON.stringify([turnId, deliveryIds[0]])) : undefined;
      const messageId = message.role === "user"
        ? userMessageIds.get(message.id) ?? userMessageIds.get(receivedRowId ?? message.id) : undefined;
      // A retained hook message can outlive its receipt's event window.
      // Keep its known send identity until a new session or turn owns it.
      if (message.role === "user" && messageId === undefined
        && sameContext) continue;
      transcriptMessageIdentities.set(message, transcriptIdentity(sourceSessionId, sequence, message.role, unqualifiedArtifactId(turnId!),
        messageId));
      transcriptMessageSequences.set(message, sequence);
      transcriptSequenceDomains.set(message, sequenceDomain);
      if (unnamedTurnIds.has(turnId!)) unnamedTranscriptTurns.add(message);
      transcriptMessageSessionIds.set(message, sourceSessionId);
      const receipts = message.role === "user"
        ? [receiptsByMessage.get(message.id) ?? receiptsByMessage.get(receivedRowId ?? message.id)]
            .filter((value): value is string => value !== undefined)
        : receiptsByTurn.get(turnId!) ?? [];
      if (receipts.length > 0 || !sameContext) {
        transcriptMessageReceipts.set(message, receipts.map(receipt =>
          JSON.stringify([sourceSessionId, message.role, receipt])));
      }
    }
  }
  return messages;
}

/** React and transcript merging use this key while product APIs keep using `message.id`. */
export function transcriptMessageKey(message: EveMessage): string {
  return registeredTranscriptIdentity(message) ?? message.id;
}

export function transcriptMessageMatchesKey(message: EveMessage, key: string): boolean {
  return message.id === key || matchesTranscriptMessageKey(transcriptMessageKey(message), key);
}

export function matchesTranscriptMessageKey(candidate: string, key: string): boolean {
  if (candidate === key) return true;
  try {
    const parts: unknown = JSON.parse(candidate);
    if (!Array.isArray(parts) || parts.length < 4 || parts.length > 5
      || typeof parts[0] !== "string" || typeof parts[1] !== "number"
      || !["user", "assistant"].includes(parts[2]) || typeof parts[3] !== "string") return false;
    // Browser recovery and reader positions used counter-only identities before named turns.
    const [sessionId, sequence, role, , ...messageId] = parts;
    return JSON.stringify([sessionId, sequence, role, ...messageId]) === key;
  } catch { return false; }
}

/** Whether saved history holds the answer of a turn Eve ran in this session. */
export function savedTranscriptHoldsTurn(sessionId: string, sequence: number, savedMessages: readonly EveMessage[]): boolean {
  return savedMessages.some(message => message.role === "assistant" && !deliveredTranscriptMessages.has(message)
    && transcriptMessageSessionIds.get(message) === sessionId && transcriptMessageSequences.get(message) === sequence);
}

/** The durable turn order registered for a projected transcript message. */
export function transcriptMessageSequence(message: EveMessage): number | undefined {
  return transcriptMessageSequences.get(message);
}

/** The source session whose local sequence orders this transcript message. */
export function transcriptMessageSessionId(message: EveMessage): string | undefined {
  return transcriptMessageSessionIds.get(message);
}

/** A saved stop covers abandoned reasoning, without claiming missing text or tool input. */
export function hasCancelledReasoningPrefix(
  sessionId: string | undefined,
  events: readonly MessageStreamEvent[],
  savedMessages: readonly EveMessage[]
): boolean {
  const first = events[0];
  if (first?.type !== "reasoning.appended") return false;
  const sameTurn = (event: MessageStreamEvent) => "data" in event && event.data !== undefined
    && "turnId" in event.data && event.data.turnId === first.data.turnId
    && "sequence" in event.data && event.data.sequence === first.data.sequence;
  if (events.some(event => "data" in event && event.data !== undefined
    && "turnId" in event.data && !sameTurn(event))) return false;
  if (!events.some(event => (event.type === "turn.cancelled"
    || (event.type === "turn.failed" && isMemberStopFailure(event))) && sameTurn(event))) return false;
  if (events.some(event => (event.type === "message.appended" || event.type === "action.input.appended")
    && sameTurn(event))) return false;
  const separator = first.data.turnId.indexOf("/");
  const sourceSessionId = separator > 0 ? first.data.turnId.slice(0, separator) : sessionId;
  return savedMessages.some(message => {
    const cancellation = cancelledTranscriptMessages.get(message);
    return !deliveredTranscriptMessages.has(message)
      && cancellation !== undefined
      && cancellation.sourceSessionId === sourceSessionId
      && cancellation.sequence === first.data.sequence;
  });
}

/** Saved content can cover a streamed suffix without loading its older execution events. */
export function hasPartialTranscriptResponse(
  sessionId: string | undefined,
  events: readonly MessageStreamEvent[],
  savedMessages: readonly EveMessage[],
  recoveredInputCount = 0
): boolean {
  const streamed = recoveredInputCount === 0 ? events : events.slice(recoveredInputCount);
  if (!hasPartialStreamPrefix(streamed)) return false;
  if (hasCancelledReasoningPrefix(sessionId, streamed, savedMessages)) return false;
  const first = streamed[0];
  if (first?.type !== "message.appended" && first?.type !== "reasoning.appended"
    && first?.type !== "action.input.appended") return false;
  const separator = first.data.turnId.indexOf("/");
  const sourceSessionId = separator > 0 ? first.data.turnId.slice(0, separator) : sessionId;
  return !savedMessages.some(message =>
    !deliveredTranscriptMessages.has(message)
    && message.role === "assistant"
    && transcriptMessageSessionId(message) === sourceSessionId
    && transcriptMessageSequence(message) === first.data.sequence
    && message.parts.some(part => {
      if (!("stepIndex" in part) || part.stepIndex !== first.data.stepIndex) return false;
      if (first.type === "message.appended") return part.type === "text" && part.state === "done";
      if (first.type === "reasoning.appended") return part.type === "reasoning" && part.state === "done";
      return part.type === "dynamic-tool"
        && (part.toolCallId === first.data.callId
          || `${sourceSessionId}/${part.toolCallId}` === first.data.callId
          || part.toolCallId === `${sourceSessionId}/${first.data.callId}`)
        && part.state !== "input-streaming";
    })
  );
}

function indexedMessages(messages: readonly EveMessage[]): {
  readonly byIdentity: Map<string, EveMessage>;
  readonly byId: Map<string, EveMessage>;
  readonly unregisteredById: Map<string, EveMessage>;
  readonly byReceipt: Map<string, EveMessage>;
  readonly bySequence: Map<string, EveMessage>;
  readonly byUnnamedSequence: Map<string, EveMessage>;
} {
  const byIdentity = new Map<string, EveMessage>();
  const byId = new Map<string, EveMessage>();
  const unregisteredById = new Map<string, EveMessage>();
  const byReceipt = new Map<string, EveMessage>();
  const bySequence = new Map<string, EveMessage>();
  const byUnnamedSequence = new Map<string, EveMessage>();
  for (const message of messages) {
    const identity = registeredTranscriptIdentity(message);
    if (identity === undefined) unregisteredById.set(message.id, message);
    else byIdentity.set(identity, message);
    byId.set(message.id, message);
    for (const receipt of transcriptMessageReceipts.get(message) ?? []) byReceipt.set(receipt, message);
    const sequenceKey = transcriptSequenceKey(message);
    if (sequenceKey !== undefined && !synthesizedTranscriptTurns.has(message)) {
      bySequence.set(sequenceKey, message);
      if (unnamedTranscriptTurns.has(message)) byUnnamedSequence.set(sequenceKey, message);
    }
  }
  return { byIdentity, byId, unregisteredById, byReceipt, bySequence, byUnnamedSequence };
}

function transcriptSequenceKey(message: EveMessage): string | undefined {
  const sessionId = transcriptMessageSessionId(message);
  const sequence = transcriptMessageSequence(message);
  return sessionId === undefined || sequence === undefined ? undefined : JSON.stringify([sessionId, sequence, message.role]);
}

function matchingMessage(message: EveMessage, indexed: ReturnType<typeof indexedMessages>): EveMessage | undefined {
  const identity = registeredTranscriptIdentity(message);
  const match = identity === undefined
    ? indexed.byId.get(message.id)
    : indexed.byIdentity.get(identity) ?? indexed.unregisteredById.get(message.id);
  if (match !== undefined) return match;
  for (const receipt of transcriptMessageReceipts.get(message) ?? []) {
    const received = indexed.byReceipt.get(receipt);
    if (received !== undefined) return received;
  }
  const sequenceKey = transcriptSequenceKey(message);
  if (sequenceKey !== undefined) {
    return (unnamedTranscriptTurns.has(message) ? indexed.bySequence : indexed.byUnnamedSequence).get(sequenceKey);
  }
  return undefined;
}

function partDigest(part: FileMessagePart): unknown {
  return (part as FileMessagePart & { readonly digest?: unknown }).digest;
}

function matchingLiveImagePart(
  stored: FileMessagePart,
  replayedFiles: readonly FileMessagePart[],
  used: ReadonlySet<number>
): { readonly index: number; readonly part: FileMessagePart } | undefined {
  const storedDigest = partDigest(stored);
  for (let index = 0; index < replayedFiles.length; index += 1) {
    if (used.has(index)) continue;
    const replayed = replayedFiles[index]!;
    const replayedDigest = partDigest(replayed);
    if (
      replayed.url !== undefined
      && replayed.mediaType === stored.mediaType
      && replayed.filename === stored.filename
      && (
        typeof storedDigest !== "string" ||
        typeof replayedDigest !== "string" ||
        storedDigest === replayedDigest
      )
    ) return { index, part: replayed };
  }
  return undefined;
}

function enrichedUserImages(message: EveMessage, replayed: EveMessage): EveMessage | undefined {
  if (message.role !== "user" || replayed.role !== "user") return undefined;
  const replayedFiles = replayed.parts.filter((part): part is FileMessagePart =>
    part.type === "file" && part.url !== undefined && part.mediaType.startsWith("image/")
  );
  if (replayedFiles.length === 0) return undefined;
  const used = new Set<number>();
  let changed = false;
  const parts = message.parts.map((part) => {
    if (
      part.type !== "file" ||
      part.url !== undefined ||
      !part.mediaType.startsWith("image/")
    ) return part;
    const replayedPart = matchingLiveImagePart(part, replayedFiles, used);
    if (replayedPart === undefined) return part;
    used.add(replayedPart.index);
    changed = true;
    return { ...part, url: replayedPart.part.url } as EveMessagePart;
  });
  return changed ? copyTranscriptIdentity(message, { ...message, parts }) : undefined;
}

function coalescedMessages(messages: readonly EveMessage[]): readonly EveMessage[] {
  const positions = new Map<string, number>();
  const coalesced: EveMessage[] = [];
  for (const message of messages) {
    const key = transcriptMessageKey(message);
    const position = positions.get(key);
    if (position === undefined) {
      positions.set(key, coalesced.length);
      coalesced.push(message);
    } else {
      coalesced[position] = message;
    }
  }
  return coalesced;
}

function orderRegisteredTranscriptSegments(messages: readonly EveMessage[]): readonly EveMessage[] {
  let ordered: EveMessage[] | null = null;
  let start = 0;
  while (start < messages.length) {
    const sessionId = transcriptMessageSessionId(messages[start]!);
    if (sessionId === undefined || transcriptMessageSequence(messages[start]!) === undefined
      || logOrderedMessages.has(messages[start]!)) {
      start += 1;
      continue;
    }
    let end = start + 1;
    // Stored agent deliveries can renumber turns without advancing Eve's counter.
    const domain = transcriptSequenceDomains.get(messages[start]!);
    while (
      end < messages.length
      && transcriptMessageSessionId(messages[end]!) === sessionId
      && transcriptMessageSequence(messages[end]!) !== undefined
      && transcriptSequenceDomains.get(messages[end]!) === domain
      && !logOrderedMessages.has(messages[end]!)
    ) end += 1;
    const segment = messages.slice(start, end);
    const sorted = [...segment].sort((left, right) => {
      const sequenceOrder = transcriptMessageSequence(left)! - transcriptMessageSequence(right)!;
      if (sequenceOrder !== 0) return sequenceOrder;
      const deliveryOrder = Number(deliveredTranscriptMessages.has(right)) - Number(deliveredTranscriptMessages.has(left));
      if (deliveryOrder !== 0) return deliveryOrder;
      if (left.role === right.role) return 0;
      return left.role === "user" ? -1 : 1;
    });
    if (sorted.some((message, index) => message !== segment[index])) {
      ordered ??= [...messages];
      ordered.splice(start, segment.length, ...sorted);
    }
    start = end;
  }
  return ordered ?? messages;
}

/**
 * An answer given after its request's turn was written rides on a later row as
 * a `resolvesTurnId` artifact. Pages arrive newest first, so that row is always
 * read before the row that asked: each page's resolutions are folded into the
 * remembered map the request's turn can still be settled against.
 */
function rememberResolvedRequests(
  remembered: ReadonlyMap<string, Record<string, unknown>>,
  turns: readonly HistoricalTranscriptTurn[]
): ReadonlyMap<string, Record<string, unknown>> {
  let next: Map<string, Record<string, unknown>> | undefined;
  for (const turn of turns) {
    for (const artifact of turn.payload.artifacts) {
      if (stringValue(artifact.kind) !== "approval") continue;
      const resolvesTurnId = stringValue(artifact.resolvesTurnId);
      const status = stringValue(artifact.status);
      const requestId = stringValue(artifact.requestId);
      if (resolvesTurnId === undefined || requestId === undefined || status === undefined || status === "requested") continue;
      if (next === undefined) next = new Map(remembered);
      next.set(deferredResolutionKey(resolvesTurnId, requestId), artifact);
    }
  }
  return next ?? remembered;
}

/**
 * Stored ids are session-local, so a resolution is pinned to the turn it names
 * as well as the request on it: continued sessions can share either value, and
 * the pair is what a stored artifact can identify. Messages carry the same ids
 * qualified with the session that asked, which `unqualifiedArtifactId` undoes.
 */
function deferredResolutionKey(turnId: string, requestId: string): string {
  return `${unqualifiedArtifactId(turnId)} ${unqualifiedArtifactId(requestId)}`;
}

/** Stored artifacts keep the raw request id; projected parts qualify it with the session that asked. */
function unqualifiedArtifactId(id: string): string {
  const slash = id.indexOf("/");
  return slash === -1 ? id : id.slice(slash + 1);
}

/**
 * Writes a remembered resolution onto the request part it answers, whether the
 * part was projected by an earlier page or by the one just read.
 */
function settleResolvedRequests(
  messages: readonly EveMessage[],
  resolutions: ReadonlyMap<string, Record<string, unknown>>
): readonly EveMessage[] {
  if (resolutions.size === 0) return messages;
  let changed = false;
  const settled = messages.map((message) => {
    const messageTurnId = stringValue(message.metadata?.turnId);
    if (messageTurnId === undefined) return message;
    let messageChanged = false;
    const parts = message.parts.map((part): EveMessagePart => {
      if (part.type !== "dynamic-tool" || part.state !== "approval-requested") return part;
      const eve = part.toolMetadata?.eve;
      const requestId = eve?.inputRequest?.requestId;
      if (eve === undefined || requestId === undefined) return part;
      const artifact = resolutions.get(deferredResolutionKey(messageTurnId, requestId));
      if (artifact === undefined) return part;
      messageChanged = true;
      const response = questionInputResponse(requestId, artifact);
      const metadata = response === undefined ? eve : { ...eve, inputResponse: response };
      return { ...part, state: "approval-responded", toolMetadata: { ...part.toolMetadata, eve: metadata } } as EveMessagePart;
    });
    if (!messageChanged) return message;
    changed = true;
    return copyTranscriptIdentity(message, { ...message, parts });
  });
  return changed ? settled : messages;
}

/** Historical messages are display-only and never mutate the live message list. */
export function prependHistoricalMessages(
  historical: readonly EveMessage[],
  live: readonly EveMessage[],
  /** A chat log's order is final; repair can number an older turn after a newer one. */
  keepHistoricalOrder = false
): readonly EveMessage[] {
  const currentLive = coalescedMessages(live);
  const indexedHistorical = indexedMessages(historical);
  const indexedLive = indexedMessages(currentLive);
  const stored = historical.map((message) => {
    const replayed = matchingMessage(message, indexedLive);
    if (replayed === undefined) return message;
    if (message.role === "assistant" && activeTranscriptMessages.has(message)) {
      return copyTranscriptIdentity(message, mergeActiveTranscriptMessage(message, replayed));
    }
    if (
      message.role === "user"
      && replayed.role === "user"
      && messageText(replayed) !== messageText(message)
    ) {
      const storedText = messageText(message);
      const replayedText = messageText(replayed);
      return replayedText.startsWith(`${storedText}\n\n`)
        ? copyTranscriptIdentity(message, replayed)
        : message;
    }
    const enrichedUser = enrichedUserImages(message, replayed);
    if (enrichedUser !== undefined) return enrichedUser;
    const replayedMedia = new Map<string, EveMessagePart>();
    const replayedSources = new Map<string, EveMessagePart>();
    const replayedKeyCards = new Map<string, Record<string, unknown>>();
    const replayedAnswers = new Map<string, EveMessagePart>();
    for (const part of replayed.parts) {
      if (part.type === "dynamic-tool" && part.state === "output-available") {
        const display = connectionKeyDisplay(part.toolName, part.output) ?? secretRequestDisplay(part.toolName, part.output);
        if (display !== undefined) replayedKeyCards.set(part.toolCallId, display);
      }
      const media = turnMedia(part);
      if (media !== undefined) replayedMedia.set(media.key, part);
      if (part.type === "dynamic-tool" && part.toolName === "web_search" && webSearchSources(part.output).length > 0) {
        replayedSources.set(part.toolCallId, part);
      }
      if (part.type === "dynamic-tool" && part.state === "approval-responded") {
        replayedAnswers.set(transcriptQuestionId(part) === undefined ? `tool:${part.toolCallId}` : `question:${transcriptQuestionId(part)}`, part);
      }
    }
    const replayedQuestions = replayed.parts.filter((part): part is Extract<EveMessagePart, { type: "dynamic-tool" }> =>
      part.type === "dynamic-tool" && part.toolMetadata?.eve?.inputRequest?.kind === "question"
    );
    const replayedQuestionCalls = new Map(replayedQuestions.map(part => [part.toolCallId, part]));
    if (replayedMedia.size === 0 && replayedSources.size === 0 && replayedAnswers.size === 0 && replayedKeyCards.size === 0 && replayedQuestions.length === 0) return message;
    const storedToolIds = new Set<string>();
    const storedQuestionIds = new Set(message.parts.flatMap(part => {
      const id = transcriptQuestionId(part);
      return id === undefined ? [] : [id];
    }));
    let changed = false;
    const parts = message.parts.map((part) => {
      if (part.type !== "dynamic-tool") return part;
      storedToolIds.add(part.toolCallId);
      const questionId = transcriptQuestionId(part);
      if (questionId !== undefined) storedQuestionIds.add(questionId);
      const question = questionId === undefined ? replayedQuestionCalls.get(part.toolCallId) : undefined;
      if (question !== undefined && !storedQuestionIds.has(transcriptQuestionId(question)!)) {
        storedQuestionIds.add(transcriptQuestionId(question)!);
        changed = true;
        return { ...part, toolMetadata: { ...part.toolMetadata, eve: { ...part.toolMetadata?.eve, ...question.toolMetadata?.eve } } } as EveMessagePart;
      }
      const keyDisplay = replayedKeyCards.get(part.toolCallId);
      // Older projections saved the call but omitted the form. Retain only its
      // validated display metadata while that same result is still in the live stream.
      if (keyDisplay !== undefined && part.state === "output-available" && part.output === undefined && part.toolName === "workspace") {
        changed = true;
        return { ...part, output: keyDisplay } as EveMessagePart;
      }
      const answered = replayedAnswers.get(questionId === undefined ? `tool:${part.toolCallId}` : `question:${questionId}`);
      if (part.state === "approval-requested" && answered?.type === "dynamic-tool") {
        changed = true;
        return { ...part, state: answered.state, toolMetadata: answered.toolMetadata } as EveMessagePart;
      }
      const searched = replayedSources.get(part.toolCallId);
      if (searched?.type === "dynamic-tool" && webSearchSources(part.output).length === 0) {
        changed = true;
        return { ...part, output: { sources: webSearchSources(searched.output) } } as EveMessagePart;
      }
      const richer = replayedMedia.get(part.toolCallId);
      if (richer?.type !== "dynamic-tool") return part;
      const replayedInline = inlineMediaBytes(richer.output);
      const storedInline = inlineMediaBytes(part.output);
      if (turnMedia(part) !== undefined && (typeof replayedInline !== "string" || typeof storedInline === "string")) {
        return part;
      }
      changed = true;
      return { ...part, output: richer.output } as EveMessagePart;
    });
    const missingMedia = [...replayedMedia, ...replayedSources]
      .filter(([key]) => !storedToolIds.has(key))
      .map(([, part]) => part);
    const missingQuestions = replayedQuestions.filter((part) => !storedQuestionIds.has(transcriptQuestionId(part)!));
    let questionParts = parts;
    if (missingQuestions.length > 0) {
      const liveQuestionIds = new Set(replayedQuestions.map(transcriptQuestionId));
      const storedQuestions = new Map(parts.flatMap((part) =>
        transcriptQuestionId(part) !== undefined && liveQuestionIds.has(transcriptQuestionId(part))
          ? [[transcriptQuestionId(part), part] as const] : []
      ));
      const orderedQuestions = replayedQuestions.map((part) => storedQuestions.get(transcriptQuestionId(part)) ?? part);
      const firstQuestion = parts.findIndex((part) =>
        transcriptQuestionId(part) !== undefined && liveQuestionIds.has(transcriptQuestionId(part))
      );
      questionParts = firstQuestion < 0
        ? [...parts, ...orderedQuestions]
        : parts.flatMap((part, index) =>
          index === firstQuestion ? orderedQuestions
            : transcriptQuestionId(part) !== undefined && liveQuestionIds.has(transcriptQuestionId(part)) ? [] : [part]
        );
    }
    return !changed && missingMedia.length === 0 && missingQuestions.length === 0
      ? message
      : copyTranscriptIdentity(message, { ...message, parts: [...questionParts, ...missingMedia] });
  });
  const merged = [...stored];
  let insertionIndex = merged.length;
  for (const message of [...currentLive].reverse()) {
    const saved = matchingMessage(message, indexedHistorical);
    if (saved !== undefined) {
      const key = transcriptMessageKey(saved);
      const savedIndex = merged.findIndex(candidate => transcriptMessageKey(candidate) === key);
      if (savedIndex >= 0) insertionIndex = savedIndex;
      continue;
    }
    const sessionId = transcriptMessageSessionId(message);
    const sequence = transcriptMessageSequence(message);
    const turnId = message.metadata?.turnId;
    const answerIndex = message.role !== "user" || sessionId === undefined || sequence === undefined || turnId === undefined
      ? -1
      : merged.findIndex((candidate) => candidate.role === "assistant"
        && candidate.metadata?.turnId === turnId
        && transcriptMessageSessionId(candidate) === sessionId
        && transcriptMessageSequence(candidate) === sequence);
    // Keep retained live rows before their next saved overlap across sequence domains.
    if (answerIndex >= 0) insertionIndex = Math.min(insertionIndex, answerIndex);
    merged.splice(insertionIndex, 0, message);
  }
  return keepHistoricalOrder ? merged : orderRegisteredTranscriptSegments(merged);
}

/** Progress owns completed steps; the live suffix adds steps and settles tools. */
function transcriptQuestionId(part: EveMessagePart): string | undefined {
  const request = part.type === "dynamic-tool" ? part.toolMetadata?.eve?.inputRequest : undefined;
  return request?.kind === "question" ? request.requestId : undefined;
}

function mergeActiveTranscriptMessage(stored: EveMessage, live: EveMessage): EveMessage {
  const parts = new Map<string, { step: number; part: EveMessagePart }>();
  const contentSlots = new Map<string, string>();
  for (const message of [stored, live]) {
    let step = 0;
    const positions = new Map<string, number>();
    for (const part of message.parts) {
      if (part.type === "step-start") continue;
      if ("stepIndex" in part && typeof part.stepIndex === "number") step = part.stepIndex;
      const questionId = transcriptQuestionId(part);
      let contentKey: string | undefined;
      if (part.type === "text" || part.type === "reasoning") {
        const base = `${part.type}:${step}`;
        const position = positions.get(base) ?? 0;
        positions.set(base, position + 1);
        const slot = `${base}:${position}`;
        contentKey = part.id === undefined ? contentSlots.get(slot) ?? slot
          : parts.has(slot) ? slot : `${part.type}:native:${part.id}`;
        contentSlots.set(slot, contentKey);
      }
      const key = questionId !== undefined ? `question:${questionId}`
        : part.type === "dynamic-tool" ? `tool:${part.toolCallId}`
        : part.type === "authorization" ? `authorization:${part.name}:${part.attemptId ?? step}`
          : part.type === "file" ? `file:${part.url ?? ""}:${part.filename ?? ""}:${step}` : contentKey ?? `${part.type}:${step}`;
      const previous = parts.get(key)?.part;
      // A truncated replay can begin with the request for an already finished tool.
      if (previous?.type === "dynamic-tool" && previous.state.startsWith("output-")
        && part.type === "dynamic-tool" && !part.state.startsWith("output-")) continue;
      if (previous?.type === "dynamic-tool" && previous.state === "approval-responded"
        && part.type === "dynamic-tool" && part.state !== "approval-responded"
        && !part.state.startsWith("output-")) continue;
      if ((previous?.type === "text" || previous?.type === "reasoning") && previous.state === "done"
        && (part.type === "text" || part.type === "reasoning") && part.state !== "done") continue;
      parts.set(key, { step, part });
    }
  }
  let step: number | undefined;
  const ordered = [...parts.values()].sort((a, b) => a.step - b.step).flatMap(entry => {
    const start = step !== entry.step;
    step = entry.step;
    return start ? [{ type: "step-start" } as EveMessagePart, entry.part] : [entry.part];
  });
  return { ...live, parts: ordered };
}

/**
 * A replay owns the order of the rows it holds while a recovered live hook
 * refreshes them. A live row the replay lacks goes before the next live row
 * the replay holds, or at the end after the last one: a replay that starts at
 * the running turn must not lift that turn above earlier live turns.
 */
export function appendLiveMessages(
  replayed: readonly EveMessage[],
  live: readonly EveMessage[]
): readonly EveMessage[] {
  const currentLive = coalescedMessages(live);
  const indexedReplayed = indexedMessages(replayed);
  const indexedLive = indexedMessages(currentLive);
  const merged = replayed.map((message) => matchingMessage(message, indexedLive) ?? message);
  const positions = new Map(replayed.map((message, index) => [message, index]));
  const before = new Map<number, EveMessage[]>();
  let unplaced: EveMessage[] = [];
  for (const message of currentLive) {
    const saved = matchingMessage(message, indexedReplayed);
    const position = saved === undefined ? undefined : positions.get(saved);
    if (position === undefined) {
      unplaced.push(message);
      continue;
    }
    if (unplaced.length > 0) before.set(position, [...before.get(position) ?? [], ...unplaced]);
    unplaced = [];
  }
  if (before.size === 0) return [...merged, ...unplaced];
  return [...merged.flatMap((message, index) => [...before.get(index) ?? [], message]), ...unplaced];
}

/** Canonical replay owns received rows; native messages own live answers. */
export function appendLiveReplayMessages(
  replayed: readonly EveMessage[], live: readonly EveMessage[],
  events: readonly MessageStreamEvent[], sessionId: string | undefined
): readonly EveMessage[] {
  const canonical = identifyTranscriptMessages(sessionId, events, projectMessages(events));
  return appendLiveMessages(appendLiveMessages(replayed, live), canonical.filter(message => message.role === "user"));
}

/** Removes true replay duplicates while preserving unrelated turns that reused an Eve id. */
export function dedupeTranscriptMessages(messages: readonly EveMessage[]): readonly EveMessage[] {
  const seenIdentities = new Set<string>();
  const seenIds = new Set<string>();
  const seenUnregisteredIds = new Set<string>();
  const seenReceipts = new Set<string>();
  const deduped: EveMessage[] = [];
  for (const message of messages) {
    const identity = registeredTranscriptIdentity(message);
    const receipts = transcriptMessageReceipts.get(message) ?? [];
    const duplicate = receipts.some(receipt => seenReceipts.has(receipt)) || (identity === undefined
      ? seenIds.has(message.id)
      : seenIdentities.has(identity) || seenUnregisteredIds.has(message.id));
    for (const receipt of receipts) seenReceipts.add(receipt);
    if (duplicate) continue;
    deduped.push(message);
    seenIds.add(message.id);
    if (identity === undefined) seenUnregisteredIds.add(message.id);
    else seenIdentities.add(identity);
  }
  return deduped;
}

export async function loadHistoricalTranscriptPage(input: {
  readonly sessionId: string;
  readonly cursor: string | null;
  readonly scope?: "agent-exchanges";
  readonly getToken?: ConsoleApiSessionToken;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  readonly openPerformance?: ChatOpenPerformance;
}): Promise<HistoricalTranscriptPage> {
  const delays = [200, 400, 800, 1_600] as const;
  const sleep = input.sleep ?? waitForHistoricalTranscript;
  let previousRepairProgress: string | undefined;
  let stalledResponses = 0;
  let refreshedAuthentication = false;
  let refreshAuthentication = false;
  for (let attempt = 0; ; ) {
    const forceRefresh = refreshAuthentication;
    refreshAuthentication = false;
    try {
      return await loadHistoricalTranscriptPageOnce(input, forceRefresh);
    } catch (cause) {
      if (cause instanceof HistoricalTranscriptRequestError && cause.status === 401
        && input.getToken !== undefined && !refreshedAuthentication && !input.signal?.aborted) {
        refreshedAuthentication = true;
        refreshAuthentication = true;
        continue;
      }
      if (!(cause instanceof HistoricalTranscriptRequestError)
        || cause.status !== 202
        || cause.code !== "history_rebuilding") {
        throw cause;
      }
      if (cause.repairActive) {
        stalledResponses = 0;
      } else if (cause.repairProgress !== undefined && cause.repairProgress !== previousRepairProgress) {
        previousRepairProgress = cause.repairProgress;
        stalledResponses = 0;
      } else {
        stalledResponses += 1;
        if (stalledResponses > delays.length) throw cause;
      }
      await sleep(
        cause.retryAfterMs ?? delays[Math.min(attempt, delays.length - 1)]!,
        input.signal
      );
      attempt += 1;
    }
  }
}

async function loadHistoricalTranscriptPageOnce(input: {
  readonly sessionId: string;
  readonly cursor: string | null;
  readonly scope?: "agent-exchanges";
  readonly getToken?: ConsoleApiSessionToken;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly openPerformance?: ChatOpenPerformance;
}, forceRefresh = false): Promise<HistoricalTranscriptPage> {
  const now = input.now ?? (() => performance.now());
  const startedAt = now();
  const timeout = AbortSignal.timeout(TRANSCRIPT_REQUEST_TIMEOUT_MS);
  const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
  const url = new URL(`/api/chats/${encodeURIComponent(input.sessionId)}/messages`, browserOrigin());
  if (input.scope !== undefined) url.searchParams.set("scope", input.scope);
  if (input.cursor !== null) {
    url.searchParams.set("cursor", input.cursor);
    // Older reads amortize auth and cursor traversal across a full bounded
    // storage batch. Opening still uses the small default, and bytes stay capped.
    url.searchParams.set("limit", "100");
  }
  const measurement = input.openPerformance?.request(input.sessionId, url);
  dispatchChatTrace(input.sessionId, { phase: "history", status: "started", reason: input.cursor === null ? "refresh" : "pagination" });
  let response: Response | undefined;
  try {
    const getToken = input.getToken;
    const token = getToken === undefined ? undefined : await requestSessionToken(
      options => resolveSessionToken(getToken, options?.skipCache), signal, forceRefresh
    );
    signal.throwIfAborted();
    response = await (input.fetch ?? fetch)(measurement?.url ?? url, {
      credentials: "include",
      headers: { accept: "application/json; puffle-history=partial-v1", ...measurement?.headers,
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
      signal
    });
    const text = await response.text();
    const contentLengthHeader = response.headers.get("content-length");
    const contentLength = contentLengthHeader === null ? Number.NaN : Number(contentLengthHeader);
    const responseBytes = Number.isSafeInteger(contentLength) && contentLength >= 0
      ? contentLength
      : new TextEncoder().encode(text).byteLength;
    const body = parseRecord(text);
    const state = body === undefined ? undefined : stringValue(body.state);
    if (response.status === 202 && state === "rebuilding") {
      throw new HistoricalTranscriptRequestError(
        response.status,
        "history_rebuilding",
        stringValue(body?.repairProgress),
        body?.repairActive === true,
        retryAfterMilliseconds(response.headers.get("retry-after"))
      );
    }
    if (!response.ok) {
      throw new HistoricalTranscriptRequestError(response.status, stringValue(body?.error) ?? "history_request_failed",
        undefined, false, retryAfterMilliseconds(response.headers.get("retry-after")));
    }
    if ((state !== "ready" && state !== "partial") || !Array.isArray(body?.turns) || typeof body.hasMore !== "boolean") {
      throw new HistoricalTranscriptRequestError(response.status, "invalid_history_response");
    }
    const turns = body.turns.map(parseTurn);
    let nextCursor: string | null;
    if (body.nextCursor === null) {
      nextCursor = null;
    } else {
      const parsedCursor = stringValue(body.nextCursor);
      if (parsedCursor === undefined) {
        throw new HistoricalTranscriptRequestError(response.status, "invalid_history_response");
      }
      nextCursor = parsedCursor;
    }
    if (body.hasMore && nextCursor === null) {
      throw new HistoricalTranscriptRequestError(response.status, "invalid_history_response");
    }
    dispatchChatTrace(input.sessionId, { phase: "history", status: state === "ready" ? "ready" : "partial",
      history_complete: state === "ready", has_more: body.hasMore, message_count: turns.length,
      duration_ms: Math.max(0, Math.round(now() - startedAt)),
      ...(response.headers.get("x-puffle-history-request-id") ? { history_request_id: response.headers.get("x-puffle-history-request-id")! } : {}) });
    return {
      state,
      complete: state === "ready" ? body?.complete !== false : body?.complete === false,
      ...(stringValue(body?.repairSourceSessionId) === undefined
        ? {}
        : { repairSourceSessionId: stringValue(body?.repairSourceSessionId) }),
      turns,
      hasMore: body.hasMore,
      nextCursor,
      duration: now() - startedAt,
      responseBytes
    };
  } catch (cause) {
    dispatchChatTrace(input.sessionId, { phase: "history", status: "failed", reason: signal.aborted ? "aborted" : "error",
      ...(response ? { http_status: response.status } : {}), duration_ms: Math.max(0, Math.round(now() - startedAt)) });
    signal.throwIfAborted();
    throw cause;
  } finally {
    measurement?.finish(response, signal.aborted);
  }
}

/** Requests one authenticated, lease-bounded recovery slice outside history reads. */
export async function requestHistoricalTranscriptRepair(input: {
  readonly recover?: boolean;
  readonly sessionId: string;
  readonly getToken: ConsoleApiSessionToken;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** Told about each failed attempt of a recovering request, before it waits to try again. */
  readonly onRetry?: () => void;
}): Promise<HistoricalTranscriptRepair> {
  if (input.recover && input.signal !== undefined) {
    return recoverChatRead(
      async () => {
        try {
          return await requestHistoricalTranscriptRepairOnce(input, false);
        } catch (cause) {
          if (!(cause instanceof HistoricalTranscriptRequestError) || cause.status !== 401 || input.signal?.aborted) {
            throw cause;
          }
          return requestHistoricalTranscriptRepairOnce(input, true);
        }
      },
      input.signal,
      input.sleep ?? waitForChatReadRecovery,
      Infinity,
      input.onRetry
    );
  }
  const sleep = input.sleep ?? waitForHistoricalTranscript;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestHistoricalTranscriptRepairOnce(input);
    } catch (cause) {
      if (input.signal?.aborted
        || attempt >= TRANSCRIPT_REPAIR_RETRY_DELAYS_MS.length
        || !temporaryRepairRequestFailure(cause)) {
        throw cause;
      }
      const delay = cause instanceof HistoricalTranscriptRequestError
        ? cause.retryAfterMs ?? TRANSCRIPT_REPAIR_RETRY_DELAYS_MS[attempt]!
        : TRANSCRIPT_REPAIR_RETRY_DELAYS_MS[attempt]!;
      await sleep(delay, input.signal);
    }
  }
}

async function requestHistoricalTranscriptRepairOnce(input: {
  readonly sessionId: string;
  readonly getToken: ConsoleApiSessionToken;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
}, forceRefresh = true): Promise<HistoricalTranscriptRepair> {
  const url = new URL(
    `/api/chats/${encodeURIComponent(input.sessionId)}/messages/repair`,
    browserOrigin()
  );
  const timeout = AbortSignal.timeout(TRANSCRIPT_REQUEST_TIMEOUT_MS);
  const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
  try {
    let token = await requestSessionToken(input.getToken, signal, forceRefresh);
    if (!forceRefresh && token !== null && sessionTokenNeedsRefresh(token, MIN_REPAIR_TOKEN_LIFETIME_MS)) {
      token = await requestSessionToken(input.getToken, signal, true);
    }
    if (!token) throw new Error("Your sign-in session expired. Reload the page or sign in again.");
    signal.throwIfAborted();
    const response = await (input.fetch ?? fetch)(url, {
      method: "POST",
      credentials: "include",
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      signal
    });
    const body = parseRecord(await response.text());
    const state = stringValue(body?.state);
    if (response.status === 202 && state === "rebuilding") {
      const repairProgress = stringValue(body?.repairProgress);
      const contentRevision = stringValue(body?.contentRevision);
      const retryAfterMs = retryAfterMilliseconds(response.headers.get("retry-after"));
      return {
        state,
        ...(repairProgress === undefined ? {} : { repairProgress }),
        ...(contentRevision === undefined ? {} : { contentRevision }),
        active: body?.repairActive === true,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs })
      };
    }
    if (response.ok && state === "ready") {
      const contentRevision = stringValue(body?.contentRevision);
      return { state, active: false, ...(contentRevision === undefined ? {} : { contentRevision }) };
    }
    if (!response.ok) {
      throw new HistoricalTranscriptRequestError(
        response.status,
        stringValue(body?.error) ?? "history_repair_failed",
        undefined,
        false,
        retryAfterMilliseconds(response.headers.get("retry-after"))
      );
    }
    throw new HistoricalTranscriptRequestError(response.status, "invalid_history_repair_response");
  } catch (cause) {
    signal.throwIfAborted();
    throw cause;
  }
}

/** Clerk refresh has no cancellation input; stop waiting before issuing a late history request. */
async function requestSessionToken(getToken: ConsoleApiSessionToken, signal?: AbortSignal, forceRefresh = true): Promise<string | null> {
  if (signal === undefined) return getToken({ skipCache: forceRefresh });
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => getToken({ skipCache: forceRefresh })).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function temporaryRepairRequestFailure(cause: unknown): boolean {
  if (cause instanceof Error && cause.name === "TimeoutError") return true;
  if (cause instanceof TypeError) return true;
  return cause instanceof HistoricalTranscriptRequestError
    && (cause.status === 429 || cause.status === 502 || cause.status === 503 || cause.status === 504);
}

function retryAfterMilliseconds(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 60
    ? seconds * 1_000
    : undefined;
}

export function waitForHistoricalTranscript(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(done, milliseconds);
    signal?.addEventListener("abort", aborted, { once: true });

    function done() {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }

    function aborted() {
      globalThis.clearTimeout(timer);
      reject(signal?.reason);
    }
  });
}

/** Keeps cached rows ordered while a restarted read discovers newer turns. */
function orderRefreshedTranscriptRuns(
  messages: readonly EveMessage[],
  runs: readonly ChatRun[]
): readonly ChatRun[] {
  const positionByTurnId = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    const turnId = message.metadata?.turnId;
    if (typeof turnId === "string" && !positionByTurnId.has(turnId)) {
      positionByTurnId.set(turnId, index);
    }
  }
  return runs
    .map((run, index) => ({ index, run }))
    .sort((left, right) =>
      (positionByTurnId.get(left.run.id) ?? Number.MAX_SAFE_INTEGER)
      - (positionByTurnId.get(right.run.id) ?? Number.MAX_SAFE_INTEGER)
      || left.index - right.index
    )
    .map(({ run }) => run);
}

function mergeRefreshedTranscriptWithCached(
  cached: HistoricalTranscriptState,
  refreshed: HistoricalTranscriptState
): HistoricalTranscriptState {
  const refreshedTurnIds = new Set(refreshed.seenTurnIds);
  const cachedRunIds = new Set(cached.runs.map((run) => run.id));
  const resolutions = new Map([...cached.deferredResolutions, ...refreshed.deferredResolutions]);
  const cachedMessages = settleResolvedRequests(cached.messages, resolutions);
  const cachedContinuationMessages = settleResolvedRequests(cached.continuationMessages, resolutions);
  // A new stored projection can repair the contents of an already cached turn.
  // Keep cached-only rows, but let the refreshed projection own matching rows.
  const messages = orderRegisteredTranscriptSegments(appendLiveMessages(cachedMessages, refreshed.messages));
  const continuationMessages = orderRegisteredTranscriptSegments(appendLiveMessages(
    cachedContinuationMessages, refreshed.continuationMessages
  ));
  const refreshedRuns = new Map(refreshed.runs.map(run => [run.id, run]));
  const merged = {
    ...cached,
    preparedContext: refreshed.preparedContext,
    deferredResolutions: resolutions,
    seenTurnIds: [...refreshed.seenTurnIds, ...cached.seenTurnIds.filter((id) => !refreshedTurnIds.has(id))],
    turns: orderHistoricalTurns(messages, cached.sessionId,
      [...refreshed.turns, ...cached.turns.filter(turn => !refreshedTurnIds.has(turn.id))]),
    messages,
    continuationMessages,
    runs: orderRefreshedTranscriptRuns(
      messages,
      [...cached.runs.map(run => refreshedRuns.get(run.id) ?? run), ...refreshed.runs.filter((run) => !cachedRunIds.has(run.id))]
    )
  };
  if (refreshed.phase === "loaded") {
    return { ...merged, phase: "loaded", cursor: refreshed.cursor, incomplete: refreshed.incomplete };
  }
  if (refreshed.phase === "beginning") {
    return { ...merged, phase: "beginning", cursor: null, incomplete: false };
  }
  return { ...merged, phase: "incomplete", cursor: null, incomplete: true };
}

function orderHistoricalTurns(messages: readonly EveMessage[], sessionId: string, turns: readonly HistoricalTranscriptTurn[]) {
  const positions = new Map(messages.flatMap((message, index) =>
    typeof message.metadata?.turnId === "string" ? [[message.metadata.turnId, index] as const] : []));
  const position = (turn: HistoricalTranscriptTurn) => positions.get(
    turn.sourceSessionId === sessionId ? turn.turnId : `${turn.sourceSessionId}/${turn.turnId}`
  ) ?? Number.MAX_SAFE_INTEGER;
  return [...turns].sort((left, right) => position(left) - position(right));
}

/** Reads compact turn pages, keeping cached rows visible until a refresh finishes. */
export async function loadStoredTranscript(input: {
  readonly recover?: boolean;
  readonly state: HistoricalTranscriptState;
  readonly getToken?: ConsoleApiSessionToken;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly onState?: (state: HistoricalTranscriptState) => void;
  readonly maxPages?: number;
  /** Read only the verified suffix needed by the model; leave older display rows lazy. */
  readonly prepareContext?: HistoricalContextScope;
  readonly openPerformance?: ChatOpenPerformance;
  /** An independently authorized read for this state's cursor, started ahead of demand. */
  readonly firstPage?: Promise<HistoricalTranscriptPage | undefined>;
}): Promise<HistoricalTranscriptState> {
  const refreshing = input.state.seenTurnIds.length > 0
    && (input.state.cursor === null || input.prepareContext !== undefined);
  // A restarted read begins at the newest page. Its unseen turns are not
  // necessarily older than the cache, so build a fresh ordered transcript.
  let current = refreshing
    ? initialHistoricalTranscript(input.state.sessionId, input.state.tenantKey)
    : input.state;
  if (refreshing) input.onState?.(beginHistoricalTranscriptLoad(input.state));
  for (let pages = 0; ; pages += 1) {
    const loading = beginHistoricalTranscriptLoad(current);
    if (!refreshing) input.onState?.(loading);
    const signal = input.signal;
    const readPage = () => loadHistoricalTranscriptPage({
      sessionId: loading.sessionId,
      cursor: loading.cursor,
      getToken: input.getToken,
      signal,
      fetch: input.fetch,
      openPerformance: input.openPerformance,
      ...(input.recover && signal !== undefined
        ? { sleep: (delay: number) => waitForChatReadRecovery(delay, signal) }
        : {})
    });
    const prefetched = pages === 0 && input.firstPage !== undefined
      ? await awaitHistoricalPage(input.firstPage, signal) : undefined;
    signal?.throwIfAborted();
    const page = prefetched ?? (input.recover && signal !== undefined
      ? await recoverChatRead(readPage, signal)
      : await readPage());
    const next = settleHistoricalTranscriptPage(loading, page);
    const contextMessages = input.prepareContext === "replacement" ? next.messages : next.continuationMessages;
    const prepared = input.prepareContext !== undefined && !next.incomplete
      && (next.phase === "beginning" || continuationContextWindowReady(contextMessages))
      ? { ...next, preparedContext: { scope: input.prepareContext, messages: contextMessages } }
      : next;
    if (next.phase === "incomplete") {
      const incomplete = refreshing
        ? mergeRefreshedTranscriptWithCached(input.state, next)
        : next;
      input.onState?.(incomplete);
      return incomplete;
    }
    if (next.phase === "beginning") {
      const beginning = refreshing
        ? mergeRefreshedTranscriptWithCached(input.state, prepared)
        : prepared;
      input.onState?.(beginning);
      return beginning;
    }
    if (next.cursor === loading.cursor) {
      throw new HistoricalTranscriptRequestError(200, "history_cursor_stalled");
    }
    if (prepared !== next) {
      const ready = refreshing ? mergeRefreshedTranscriptWithCached(input.state, prepared) : prepared;
      input.onState?.(ready);
      return ready;
    }
    const overlapsCache = next.seenTurnIds.some(id => input.state.seenTurnIds.includes(id));
    if (input.prepareContext === undefined && next.messages.length > 0 && (!refreshing || overlapsCache) && pages + 1 >= (input.maxPages ?? Infinity)) {
      const merged = refreshing ? mergeRefreshedTranscriptWithCached(input.state, next) : next;
      const paused = merged.phase === "loaded" && !next.incomplete && refreshing && overlapsCache && input.state.refreshCursor !== undefined
        ? input.state.refreshCursor === null
          ? { ...merged, phase: "beginning" as const, cursor: null }
          : { ...merged, cursor: input.state.refreshCursor }
        : merged;
      input.onState?.(paused);
      return paused;
    }
    const cachedTail = input.state.messages.at(-1);
    const refreshedHead = next.messages[0];
    const adjacentToCache = cachedTail !== undefined && refreshedHead !== undefined
      && !input.state.incomplete && !next.incomplete
      && transcriptMessageSessionId(cachedTail) !== undefined
      && transcriptMessageSessionId(cachedTail) === transcriptMessageSessionId(refreshedHead)
      && transcriptMessageSequence(cachedTail) !== undefined
      && transcriptMessageSequence(cachedTail)! + 1 === transcriptMessageSequence(refreshedHead);
    if (!refreshing || overlapsCache || adjacentToCache) {
      input.onState?.(refreshing ? mergeRefreshedTranscriptWithCached(input.state, next) : next);
    }
    current = next;
  }
}

function awaitHistoricalPage<T>(page: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return page;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    page.then(value => { cleanup(); resolve(value); }, cause => { cleanup(); reject(cause); });
  });
}

export function projectHistoricalTranscriptTurns(
  currentSessionId: string,
  turns: readonly HistoricalTranscriptTurn[]
): readonly EveMessage[] {
  // A saved turn is self-contained. Replaying a whole history into one live
  // reducer repeatedly scans all earlier messages for every later tool event.
  // Project each turn independently, then apply answers stored on later rows.
  const messages = turns.flatMap(turn => projectHistoricalTranscriptTurn(currentSessionId, turn));
  return settleResolvedRequests(messages, rememberResolvedRequests(new Map(), turns));
}

function projectHistoricalTranscriptTurn(
  currentSessionId: string,
  turn: HistoricalTranscriptTurn
): readonly EveMessage[] {
  const turns = [turn];
  const events = eventsForTurn(currentSessionId, turn);
  const messages = projectMessages(events, { retention: "complete" });
  const userMessageIds = receivedMessageIds(events);
  const digestsByMessage = new Map<string, readonly (string | undefined)[]>();
  const agentAvatarsByTurn = new Map<string, string>();
  const cancelledTurnIds = new Map<string, { readonly sourceSessionId: string; readonly sequence: number }>();
  for (const turn of turns) {
    const turnId = turn.sourceSessionId === currentSessionId
      ? turn.turnId
      : `${turn.sourceSessionId}/${turn.turnId}`;
    if (turn.state === "cancelled") cancelledTurnIds.set(turnId, { sourceSessionId: turn.sourceSessionId, sequence: turn.turnSequence });
    if (turn.payload.agentReply === true && typeof turn.payload.agentAvatarPath === "string") {
      agentAvatarsByTurn.set(turnId, turn.payload.agentAvatarPath);
    }
    for (const artifact of turn.payload.artifacts) {
      if (artifact.kind !== "user-message" || !Array.isArray(artifact.parts)) continue;
      const digests = artifact.parts.flatMap((part) => {
        const file = recordValue(part);
        if (file?.type !== "file") return [];
        return [stringValue(file.digest)];
      });
      digestsByMessage.set(JSON.stringify([turnId, stringValue(artifact.messageId)]), digests);
    }
  }
  const projected = messages.map((message) => {
    const avatarPath = agentAvatarsByTurn.get(stringValue(message.metadata?.turnId) ?? "");
    if (message.role === "assistant" && avatarPath !== undefined) {
      return { ...message, metadata: { ...message.metadata, agentAvatarPath: avatarPath } };
    }
    if (message.role !== "user") return message;
    const turnId = stringValue(message.metadata?.turnId);
    const digests = turnId === undefined ? undefined
      : digestsByMessage.get(JSON.stringify([turnId, userMessageIds.get(message.id)]));
    if (digests === undefined) return message;
    let fileIndex = 0;
    const parts = message.parts.map((part) => {
      if (part.type !== "file") return part;
      const digest = digests[fileIndex++];
      return digest === undefined ? part : { ...part, digest } as EveMessagePart;
    });
    return { ...message, parts };
  });
  const identified = identifyTranscriptMessages(currentSessionId, events, projected, "stored");
  if (turn.state === "running") for (const message of identified) activeTranscriptMessages.add(message);
  const deliveredTurnIds = new Set(turns.filter(turn => turn.payload.agentReply === true).map(turn =>
    turn.sourceSessionId === currentSessionId ? turn.turnId : `${turn.sourceSessionId}/${turn.turnId}`));
  for (const message of identified) {
    const cancellation = message.metadata?.turnId === undefined ? undefined : cancelledTurnIds.get(message.metadata.turnId);
    if (cancellation !== undefined) cancelledTranscriptMessages.set(message, cancellation);
    if (message.metadata?.turnId !== undefined && deliveredTurnIds.has(message.metadata.turnId)) {
      // Deliveries consume display positions without consuming Eve turns.
      // Keep their immutable identity separate from live source sequences.
      transcriptMessageIdentities.set(message, JSON.stringify([
        "agent-reply", transcriptMessageSessionId(message), unqualifiedArtifactId(message.metadata.turnId), message.role
      ]));
      deliveredTranscriptMessages.add(message);
      synthesizedTranscriptTurns.add(message);
    }
  }
  return identified;
}

export function projectHistoricalTranscriptRuns(
  currentSessionId: string,
  turns: readonly HistoricalTranscriptTurn[]
): ChatRun[] {
  const events = turns.flatMap((turn) => eventsForTurn(currentSessionId, turn));
  const seconds = turnSeconds(events);
  return runsFromEvents(events).map((run) => {
    const worked = seconds.get(run.id);
    return worked === undefined ? run : { ...run, seconds: worked };
  });
}

/** When each stored message was sent or answered, keyed by its projected message id. */
export function projectHistoricalTranscriptMessageTimestamps(
  currentSessionId: string,
  turns: readonly HistoricalTranscriptTurn[]
): ReadonlyMap<string, string> {
  return messageTimestampsFromEvents(turns.flatMap((turn) => {
    const events = eventsForTurn(currentSessionId, turn);
    // An untimed prompt would borrow the turn's end time, so it shows no time instead.
    const untimedPrompt = turn.payload.artifacts.some(artifact =>
      artifact.kind === "user-message" && stringValue(artifact.at) === undefined);
    return untimedPrompt ? events.filter(event => event.type !== "message.received") : events;
  }));
}

export function transcriptMessageAgentAvatarPath(message: EveMessage): string | undefined {
  const path = (message.metadata as { readonly agentAvatarPath?: unknown } | undefined)?.agentAvatarPath;
  return typeof path === "string" ? path : undefined;
}

/** The turn id replay gives a stored turn's messages in `currentSessionId`'s transcript. */
export function historicalMessageTurnId(
  currentSessionId: string,
  turn: Pick<HistoricalTranscriptTurn, "sourceSessionId" | "turnId">
): string {
  return turn.sourceSessionId === currentSessionId ? turn.turnId : `${turn.sourceSessionId}/${turn.turnId}`;
}

function eventsForTurn(
  currentSessionId: string,
  turn: HistoricalTranscriptTurn
): MessageStreamEvent[] {
  const turnId = historicalMessageTurnId(currentSessionId, turn);
  const base = { sequence: turn.turnSequence, turnId };
  const receivedAt = stringValue(turn.payload.artifacts.find(artifact => artifact.kind === "user-message")?.at);
  // A turn resumed by an answered input request has no user-message artifact.
  // Stored artifacts are ordered by step index, not time, so the honest start
  // is the earliest recorded timestamp, not the first artifact carrying one.
  const earliestArtifactAt = turn.payload.artifacts
    .map(artifact => Date.parse(stringValue(artifact.at) ?? ""))
    .reduce((earliest, at) => at < earliest ? at : earliest, Number.POSITIVE_INFINITY);
  const startedAt = receivedAt
    ?? (Number.isFinite(earliestArtifactAt) ? new Date(earliestArtifactAt).toISOString() : undefined)
    ?? turn.terminalAt;
  const events: MessageStreamEvent[] = [{
    type: "turn.started",
    data: base,
    meta: eventMeta(`${turn.id}:started`, startedAt)
  } as MessageStreamEvent];
  for (const [index, artifact] of replayOrderedArtifacts(turn.payload.artifacts).entries()) {
    const kind = stringValue(artifact.kind);
    const at = stringValue(artifact.at) ?? turn.terminalAt;
    if (kind === "user-message") {
      if (isGoalDispatchMarker(stringValue(artifact.text))) continue;
      events.push({
        type: "message.received",
        data: {
          ...base,
          message: stringValue(artifact.text) ?? "",
          ...(typeof artifact.messageId === "string" ? { messageId: artifact.messageId } : {}),
          ...(nonnegativeInteger(artifact.stepIndex) === undefined ? {} : { stepIndex: artifact.stepIndex }),
          ...(Array.isArray(artifact.parts) ? { parts: artifact.parts.map((value) => {
            const part = recordValue(value);
            if (part?.type !== "file" || typeof part.mediaType !== "string"
              || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(part.mediaType)
              || typeof part.digest !== "string" || !/^[a-f0-9]{64}$/.test(part.digest)) return value;
            return { ...part, url: historicalImageUrl(currentSessionId, turn.sourceSessionId, turn.turnId, `upload:${part.digest}`) };
          }) } : {})
        },
        // eve's reducer keys the projected user message as `meta.id:user`;
        // index 0 takes the `turnId:sequence` fallback form live events get,
        // and later user artifacts in the same turn stay unique for dedup.
        meta: {
          ...eventMeta(index === 0 ? `${turnId}:${turn.turnSequence}` : `${turn.id}:user:${index}`, at),
          ...(Array.isArray(artifact.deliveryIds) ? { deliveryIds: artifact.deliveryIds.filter((id): id is string => typeof id === "string") } : {})
        }
      } as MessageStreamEvent);
      continue;
    }
    if (kind === "assistant-message") {
      const stepIndex = nonnegativeInteger(artifact.stepIndex);
      const message = stringValue(artifact.text);
      if (stepIndex === undefined || message === undefined) continue;
      events.push({
        type: "message.completed",
        data: {
          ...base,
          stepIndex,
          ...(stringValue(artifact.partId) === undefined ? {} : { partId: artifact.partId }),
          // A turn that intentionally delivered nothing keeps the sentinel it
          // streamed as its artifact text; replay it as the null completion
          // the live stream emitted, or the sentinel resurfaces as a visible
          // empty answer row.
          message: hasEmptyDeliverySentinel(message) ? null : message,
          finishReason: stringValue(artifact.finishReason) ?? "stop"
        },
        meta: eventMeta(`${turn.id}:assistant:${index}`, at)
      } as MessageStreamEvent);
      continue;
    }
    if (kind === "reasoning-summary") {
      const stepIndex = nonnegativeInteger(artifact.stepIndex);
      const reasoning = stringValue(artifact.text);
      if (stepIndex === undefined || reasoning === undefined) continue;
      events.push({
        type: "reasoning.completed",
        data: { ...base, stepIndex, reasoning, ...(stringValue(artifact.partId) === undefined ? {} : { partId: artifact.partId }) },
        meta: eventMeta(`${turn.id}:reasoning:${index}`, at)
      } as MessageStreamEvent);
      continue;
    }
    if (kind === "tool") appendToolEvents(events, currentSessionId, turn, turnId, artifact, index, at);
    if (kind === "approval") appendApprovalEvents(events, currentSessionId, turn, turnId, artifact, index, at);
  }
  if (turn.state === "running") return events;
  const terminalType = turn.state === "completed"
    ? "turn.completed"
    : turn.state === "failed"
      ? "turn.failed"
      : "turn.cancelled";
  const failure = turn.payload.artifacts.find((artifact) => artifact.kind === "failure");
  const wait = turn.payload.artifacts.find((artifact) => artifact.kind === "wait");
  const waitedMs = wait === undefined ? undefined : waitedUntil(storedTurnWait(wait), Date.parse(turn.terminalAt ?? ""));
  events.push({
    type: terminalType,
    data: {
      ...base,
      ...(typeof waitedMs === "number" && Number.isFinite(waitedMs) && waitedMs > 0 ? { waitedMs } : {}),
      ...(failure === undefined || stringValue(failure.code) === undefined
        ? {}
        : { code: stringValue(failure.code) }),
      ...(failure === undefined || stringValue(failure.message) === undefined
        ? {}
        : { message: stringValue(failure.message) })
    },
    meta: eventMeta(`${turn.id}:terminal`, turn.terminalAt)
  } as MessageStreamEvent);
  return events;
}

/**
 * Replay a question before the completed tool that shares its call id, or the
 * reducer treats that tool as settled and drops the request and its answer.
 * Stored turns written before approval artifacts carried a step index park
 * every question at the end of the turn, and replaying them there draws the
 * answer row under the reply it preceded live. The artifact's timestamp still
 * says when the request settled, so the event goes back just before the first
 * artifact recorded after it.
 */
function replayOrderedArtifacts(artifacts: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] {
  const movable = new Set<Record<string, unknown>>();
  for (const artifact of artifacts) {
    if (stringValue(artifact.kind) !== "approval"
      || nonnegativeInteger(artifact.stepIndex) !== undefined
      || stringValue(artifact.resolvesTurnId) !== undefined
      || !Number.isFinite(Date.parse(stringValue(artifact.at) ?? ""))) continue;
    movable.add(artifact);
  }
  const parked = artifacts.filter((artifact) => movable.has(artifact));
  const ordered = artifacts.filter((artifact) => !movable.has(artifact));
  for (const artifact of parked) {
    const at = Date.parse(stringValue(artifact.at)!);
    const insertAt = ordered.findIndex((candidate) => {
      const candidateAt = Date.parse(stringValue(candidate.at) ?? "");
      return Number.isFinite(candidateAt) && candidateAt > at;
    });
    ordered.splice(insertAt === -1 ? ordered.length : insertAt, 0, artifact);
  }
  for (const artifact of artifacts) {
    if (stringValue(artifact.kind) !== "approval"
      || stringValue(artifact.requestKind) !== "question"
      || stringValue(artifact.resolvesTurnId) !== undefined) continue;
    const callId = stringValue(recordValue(artifact.action)?.callId);
    if (callId === undefined) continue;
    const toolIndex = ordered.findIndex((candidate) => stringValue(candidate.kind) === "tool"
      && stringValue(candidate.callId) === callId);
    const requestIndex = ordered.indexOf(artifact);
    if (toolIndex < 0 || toolIndex >= requestIndex) continue;
    ordered.splice(requestIndex, 1);
    ordered.splice(toolIndex, 0, artifact);
  }
  return ordered;
}

function appendToolEvents(
  events: MessageStreamEvent[],
  currentSessionId: string,
  turn: HistoricalTranscriptTurn,
  turnId: string,
  artifact: Record<string, unknown>,
  index: number,
  at: string | null
): void {
  const callIdValue = stringValue(artifact.callId);
  const actionKind = stringValue(artifact.actionKind);
  if (callIdValue === undefined || actionKind === undefined) return;
  const callId = qualifiedArtifactId(currentSessionId, turn.sourceSessionId, callIdValue);
  const stepIndex = nonnegativeInteger(artifact.stepIndex) ?? 0;
  const name = stringValue(artifact.name);
  const command = name === "bash" || name === "shell" ? stringValue(artifact.command) : undefined;
  const activity = name === "browser"
    ? browserActivityText(artifact.activity) ?? browserActivityText(recordValue(artifact.output)?.activity)
    : undefined;
  const jobValue = name === "bash" || name === "shell" ? stringValue(artifact.job) : undefined;
  const job = jobValue !== undefined && JOB_ID_PATTERN.test(jobValue) ? jobValue : undefined;
  const input = command !== undefined ? { command } : job !== undefined ? { job } : activity !== undefined ? { activity } : toolActivityInput(name, artifact.input);
  events.push({
    type: "actions.requested",
    data: {
      turnId,
      sequence: turn.turnSequence,
      stepIndex,
      actions: [{ callId, kind: actionKind, ...(name === undefined ? {} : { name, toolName: name }),
        ...(actionKind === "subagent-call" && name !== undefined ? { subagentName: name } : {}),
        ...(input === undefined ? {} : { input }) }]
    },
    meta: eventMeta(`${turn.id}:tool-request:${index}`, name === "run" ? stringValue(artifact.startedAt) ?? null : at)
  } as unknown as MessageStreamEvent);
  const status = stringValue(artifact.status);
  if (status === undefined || status === "requested") return;
  const storedOutput = recordValue(artifact.output);
  // Eve reads a cancelled result with nothing in it as a completed call, so a
  // command Stop cut short would show as finished. Left without a result, it
  // shows as the unfinished step it is.
  if (status === "cancelled" && storedOutput === undefined) return;
  const imageUrl = historicalImageUrl(currentSessionId, turn.sourceSessionId, turn.turnId, callIdValue);
  const artifactUrl = historicalArtifactUrl(currentSessionId, turn.sourceSessionId, turn.turnId, callIdValue);
  const storedScreenshot = recordValue(storedOutput?.screenshot);
  const output = status !== "completed" || storedOutput === undefined
    ? storedOutput
    : name === "show_image" && storedOutput.imageUnavailable !== true
      ? { ...storedOutput, imageUrl }
      : name === "browser"
        // Compact history omits successful result fields. Keep completion visible
        // so a later read clears an older private sign-in request after reload.
        ? { ok: true, ...storedOutput,
          ...(storedScreenshot === undefined ? {} : { screenshot: { ...storedScreenshot, imageUrl } }) }
        : name === "computer" && storedOutput.action === "screenshot"
          ? { ...storedOutput, imageUrl }
        : name === "deliver_file"
          ? { ...storedOutput, downloadUrl: artifactUrl }
        : storedOutput;
  events.push({
    type: "action.result",
    data: {
      turnId,
      sequence: turn.turnSequence,
      stepIndex,
      status,
      result: {
        callId,
        kind: resultKind(actionKind),
        ...(name === undefined ? {} : { toolName: name }),
        ...(output === undefined ? {} : { output })
      },
      ...(recordValue(artifact.error) === undefined ? {} : { error: artifact.error })
    },
    meta: eventMeta(`${turn.id}:tool-result:${index}`, at)
  } as MessageStreamEvent);
}

/** The bytes a live tool result carries inline, for show_image, computer, or browser output. */
function inlineMediaBytes(output: unknown): unknown {
  const record = recordValue(output);
  return record?.imageBase64 ?? record?.screenshotBase64 ?? recordValue(record?.screenshot)?.base64;
}

function historicalImageUrl(
  chatSessionId: string,
  sourceSessionId: string,
  turnId: string,
  callId: string
): string {
  const identifiers = [chatSessionId, sourceSessionId, turnId, callId].map(encodeURIComponent);
  return `/api/chats/${identifiers[0]}/media/${identifiers.slice(1).join("/")}`;
}

function historicalArtifactUrl(
  chatSessionId: string,
  sourceSessionId: string,
  turnId: string,
  callId: string
): string {
  const identifiers = [chatSessionId, sourceSessionId, turnId, callId].map(encodeURIComponent);
  return `/api/chats/${identifiers[0]}/artifacts/${identifiers.slice(1).join("/")}`;
}

function appendApprovalEvents(
  events: MessageStreamEvent[],
  currentSessionId: string,
  turn: HistoricalTranscriptTurn,
  turnId: string,
  artifact: Record<string, unknown>,
  index: number,
  at: string | null
): void {
  const requestIdValue = stringValue(artifact.requestId);
  if (requestIdValue === undefined) return;
  const requestId = qualifiedArtifactId(currentSessionId, turn.sourceSessionId, requestIdValue);
  const requestKind = stringValue(artifact.requestKind) ?? "input";
  const status = stringValue(artifact.status);
  // An answer given after its turn's row was written rides on the next turn.
  // The request itself is in the earlier row, so only the resolution replays.
  const resolvesTurnId = stringValue(artifact.resolvesTurnId);
  if (resolvesTurnId !== undefined) {
    if (status === undefined || status === "requested") return;
    appendApprovalResolution(events, turn, qualifiedArtifactId(currentSessionId, turn.sourceSessionId, resolvesTurnId), requestId, requestKind, artifact, index, at);
    return;
  }
  const action = recordValue(artifact.action);
  const actionCallId = stringValue(action?.callId);
  const actionToolName = stringValue(action?.toolName);
  events.push({
    type: "input.requested",
    data: {
      turnId,
      sequence: turn.turnSequence,
      ...(nonnegativeInteger(artifact.stepIndex) === undefined ? {} : { stepIndex: nonnegativeInteger(artifact.stepIndex) }),
      requests: [{
        requestId,
        kind: requestKind,
        ...(stringValue(artifact.prompt) === undefined ? {} : { prompt: stripModelCitationTokens(stringValue(artifact.prompt)!).trim() }),
        ...(stringValue(artifact.display) === undefined ? {} : { display: stringValue(artifact.display) }),
        ...(typeof artifact.allowFreeform === "boolean" ? { allowFreeform: artifact.allowFreeform } : {}),
        ...(Array.isArray(artifact.options) ? { options: artifact.options.map(cleanStoredOption) } : {}),
        ...(action === undefined ? {} : {
          action: {
            kind: "tool-call",
            ...(actionCallId === undefined ? {} : {
              callId: qualifiedArtifactId(currentSessionId, turn.sourceSessionId, actionCallId)
            }),
            ...(actionToolName === undefined ? {} : { toolName: actionToolName })
          }
        })
      }]
    },
    meta: eventMeta(`${turn.id}:approval-request:${index}`, at)
  } as unknown as MessageStreamEvent);
  if (status === undefined || status === "requested") return;
  appendApprovalResolution(events, turn, turnId, requestId, requestKind, artifact, index, at);
}

function appendApprovalResolution(
  events: MessageStreamEvent[],
  turn: HistoricalTranscriptTurn,
  turnId: string,
  requestId: string,
  requestKind: string,
  artifact: Record<string, unknown>,
  index: number,
  at: string | null
): void {
  const status = stringValue(artifact.status) ?? "resolved";
  const response = questionInputResponse(requestId, artifact);
  events.push(requestKind === "tool-approval"
    ? {
        type: "approval.settled",
        data: { turnId, sequence: turn.turnSequence, requestId, outcome: status },
        meta: eventMeta(`${turn.id}:approval-result:${index}`, at)
      } as unknown as MessageStreamEvent
    : {
        type: "input.resolved",
        data: {
          turnId,
          sequence: turn.turnSequence,
          resolutions: [{
            requestId,
            outcome: status,
            ...(response === undefined ? {} : { response })
          }]
        },
        meta: eventMeta(`${turn.id}:approval-result:${index}`, at)
      } as unknown as MessageStreamEvent);
}

function questionInputResponse(
  requestId: string,
  artifact: Record<string, unknown>
): Record<string, string> | undefined {
  if (stringValue(artifact.requestKind) !== "question") return undefined;
  const response = recordValue(artifact.response);
  if (response === undefined) return undefined;
  const optionId = stringValue(response.optionId);
  const text = stringValue(response.text);
  if (optionId === undefined && text === undefined) return undefined;
  return {
    requestId,
    ...(optionId === undefined ? {} : { optionId }),
    ...(text === undefined ? {} : { text })
  };
}

/** Validates one stored turn in the messages route's shape, which chat log entries share. */
export function parseHistoricalTranscriptTurn(value: unknown): HistoricalTranscriptTurn {
  return parseTurn(value);
}

function parseTurn(value: unknown): HistoricalTranscriptTurn {
  const turn = recordValue(value);
  const payload = recordValue(turn?.payload);
  const id = stringValue(turn?.id);
  const sourceSessionId = stringValue(turn?.sourceSessionId);
  const turnId = stringValue(turn?.turnId);
  const turnSequence = nonnegativeInteger(turn?.turnSequence);
  const sourceTurnSequence = nonnegativeInteger(turn?.sourceTurnSequence);
  const state = stringValue(turn?.state);
  const terminalAt = turn?.terminalAt === null ? null : stringValue(turn?.terminalAt);
  const payloadBytes = nonnegativeInteger(turn?.payloadBytes);
  if (turn === undefined || payload === undefined || id === undefined || sourceSessionId === undefined
    || turnId === undefined || turnSequence === undefined || payloadBytes === undefined
    || (turn.sourceTurnSequence !== undefined && sourceTurnSequence === undefined)
    || (state !== "completed" && state !== "failed" && state !== "cancelled" && state !== "running")
    || terminalAt === undefined
    || (payload.schema !== "puffle-terminal-turn/v1" && payload.schema !== "grell-terminal-turn/v1")
    || !Array.isArray(payload.artifacts)
    || !payload.artifacts.every((artifact) => recordValue(artifact) !== undefined)) {
    throw new HistoricalTranscriptRequestError(200, "invalid_history_response");
  }
  return {
    id,
    sourceSessionId,
    turnId,
    turnSequence,
    ...(sourceTurnSequence === undefined ? {} : { sourceTurnSequence }),
    state,
    terminalAt,
    ...(stringValue(turn?.authoritativeAt) === undefined
      ? {} : { authoritativeAt: stringValue(turn?.authoritativeAt) }),
    payload: {
      schema: payload.schema,
      ...(payload.agentReply === true ? { agentReply: true } : {}),
      artifacts: payload.artifacts as Record<string, unknown>[]
    },
    payloadBytes
  };
}

function eventMeta(id: string, at: string | null): { readonly id: string; readonly at?: string } {
  return { id, ...(at === null ? {} : { at }) };
}

function qualifiedArtifactId(currentSessionId: string, sourceSessionId: string, id: string): string {
  return sourceSessionId === currentSessionId ? id : `${sourceSessionId}/${id}`;
}

function resultKind(actionKind: string): string {
  if (actionKind === "load-skill") return "load-skill-result";
  if (actionKind === "subagent-call") return "subagent-result";
  return "tool-result";
}

function browserOrigin(): string {
  return typeof window === "undefined" ? "http://console.invalid" : window.location.origin;
}

function parseRecord(text: string): Record<string, unknown> | undefined {
  try {
    return recordValue(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * Rows stored before the projection cleaned its requests can still carry
 * provider citation marks in option text; drop them at replay too.
 */
function cleanStoredOption(option: unknown): unknown {
  const entry = recordValue(option);
  if (entry === undefined) return option;
  const label = stringValue(entry.label);
  const description = stringValue(entry.description);
  return {
    ...entry,
    ...(label === undefined ? {} : { label: stripModelCitationTokens(label).trim() }),
    ...(description === undefined ? {} : { description: stripModelCitationTokens(description).trim() })
  };
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonnegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
