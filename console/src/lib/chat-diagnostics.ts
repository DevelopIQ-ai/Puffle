import { CHAT_ERROR_NAMES, CHAT_QUEUE_BLOCKERS, CHAT_TRANSPORT_CODES, type ChatQueueBlocker, type ChatTraceFields } from "../../../agent/lib/chat-trace-contract.ts";

/** Only known classes, status numbers and transport codes, never private error text. */
export function chatErrorDetails(cause: unknown): ChatTraceFields {
  let name: unknown;
  let causeName: ChatTraceFields["error_cause_name"];
  let causeStatus: number | undefined;
  let transportCode: ChatTraceFields["transport_error_code"];
  try {
    name = cause instanceof Error ? cause.name : undefined;
    let current = cause;
    for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
      if (depth === 1) {
        const currentName = current.name;
        causeName = CHAT_ERROR_NAMES.find(known => known === currentName) ?? "other";
        const status = "status" in current ? current.status : undefined;
        if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) causeStatus = status;
      }
      const code = "code" in current ? current.code : undefined;
      transportCode ??= CHAT_TRANSPORT_CODES.find(known => known === code);
      current = current.cause;
    }
  } catch { /* Error subclasses can have getters; diagnostics must preserve the original failure. */ }
  return {
    error_name: CHAT_ERROR_NAMES.find(known => known === name) ?? "other",
    ...(causeName === undefined ? {} : { error_cause_name: causeName }),
    ...(causeStatus === undefined ? {} : { error_cause_status: causeStatus }),
    ...(transportCode === undefined ? {} : { transport_error_code: transportCode }),
  };
}

/** Browser errors often expose no transport code. Never infer one from prose. */
export function chatRequestFailure(
  cause: unknown,
  stage: NonNullable<ChatTraceFields["request_stage"]>,
  signal: AbortSignal,
  timeout: AbortSignal
): ChatTraceFields {
  return {
    ...chatErrorDetails(cause),
    request_stage: stage,
    abort_source: signal.aborted ? timeout.aborted && signal.reason === timeout.reason ? "timeout" : "caller" : "none",
    ...(typeof navigator === "undefined" ? {} : { online: navigator.onLine }),
    ...(typeof document === "undefined" ? {} : { visible: document.visibilityState === "visible" })
  };
}

export function chatQueueBlockers(state: Partial<Record<ChatQueueBlocker, boolean>>): ChatQueueBlocker[] {
  return CHAT_QUEUE_BLOCKERS.filter(blocker => state[blocker] === true);
}

type DiagnosticState = Readonly<Record<string, string | number | boolean | null | undefined>>;
type DiagnosticEntry = {
  at: number;
  kind: "stream" | "ui" | "state" | "commit";
  reason: string;
  component?: string;
};

/** One bounded, content-free trace per chat boundary. Never schedules React updates. */
export class ChatDiagnostics {
  private entries: DiagnosticEntry[] = [];
  private dropped = 0;
  private chatId?: string;
  private turnId?: string;
  private states = new Map<string, DiagnosticState>();
  private commits: Record<string, number> = {};

  identify(chatId?: string, turnId?: string): void {
    if (chatId !== undefined && chatId !== this.chatId) {
      this.chatId = chatId;
      this.turnId = undefined;
    }
    if (turnId !== undefined) this.turnId = turnId;
  }

  /** Reasons are static codes, never prompt text, URLs, or stream payloads. */
  record(kind: DiagnosticEntry["kind"], reason: string, component?: string): void {
    if (this.entries.length === 100) {
      this.entries.shift();
      this.dropped++;
    }
    this.entries.push({ at: Date.now(), kind, reason: reason.slice(0, 160), component });
  }

  commit(component: string, state: DiagnosticState): void {
    const previous = this.states.get(component);
    const changed = previous === undefined ? "mount" : Object.keys(state)
      .filter((key) => !Object.is(previous[key], state[key])).join(",") || "unchanged";
    this.states.set(component, { ...state });
    this.commits[component] = (this.commits[component] ?? 0) + 1;
    this.record("commit", changed, component);
  }

  snapshot() {
    return {
      chat_id: this.chatId,
      $ai_session_id: this.chatId,
      turn_id: this.turnId,
      chat_diagnostic_trace: this.entries.map((entry) => ({ ...entry })),
      chat_diagnostic_dropped: this.dropped,
      chat_commit_counts: { ...this.commits }
    };
  }
}
