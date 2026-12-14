/** Content-free chat evidence shared by the browser and verified server routes. */
export const CHAT_TRACE_VERSION = 1;
export const CHAT_TRACE_MAX_ROWS = 40;
export const CHAT_TRACE_PHASES = ["lifecycle", "delivery", "stream", "reconcile", "render", "history", "projection", "card", "anomaly", "health", "scroll", "queue", "replay"] as const;
export type ChatTracePhase = typeof CHAT_TRACE_PHASES[number];
export const CHAT_TRACE_REASONS = ["initial", "update", "source_changed", "order_changed", "message_removed", "duplicate_message", "parts_removed", "text_regressed", "card_changed", "sequence_regressed", "stream_failure", "hidden", "visible", "unmount", "send", "queue", "steer", "cancel", "error", "refresh", "pagination", "repair", "log", "aborted", "http", "timeout", "network", "snapshot", "dropped", "unavailable", "accepted", "failed", "completed", "reconnect", "evicted", "stale", "second_ending", "stale_coverage", "retry"] as const;
export type ChatTraceReason = typeof CHAT_TRACE_REASONS[number];
export type ChatTraceSource = "live" | "replay" | "stored" | "pending" | "continuation" | "mixed" | "unknown";
export interface ChatTraceRow {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly turn_id?: string;
  readonly turn_sequence?: number;
  readonly source?: ChatTraceSource;
  readonly source_session_id?: string;
  readonly delivery_ids?: readonly string[];
  readonly parts: number;
  readonly sources: number;
  readonly text_chars?: number;
  readonly cards?: readonly { readonly id: string; readonly state: string }[];
}

export const CHAT_REQUEST_STAGES = ["auth", "fetch", "body", "validate"] as const;
export const CHAT_ERROR_NAMES = ["Error", "TypeError", "SyntaxError", "AbortError", "TimeoutError", "NetworkError", "ClerkOfflineError", "ClerkAPIResponseError", "SessionTokenLookupError", "SessionExpiredError", "other"] as const;
export const CHAT_TRANSPORT_CODES = ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"] as const;
export const CHAT_QUEUE_BLOCKERS = ["paused", "restoring_queue", "failed_message", "editing", "removing", "sending_queue", "in_flight", "missing_session", "access_pending", "running", "pending_input", "retired", "execution_not_ready", "replay_pending", "stored_context", "agent_not_ready"] as const;
export type ChatQueueBlocker = typeof CHAT_QUEUE_BLOCKERS[number];
/** One opening replay, from the shell choosing a read to the composer taking sends again. */
export const CHAT_REPLAY_STEPS = ["open", "access", "page", "resume", "tail", "range", "retry", "repair", "follow", "handoff"] as const;
export const CHAT_REPLAY_MODES = ["cursor", "page", "resume"] as const;
/** Why a send during an opening replay was held instead of going past it. */
export const CHAT_REPLAY_HOLDS = ["unseen_turn", "running", "missing_session", "execution_error", "failed_chat", "execution_not_ready"] as const;
export type ChatReplayHold = typeof CHAT_REPLAY_HOLDS[number];
/** What made the composer queue a message instead of sending it. */
export const CHAT_QUEUE_ENTRIES = ["replay", "stored_context", "reconnecting_question", "running", "following", "paused", "steer_refused"] as const;
export type ChatQueueEntry = typeof CHAT_QUEUE_ENTRIES[number];
export const CHAT_RECOVERY_REASONS = ["opening", "unseen-turn"] as const;
export const CHAT_CONVERSATION_STATUSES = ["queued", "running", "waiting", "done", "failed", "stopped", "unknown"] as const;
export const CHAT_AGENT_STATUSES = ["ready", "submitted", "streaming", "resuming", "error", "unknown"] as const;
export const CHAT_HISTORY_STATUSES = ["ready", "loading", "failed"] as const;
const ID_FIELDS = ["mount_id", "tab_id", "delivery_id", "request_id", "turn_id", "event_id", "connection_id", "history_request_id", "chat_open_id", "card_id", "frontend_commit", "client_request_id", "queue_id", "history_read_id", "replay_id"] as const;
const NUMBER_FIELDS = ["trace_sequence", "recorded_at_ms", "elapsed_ms", "duration_ms", "event_sequence", "stream_index", "first_event_index", "last_event_index", "event_count", "message_count", "live_count", "replay_count", "stored_count", "pending_count", "before_count", "after_count", "rows_omitted", "projection_version", "turn_sequence", "source_start_index", "source_end_index", "http_status", "error_cause_status", "dropped_events", "transport_failures", "unaccepted_events", "last_ack_sequence", "replay_dropped_mutations", "replay_dropped_bytes", "scroll_top", "scroll_height", "viewport_height", "queue_wait_ms", "request_attempt", "request_index", "request_count", "incomplete_reads", "failed_reads", "response_bytes", "auth_ms", "headers_ms", "retry_delay_ms", "run_sequence", "refusal_count"] as const;
const BOOLEAN_FIELDS = ["running", "history_complete", "has_more", "truncated", "online", "at_bottom", "accepted", "terminal", "response_received", "visible", "read_complete", "sends_past_replay", "cached", "revalidating_cache", "execution_error", "queued_now", "session_not_ready"] as const;
export type ChatTraceFields = Partial<Record<typeof ID_FIELDS[number], string>>
  & Partial<Record<typeof NUMBER_FIELDS[number], number>>
  & Partial<Record<typeof BOOLEAN_FIELDS[number], boolean>> & {
    readonly reason?: ChatTraceReason;
    readonly source?: ChatTraceSource;
    readonly status?: string;
    readonly event_type?: string;
    readonly milestone?: string;
    readonly card_outcome?: string;
    readonly before?: readonly ChatTraceRow[];
    readonly after?: readonly ChatTraceRow[];
    readonly turn_ids?: readonly string[];
    readonly request_stage?: typeof CHAT_REQUEST_STAGES[number];
    readonly error_name?: typeof CHAT_ERROR_NAMES[number];
    readonly error_cause_name?: typeof CHAT_ERROR_NAMES[number];
    readonly transport_error_code?: typeof CHAT_TRANSPORT_CODES[number];
    readonly abort_source?: "none" | "timeout" | "caller";
    readonly queue_blockers?: readonly ChatQueueBlocker[];
    readonly replay_step?: typeof CHAT_REPLAY_STEPS[number];
    readonly replay_mode?: typeof CHAT_REPLAY_MODES[number];
    readonly replay_holds?: readonly ChatReplayHold[];
    readonly queue_entry?: readonly ChatQueueEntry[];
    readonly recovery_reason?: typeof CHAT_RECOVERY_REASONS[number];
    readonly chat_status?: typeof CHAT_CONVERSATION_STATUSES[number];
    readonly agent_status?: typeof CHAT_AGENT_STATUSES[number];
    readonly history_status?: typeof CHAT_HISTORY_STATUSES[number];
  };
export type ChatTraceRecord = ChatTraceFields & { readonly phase: ChatTracePhase };

const SOURCES = ["live", "replay", "stored", "pending", "continuation", "mixed", "unknown"];
const STATUSES = ["ready", "running", "waiting", "loading", "partial", "incomplete", "done", "failed", "stopped", "error", "written", "duplicate", "revoked", "missing_chat", "completed", "cancelled", "started", "unavailable", "accepted", "rejected", "uncertain", "pending"];
export const CHAT_TRACE_EVENT_TYPES = ["message.received", "message.appended", "message.completed", "turn.started", "turn.completed", "turn.failed", "turn.cancelled", "session.waiting", "session.completed", "session.failed", "input.requested", "input.resolved", "authorization.required", "authorization.completed", "approval.candidate", "approval.settled",
  "delivery.admitted", "delivery.consumed", "delivery.settled", "turn.paused", "turn.settled", "session.ended", "interaction.opened", "interaction.settled", "response.submitted", "response.admitted", "response.settled"];
const MILESTONES = ["attachments_ready", "send_dispatched", "request_auth", "request_fetch", "response_accepted", "receipt_received", "first_text_event", "first_text_painted", "approve", "reject", "connect", "continue"];
const CARD_STATES = ["input-streaming", "input-available", "approval-requested", "approval-responded", "output-available", "output-error", "output-denied", "unknown"];
const CARD_OUTCOMES = ["requested", "answered", "approved", "denied", "ignored", "invalid", "authorized", "declined", "failed", "timed-out", "cancelled", "pending", "rejected", "stale", "unknown", "accepted", "withdrawn", "interrupted", "abandoned", "expired"];
export const chatTraceId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_:./-]{1,192}$/.test(value);
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function rows(value: unknown): ChatTraceRow[] | undefined {
  if (!Array.isArray(value) || value.length > CHAT_TRACE_MAX_ROWS) return undefined;
  const result: ChatTraceRow[] = [];
  for (const row of value) {
    if (!object(row) || !chatTraceId(row.id) || !["user", "assistant", "system"].includes(String(row.role)) || !count(row.parts) || !count(row.sources)) return undefined;
    if (row.text_chars !== undefined && !count(row.text_chars)) return undefined;
    if (row.source_session_id !== undefined && !chatTraceId(row.source_session_id)) return undefined;
    if (row.delivery_ids !== undefined && (!Array.isArray(row.delivery_ids) || row.delivery_ids.length > 12 || !row.delivery_ids.every(chatTraceId))) return undefined;
    if (row.turn_id !== undefined && !chatTraceId(row.turn_id) || row.turn_sequence !== undefined && !count(row.turn_sequence)
      || row.source !== undefined && !SOURCES.includes(String(row.source))) return undefined;
    if (row.cards !== undefined && (!Array.isArray(row.cards) || row.cards.length > 12)) return undefined;
    const cards: { id: string; state: string }[] = [];
    for (const card of row.cards ?? []) {
      if (!object(card) || !chatTraceId(card.id) || !CARD_STATES.includes(String(card.state))) return undefined;
      cards.push({ id: card.id, state: String(card.state) });
    }
    result.push({ id: row.id, role: row.role as ChatTraceRow["role"], parts: row.parts, sources: row.sources,
      ...(row.text_chars === undefined ? {} : { text_chars: Number(row.text_chars) }),
      ...(row.source_session_id === undefined ? {} : { source_session_id: String(row.source_session_id) }),
      ...(row.delivery_ids === undefined ? {} : { delivery_ids: [...row.delivery_ids] }),
      ...(row.turn_id === undefined ? {} : { turn_id: String(row.turn_id) }),
      ...(row.turn_sequence === undefined ? {} : { turn_sequence: Number(row.turn_sequence) }),
      ...(row.source === undefined ? {} : { source: row.source as ChatTraceSource }),
      ...(cards.length === 0 ? {} : { cards }) });
  }
  return result;
}

/** Reject malformed records and copy only structural fields, including every nested row. */
export function chatTraceProperties(value: unknown): Record<string, string | number | boolean> | undefined {
  if (!object(value) || !CHAT_TRACE_PHASES.includes(value.phase as ChatTracePhase)) return undefined;
  const out: Record<string, string | number | boolean> = { trace_schema_version: CHAT_TRACE_VERSION, trace_phase: String(value.phase) };
  for (const key of ID_FIELDS) {
    if (value[key] === undefined) continue;
    if (!chatTraceId(value[key])) return undefined;
    out[key] = value[key];
  }
  for (const key of NUMBER_FIELDS) {
    if (value[key] === undefined) continue;
    if (!count(value[key])) return undefined;
    out[key] = value[key];
  }
  for (const key of BOOLEAN_FIELDS) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "boolean") return undefined;
    out[key] = value[key];
  }
  for (const [key, allowed] of [["reason", CHAT_TRACE_REASONS], ["source", SOURCES], ["status", STATUSES], ["event_type", CHAT_TRACE_EVENT_TYPES], ["milestone", MILESTONES], ["card_outcome", CARD_OUTCOMES], ["request_stage", CHAT_REQUEST_STAGES], ["error_name", CHAT_ERROR_NAMES], ["error_cause_name", CHAT_ERROR_NAMES], ["transport_error_code", CHAT_TRANSPORT_CODES], ["abort_source", ["none", "timeout", "caller"]], ["replay_step", CHAT_REPLAY_STEPS], ["replay_mode", CHAT_REPLAY_MODES], ["recovery_reason", CHAT_RECOVERY_REASONS], ["chat_status", CHAT_CONVERSATION_STATUSES], ["agent_status", CHAT_AGENT_STATUSES], ["history_status", CHAT_HISTORY_STATUSES]] as const) {
    if (value[key] === undefined) continue;
    if (!(allowed as readonly unknown[]).includes(value[key])) return undefined;
    out[key] = String(value[key]);
  }
  for (const [key, allowed] of [["queue_blockers", CHAT_QUEUE_BLOCKERS], ["replay_holds", CHAT_REPLAY_HOLDS], ["queue_entry", CHAT_QUEUE_ENTRIES]] as const) {
    const list = value[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > allowed.length
      || !list.every(item => (allowed as readonly unknown[]).includes(item))) return undefined;
    out[key] = JSON.stringify(list);
  }
  for (const key of ["before", "after"] as const) {
    if (value[key] === undefined) continue;
    const parsed = rows(value[key]);
    if (parsed === undefined) return undefined;
    out[`${key}_rows`] = JSON.stringify(parsed);
  }
  if (value.turn_ids !== undefined) {
    if (!Array.isArray(value.turn_ids) || value.turn_ids.length > CHAT_TRACE_MAX_ROWS || !value.turn_ids.every(chatTraceId)) return undefined;
    out.turn_ids = JSON.stringify(value.turn_ids);
  }
  return out;
}

/** Input responses and connection challenges contain private values; extract only their identity/outcome. */
export function chatTraceCards(eventType: string, data: unknown): ChatTraceFields[] {
  if (!object(data)) return [];
  const candidates = eventType === "input.requested" ? data.requests : eventType === "input.resolved" ? data.resolutions
    : [data];
  if (!Array.isArray(candidates)) return [];
  return candidates.slice(0, 20).flatMap(candidate => {
    if (!object(candidate)) return [];
    const id = candidate.interactionId ?? candidate.requestId ?? candidate.attemptId ?? candidate.candidateId;
    if (!chatTraceId(id)) return [];
    const outcome = CARD_OUTCOMES.includes(String(candidate.outcome)) ? String(candidate.outcome)
      : eventType.endsWith("requested") || eventType.endsWith("required") || eventType === "interaction.opened" ? "requested"
        : eventType === "response.submitted" ? "pending" : "unknown";
    return [{ card_id: id, card_outcome: outcome }];
  });
}
