import { CHAT_TRACE_VERSION, chatTraceProperties, type ChatTraceRecord } from "./chat-trace-contract.ts";
import { captureSessionEvent, sessionEventIdentity, type SessionEventScope } from "./posthog-events.ts";

/** Verified session identity only. A diagnostic cannot delay, fail or mutate the operation it observes. */
export function captureChatTrace(session: SessionEventScope, record: ChatTraceRecord): void {
  try {
    const identity = sessionEventIdentity(session);
    const properties = chatTraceProperties(record);
    if (identity && properties) captureSessionEvent(identity, "chat_trace", {
      ...properties, trace_side: "backend", trace_schema_version: CHAT_TRACE_VERSION,
      recorded_at_ms: Date.now(), deployment_commit: process.env.VERCEL_GIT_COMMIT_SHA ?? "local",
      deployment_environment: process.env.VERCEL_ENV ?? "development"
    });
  } catch { /* Metadata export never replaces a runtime outcome. */ }
}
