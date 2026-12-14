import { dispatchChatTrace } from "./chat-trace-events";
import type { ChatOpenPerformance } from "./chat-open-performance";
import type { ConsoleApiSessionToken } from "./console-api";
import {
  HistoricalTranscriptRequestError,
  historicalContextReady,
  historicalMessageTurnId,
  historicalTranscriptFromTurns,
  parseHistoricalTranscriptTurn,
  type HistoricalContextScope,
  type HistoricalLaterEnding,
  type HistoricalTranscriptState,
  type HistoricalTranscriptTurn
} from "./historical-transcript";
import { resolveSessionToken } from "./session-auth";
import { chatRequestFailure } from "./chat-diagnostics";
import type { ChatTraceFields } from "../../../agent/lib/chat-trace-contract";

/** Matches the entries route: at most 100 keys and 512 KB of bodies per read. */
const OLDER_ENTRY_LIMIT = 40;
const OLDER_BYTE_BUDGET = 512 * 1024;
const MAX_CATCH_UP_READS = 50;
const REQUEST_TIMEOUT_MS = 3 * 60_000;

/** Where an entry sits in the chat, known before its body loads. */
export interface ChatLogPosition {
  readonly entryKey: string;
  readonly sortAt: string;
  readonly payloadBytes: number;
}

export interface ChatLogBody extends ChatLogPosition {
  readonly changeSeq: number;
  /** Null for an entry without a source turn, which has nothing to draw. */
  readonly turn: HistoricalTranscriptTurn | null;
}

export interface ChatLogOpenResponse {
  readonly chatKey: string;
  readonly headSeq: number;
  readonly skeleton: readonly ChatLogPosition[];
  readonly entries: readonly ChatLogBody[];
  /** The chat's proven current turn, which may sit outside the bodies sent. */
  readonly current?: ChatLogCurrentProof | null;
}

export interface ChatLogChangesResponse {
  readonly chatKey: string;
  readonly headSeq: number;
  readonly entries: readonly ChatLogBody[];
  readonly hasMore: boolean;
  /** The chat's proven current turn, applied to its body once loaded. */
  readonly current?: ChatLogCurrentProof | null;
}

export interface ChatLogCurrentProof {
  readonly entryKey: string;
  readonly sourceTurnSequence: number;
  readonly authoritativeAt: string;
}

/** One chat's log as this tab knows it. Bodies are loaded newest first. */
export interface ChatLogState {
  readonly chatKey: string;
  /** Every change up to this number has been applied. */
  readonly headSeq: number;
  /** Entry keys in display order, oldest first. */
  readonly order: readonly string[];
  readonly positions: ReadonlyMap<string, ChatLogPosition>;
  readonly entries: ReadonlyMap<string, HistoricalTranscriptTurn | null>;
}

export function compareChatLogPositions(left: ChatLogPosition, right: ChatLogPosition): number {
  const time = Date.parse(left.sortAt) - Date.parse(right.sortAt);
  if (time !== 0) return time;
  return left.entryKey < right.entryKey ? -1 : left.entryKey > right.entryKey ? 1 : 0;
}

export function openChatLogState(response: ChatLogOpenResponse): ChatLogState {
  const positions = new Map<string, ChatLogPosition>();
  const order: string[] = [];
  for (const position of response.skeleton) {
    if (positions.has(position.entryKey)) continue;
    positions.set(position.entryKey, position);
    order.push(position.entryKey);
  }
  return withChatLogBodies({ chatKey: response.chatKey, headSeq: response.headSeq, order, positions, entries: new Map() },
    response.entries);
}

/** Applies new and updated entries. A new key takes its place by (sortAt, entryKey). */
export function applyChatLogChanges(state: ChatLogState, response: ChatLogChangesResponse): ChatLogState {
  // With more changes pending, the head is past what this response carried.
  const headSeq = response.hasMore
    ? response.entries.reduce((head, entry) => Math.max(head, entry.changeSeq), state.headSeq)
    : Math.max(state.headSeq, response.headSeq);
  const next = withChatLogBodies(state, response.entries);
  const proven = withChatLogCurrentProof(next, response.current ?? null);
  return headSeq === proven.headSeq ? proven : { ...proven, headSeq };
}

function withChatLogCurrentProof(state: ChatLogState, proof: ChatLogCurrentProof | null): ChatLogState {
  const turn = proof === null ? undefined : state.entries.get(proof.entryKey);
  if (proof === null || turn === undefined || turn === null || turn.payload.agentReply === true
    || (turn.authoritativeAt === proof.authoritativeAt && turn.sourceTurnSequence === proof.sourceTurnSequence)) return state;
  const entries = new Map(state.entries);
  entries.set(proof.entryKey, { ...turn, sourceTurnSequence: proof.sourceTurnSequence, authoritativeAt: proof.authoritativeAt });
  return { ...state, entries };
}

/**
 * The next older keys to read: the ones just before the loaded newest run,
 * newest first, within the entries route's count and byte budget.
 */
export function olderChatLogKeys(
  state: ChatLogState,
  limit = OLDER_ENTRY_LIMIT,
  byteBudget = OLDER_BYTE_BUDGET
): string[] {
  const keys: string[] = [];
  let bytes = 0;
  for (let index = loadedRunStart(state) - 1; index >= 0 && keys.length < limit; index -= 1) {
    const key = state.order[index]!;
    if (state.entries.has(key)) continue;
    const size = state.positions.get(key)?.payloadBytes ?? 0;
    if (keys.length > 0 && bytes + size > byteBudget) break;
    keys.push(key);
    bytes += size;
  }
  return keys;
}

/**
 * Applies bodies read for `requested`. The route keeps the oldest bodies when
 * its budget runs out, so a requested key older than one it returned, or any
 * key of an empty answer, is no longer in this chat's log.
 */
export function applyChatLogEntries(
  state: ChatLogState,
  requested: readonly string[],
  bodies: readonly ChatLogBody[]
): ChatLogState {
  const next = withChatLogBodies(state, bodies);
  const returned = new Set(bodies.map(body => body.entryKey));
  const newestReturned = bodies.reduce<ChatLogPosition | undefined>((newest, body) =>
    newest === undefined || compareChatLogPositions(body, newest) > 0 ? body : newest, undefined);
  const gone = new Set(requested.filter(key => {
    if (returned.has(key)) return false;
    const position = next.positions.get(key);
    return position !== undefined && (newestReturned === undefined || compareChatLogPositions(position, newestReturned) < 0);
  }));
  if (gone.size === 0) return next;
  const positions = new Map(next.positions);
  const entries = new Map(next.entries);
  for (const key of gone) {
    positions.delete(key);
    entries.delete(key);
  }
  return { ...next, order: next.order.filter(key => !gone.has(key)), positions, entries };
}

/**
 * This tab's chat logs, held by chat key. Every session of a chat reads the
 * same log, so a session that continues an open chat adopts what is loaded.
 */
export class ChatLogStore {
  private readonly logs = new Map<string, ChatLogState>();
  private readonly sessions = new Map<string, string>();

  constructor(private readonly limit = 10) {}

  get(tenantKey: string, sessionId: string): ChatLogState | undefined {
    const chatKey = this.sessions.get(JSON.stringify([tenantKey, sessionId]));
    return chatKey === undefined ? undefined : this.logs.get(JSON.stringify([tenantKey, chatKey]));
  }

  has(tenantKey: string, sessionId: string): boolean {
    return this.get(tenantKey, sessionId) !== undefined;
  }

  set(tenantKey: string, sessionId: string, log: ChatLogState): void {
    const logKey = JSON.stringify([tenantKey, log.chatKey]);
    this.sessions.set(JSON.stringify([tenantKey, sessionId]), log.chatKey);
    this.logs.delete(logKey);
    this.logs.set(logKey, log);
    while (this.logs.size > this.limit) this.forget(this.logs.keys().next().value!);
  }

  /** Points `to` at the log `from` reads. Returns false when `from` has none. */
  adopt(tenantKey: string, from: string, to: string): boolean {
    const chatKey = this.sessions.get(JSON.stringify([tenantKey, from]));
    if (chatKey === undefined || !this.logs.has(JSON.stringify([tenantKey, chatKey]))) return false;
    this.sessions.set(JSON.stringify([tenantKey, to]), chatKey);
    return true;
  }

  /** Drops the session's log and every session that reads it. */
  delete(tenantKey: string, sessionId: string): void {
    const chatKey = this.sessions.get(JSON.stringify([tenantKey, sessionId]));
    this.sessions.delete(JSON.stringify([tenantKey, sessionId]));
    if (chatKey !== undefined) this.forget(JSON.stringify([tenantKey, chatKey]));
  }

  clear(): void {
    this.logs.clear();
    this.sessions.clear();
  }

  private forget(logKey: string): void {
    this.logs.delete(logKey);
    const [tenantKey, chatKey] = JSON.parse(logKey) as [string, string];
    for (const [sessionKey, key] of this.sessions) {
      if (key === chatKey && (JSON.parse(sessionKey) as [string, string])[0] === tenantKey) this.sessions.delete(sessionKey);
    }
  }
}

/**
 * Whether `next` continues the chat open on `openSessionId`: its verified
 * lineage names the open session. Anything else is a different chat.
 */
export function continuesOpenChat(input: {
  readonly openSessionId: string;
  readonly nextSessionId: string;
  readonly nextPriorSessionIds: readonly string[];
}): boolean {
  return input.nextSessionId !== input.openSessionId && input.nextPriorSessionIds.includes(input.openSessionId);
}

export function chatLogComplete(state: ChatLogState): boolean {
  return loadedRunStart(state) === 0;
}

const derivedTranscripts = new WeakMap<ChatLogState, { readonly key: string; readonly state: HistoricalTranscriptState }>();

/**
 * The stored transcript the workspace draws: only the contiguous newest run of
 * loaded entries, so an older body loaded out of turn never leaves a hole.
 * The same log state always yields the same transcript object.
 */
export function chatLogTranscript(
  log: ChatLogState,
  input: { readonly sessionId: string; readonly tenantKey: string; readonly prepareContext?: HistoricalContextScope }
): HistoricalTranscriptState {
  const key = JSON.stringify([input.sessionId, input.tenantKey, input.prepareContext ?? null]);
  const cached = derivedTranscripts.get(log);
  if (cached?.key === key) return cached.state;
  const start = loadedRunStart(log);
  const loaded = log.order.slice(start).flatMap(entryKey => {
    const turn = log.entries.get(entryKey);
    return turn === null || turn === undefined ? [] : [turn];
  });
  // A later ending is drawn beside its reply, never replayed: as a turn it
  // would end that reply a second time and move the chat's run status.
  const turns = loaded.filter(turn => turn.laterEnding !== true);
  const laterEndings = chatLogLaterEndings(input.sessionId, turns, loaded.filter(turn => turn.laterEnding === true));
  const derived = historicalTranscriptFromTurns({
    sessionId: input.sessionId,
    tenantKey: input.tenantKey,
    turns,
    complete: start === 0,
    cursor: start === 0 ? "" : `chat-log:${log.order[start - 1]}`,
    ...(input.prepareContext === undefined ? {} : { prepareContext: input.prepareContext })
  });
  const state = laterEndings.length === 0 ? derived : { ...derived, laterEndings };
  derivedTranscripts.set(log, { key, state });
  return state;
}

/** Later endings whose reply is drawn and ended differently. A repeat of the reply's own ending adds nothing. */
function chatLogLaterEndings(
  sessionId: string,
  turns: readonly HistoricalTranscriptTurn[],
  endings: readonly HistoricalTranscriptTurn[]
): HistoricalLaterEnding[] {
  const replies = new Map(turns.map(turn => [turn.id, turn]));
  return endings.flatMap(ending => {
    if (ending.state === "running") return [];
    const reply = replies.get(ending.id);
    if (reply === undefined || reply.state === ending.state) return [];
    const terminal = ending.payload.artifacts[0];
    const code = typeof terminal?.code === "string" ? terminal.code : undefined;
    const message = typeof terminal?.message === "string" ? terminal.message : undefined;
    return [{
      turnId: historicalMessageTurnId(sessionId, reply),
      state: ending.state,
      at: ending.terminalAt,
      ...(code === undefined ? {} : { code }),
      ...(message === undefined ? {} : { message })
    }];
  });
}

function loadedRunStart(state: ChatLogState): number {
  let start = state.order.length;
  while (start > 0 && state.entries.has(state.order[start - 1]!)) start -= 1;
  return start;
}

function withChatLogBodies(state: ChatLogState, bodies: readonly ChatLogBody[]): ChatLogState {
  if (bodies.length === 0) return state;
  let order = state.order as string[];
  const positions = new Map(state.positions);
  const entries = new Map(state.entries);
  let copied = false;
  for (const body of bodies) {
    const position = { entryKey: body.entryKey, sortAt: body.sortAt, payloadBytes: body.payloadBytes };
    const known = positions.get(body.entryKey);
    // A position is fixed on first write; keep the place this tab already drew it in.
    positions.set(body.entryKey, known === undefined ? position : { ...known, payloadBytes: body.payloadBytes });
    entries.set(body.entryKey, body.turn);
    if (known !== undefined) continue;
    if (!copied) { order = [...order]; copied = true; }
    let index = order.length;
    while (index > 0 && compareChatLogPositions(positions.get(order[index - 1]!)!, position) > 0) index -= 1;
    order.splice(index, 0, body.entryKey);
  }
  return { ...state, order, positions, entries };
}

export interface ChatLogRequest {
  readonly sessionId: string;
  readonly getToken?: ConsoleApiSessionToken;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly openPerformance?: ChatOpenPerformance;
  readonly now?: () => number;
}

/** GET /log: every entry's place plus the newest bodies. */
export async function fetchChatLogOpen(input: ChatLogRequest): Promise<ChatLogOpenResponse> {
  const body = await requestChatLog(input, "log", undefined, body => Array.isArray(body.skeleton) ? body.entries : undefined);
  if (!Array.isArray(body.skeleton)) throw invalidResponse();
  return {
    chatKey: chatKeyOf(body),
    headSeq: changeNumber(body.headSeq),
    skeleton: body.skeleton.map(parsePosition),
    entries: parseBodies(body.entries),
    current: currentProof(body.current)
  };
}

/** GET /log?since=N: entries changed after N, oldest change first. */
export async function fetchChatLogChanges(input: ChatLogRequest & { readonly since: number }): Promise<ChatLogChangesResponse> {
  const body = await requestChatLog({ ...input, openPerformance: undefined }, "log", { since: String(input.since) },
    body => body.entries);
  if (typeof body.hasMore !== "boolean") throw invalidResponse();
  return {
    chatKey: chatKeyOf(body), headSeq: changeNumber(body.headSeq), entries: parseBodies(body.entries), hasMore: body.hasMore,
    current: currentProof(body.current)
  };
}

function currentProof(value: unknown): ChatLogCurrentProof | null {
  if (value === null || value === undefined || typeof value !== "object") return null;
  const proof = value as Record<string, unknown>;
  const entryKey = stringValue(proof.entryKey);
  const authoritativeAt = stringValue(proof.authoritativeAt);
  const sequence = proof.sourceTurnSequence;
  if (entryKey === undefined || authoritativeAt === undefined || !Number.isFinite(Date.parse(authoritativeAt))
    || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) return null;
  return { entryKey, sourceTurnSequence: sequence, authoritativeAt };
}

/** POST /log/entries: bodies for named keys of this chat. */
export async function fetchChatLogEntries(input: ChatLogRequest & { readonly keys: readonly string[] }): Promise<ChatLogBody[]> {
  const body = await requestChatLog({ ...input, openPerformance: undefined }, "log/entries", undefined,
    body => body.entries, { keys: input.keys });
  return parseBodies(body.entries);
}

/**
 * Applies every change after the state's head. A chat whose log identity
 * changed, or whose head went backwards, is opened again instead.
 */
export async function catchUpChatLog(state: ChatLogState, input: ChatLogRequest): Promise<ChatLogState> {
  let current = state;
  for (let reads = 0; reads < MAX_CATCH_UP_READS; reads += 1) {
    const changes = await fetchChatLogChanges({ ...input, since: current.headSeq });
    if (changes.chatKey !== current.chatKey || changes.headSeq < current.headSeq) {
      return openChatLog(await fetchChatLogOpen(input), input);
    }
    const next = applyChatLogChanges(current, changes);
    if (!changes.hasMore || next.headSeq === current.headSeq) return loadChatLogCurrent(next, changes.current, input);
    current = next;
  }
  return current;
}

/** Opens a log from its open response, loading the proven current turn when the response left its body out. */
export async function openChatLog(response: ChatLogOpenResponse, input: ChatLogRequest): Promise<ChatLogState> {
  return loadChatLogCurrent(openChatLogState(response), response.current, input);
}

/** Reads an unloaded current body before applying its proof, preserving the gapless loaded run. */
async function loadChatLogCurrent(
  state: ChatLogState,
  proof: ChatLogCurrentProof | null | undefined,
  input: ChatLogRequest
): Promise<ChatLogState> {
  if (proof === null || proof === undefined || !state.positions.has(proof.entryKey)) return state;
  const loaded = state.entries.has(proof.entryKey) ? state : await loadChatLogThrough(state, proof.entryKey, input);
  return withChatLogCurrentProof(loaded, proof);
}

/** Reads the next older bodies before the loaded run. Returns the same state when none are left. */
export async function loadOlderChatLog(state: ChatLogState, input: ChatLogRequest): Promise<ChatLogState> {
  const keys = olderChatLogKeys(state);
  if (keys.length === 0) return state;
  return applyChatLogEntries(state, keys, await fetchChatLogEntries({ ...input, keys }));
}

/**
 * The log entry a transcript message key belongs to. Stored turns are keyed
 * `[session, sequence, role, turn, ...]` and agent replies
 * `["agent-reply", session, turn, role]`; anything else names no entry.
 */
export function chatLogEntryKeyForMessage(messageKey: string): string | undefined {
  let parts: unknown;
  try { parts = JSON.parse(messageKey); } catch { return undefined; }
  if (!Array.isArray(parts)) return undefined;
  const [first, second, third, fourth] = parts as unknown[];
  if (first === "agent-reply") {
    return typeof second === "string" && typeof third === "string" ? `${second}/${third}` : undefined;
  }
  return typeof first === "string" && typeof fourth === "string" ? `${first}/${fourth}` : undefined;
}

/**
 * Reads older bodies until `entryKey` joins the loaded run, so a saved reading
 * line is restored without reading past it. A key outside the log gets one
 * ordinary older read.
 */
export async function loadChatLogThrough(state: ChatLogState, entryKey: string, input: ChatLogRequest): Promise<ChatLogState> {
  if (!state.positions.has(entryKey)) return loadOlderChatLog(state, input);
  let current = state;
  for (;;) {
    const index = current.order.indexOf(entryKey);
    if (index < 0 || index >= loadedRunStart(current)) return current;
    const next = await loadOlderChatLog(current, input);
    if (next === current) return current;
    current = next;
  }
}

/**
 * The fallback when a continued chat's fresh context read failed: read older
 * bodies until the loaded entries hold the model context `scope` needs, or the
 * log is fully loaded. Each step is reported so its rows can be drawn.
 */
export async function loadChatLogForContext(
  state: ChatLogState,
  input: ChatLogRequest & {
    readonly tenantKey: string;
    readonly scope: HistoricalContextScope;
    readonly onState?: (state: ChatLogState) => void;
  }
): Promise<ChatLogState> {
  const view = { sessionId: input.sessionId, tenantKey: input.tenantKey, prepareContext: input.scope };
  let current = state;
  while (!historicalContextReady(chatLogTranscript(current, view), input.scope)) {
    const next = await loadOlderChatLog(current, input);
    if (next === current) break;
    current = next;
    input.onState?.(current);
  }
  return current;
}

async function requestChatLog(
  input: ChatLogRequest,
  path: "log" | "log/entries",
  search: Record<string, string> | undefined,
  tracedEntries: (body: Record<string, unknown>) => unknown,
  json?: unknown
): Promise<Record<string, unknown>> {
  const now = input.now ?? (() => performance.now());
  const startedAt = now();
  const url = new URL(`/api/chats/${encodeURIComponent(input.sessionId)}/${path}`, browserOrigin());
  for (const [name, value] of Object.entries(search ?? {})) url.searchParams.set(name, value);
  const readId = crypto.randomUUID();
  let attempt = 0;
  for (let refreshed = false; ; refreshed = true) {
    attempt++;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
    const measurement = input.openPerformance?.request(input.sessionId, url);
    const clientRequestId = measurement?.headers["x-puffle-history-client-request-id"] ?? crypto.randomUUID();
    const correlation = { history_read_id: readId, client_request_id: clientRequestId, request_attempt: attempt,
      ...(measurement === undefined ? {} : { chat_open_id: measurement.headers["x-puffle-chat-open-id"] }) };
    let stage: NonNullable<ChatTraceFields["request_stage"]> = "auth";
    let response: Response | undefined;
    dispatchChatTrace(input.sessionId, { phase: "history", status: "started", reason: "log", ...correlation });
    try {
      const getToken = input.getToken;
      const token = getToken === undefined ? undefined : await resolveSessionToken(getToken, refreshed);
      signal.throwIfAborted();
      stage = "fetch";
      response = await (input.fetch ?? fetch)(measurement?.url ?? url, {
        method: json === undefined ? "GET" : "POST",
        credentials: "include",
        headers: {
          accept: "application/json",
          "x-puffle-chat-log-progress": "1",
          ...(json === undefined ? {} : { "content-type": "application/json" }),
          ...measurement?.headers,
          "x-puffle-history-client-request-id": clientRequestId,
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` })
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        signal
      });
      stage = "body";
      const body = parseRecord(await response.text());
      stage = "validate";
      if (response.status === 401 && getToken !== undefined && !refreshed) {
        dispatchChatTrace(input.sessionId, { phase: "history", status: "rejected", reason: "http", ...correlation,
          request_stage: stage, http_status: response.status, response_received: true });
        continue;
      }
      if (!response.ok) {
        throw new HistoricalTranscriptRequestError(response.status, stringValue(body?.error) ?? "history_request_failed",
          undefined, false, retryAfterMilliseconds(response.headers.get("retry-after")));
      }
      const entries = body === undefined || body.ok !== true ? undefined : tracedEntries(body);
      if (body === undefined || !Array.isArray(entries)) throw invalidResponse(response.status);
      dispatchChatTrace(input.sessionId, { phase: "history", status: "ready", reason: "log", history_complete: true,
        ...correlation, response_received: true, http_status: response.status,
        ...(response.headers.get("x-puffle-history-request-id") ? { history_request_id: response.headers.get("x-puffle-history-request-id")! } : {}),
        ...(typeof body.hasMore === "boolean" ? { has_more: body.hasMore } : {}),
        message_count: entries.length, duration_ms: Math.max(0, Math.round(now() - startedAt)) });
      return body;
    } catch (cause) {
      dispatchChatTrace(input.sessionId, { phase: "history", status: "failed", reason: signal.aborted ? "aborted" : "error",
        ...correlation, ...chatRequestFailure(cause, stage, signal, timeout), response_received: response !== undefined,
        ...(response?.headers.get("x-puffle-history-request-id") ? { history_request_id: response.headers.get("x-puffle-history-request-id")! } : {}),
        ...(response ? { http_status: response.status } : {}), duration_ms: Math.max(0, Math.round(now() - startedAt)) });
      signal.throwIfAborted();
      throw cause;
    } finally {
      measurement?.finish(response, signal.aborted);
    }
  }
}

function parseBodies(value: unknown): ChatLogBody[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value.map(parseBody);
}

function parsePosition(value: unknown): ChatLogPosition {
  const row = recordValue(value);
  const entryKey = stringValue(row?.entryKey);
  const sortAt = stringValue(row?.sortAt);
  const payloadBytes = row?.payloadBytes;
  if (entryKey === undefined || sortAt === undefined || !Number.isFinite(Date.parse(sortAt))
    || typeof payloadBytes !== "number" || !Number.isSafeInteger(payloadBytes) || payloadBytes < 0) {
    throw invalidResponse();
  }
  return { entryKey, sortAt, payloadBytes };
}

function parseBody(value: unknown): ChatLogBody {
  const position = parsePosition(value);
  const row = recordValue(value)!;
  const changeSeq = changeNumber(row.changeSeq);
  // Every writer records a source turn. An entry without one has nothing to draw.
  if (stringValue(row.sourceSessionId) === undefined || stringValue(row.turnId) === undefined || row.state === null) {
    return { ...position, changeSeq, turn: null };
  }
  const turn = parseHistoricalTranscriptTurn({ ...row, turnSequence: row.turnSequence ?? 0 });
  return { ...position, changeSeq, turn: row.kind === "ending" ? { ...turn, laterEnding: true } : turn };
}

function chatKeyOf(body: Record<string, unknown>): string {
  const chatKey = stringValue(body.chatKey);
  if (chatKey === undefined) throw invalidResponse();
  return chatKey;
}

function changeNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalidResponse();
  return value;
}

function invalidResponse(status = 200): HistoricalTranscriptRequestError {
  return new HistoricalTranscriptRequestError(status, "invalid_history_response");
}

function retryAfterMilliseconds(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 60 ? seconds * 1_000 : undefined;
}

function browserOrigin(): string {
  return typeof window === "undefined" ? "http://console.invalid" : window.location.origin;
}

function parseRecord(text: string): Record<string, unknown> | undefined {
  try { return recordValue(JSON.parse(text)); } catch { return undefined; }
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
