import type { ChatTraceRecord } from "../../../agent/lib/chat-trace-contract";
export const CHAT_TRACE_EVENT = "puffle:chat-trace";
/** A scoped bridge for history readers outside React. Contains metadata only. */
export function dispatchChatTrace(sessionId: string, trace: ChatTraceRecord): void {
  try { window.dispatchEvent(new CustomEvent(CHAT_TRACE_EVENT, { detail: { sessionId, trace } })); }
  catch { /* SSR, tests and telemetry failures must not affect history. */ }
}
