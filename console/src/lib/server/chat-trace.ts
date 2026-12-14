import { after } from "next/server";
import { chatTraceProperties, type ChatTraceRecord } from "../../../../agent/lib/chat-trace-contract";
import { captureSessionEvent, consoleEventIdentity, postHogEventSink } from "../../../../agent/lib/posthog-events";

/** Called only after route auth and chat permission. Enrichment/export runs after the response. */
export function queueConsoleChatTrace(scope: { orgId: string; userId: string; clerkOrgId?: string; sessionId: string }, record: ChatTraceRecord): void {
  const properties = chatTraceProperties(record);
  if (!properties) return;
  try {
    after(async () => {
      try {
        const identity = await consoleEventIdentity(scope);
        if (!identity) return;
        const sink = postHogEventSink(identity.project);
        captureSessionEvent(identity, "chat_trace", { ...properties, trace_side: "backend",
          deployment_commit: process.env.VERCEL_GIT_COMMIT_SHA ?? "local", deployment_environment: process.env.VERCEL_ENV ?? "development" }, sink);
        await sink?.flush();
      } catch { console.warn("chat_trace_export_failed", { chat_id: scope.sessionId, trace_phase: record.phase }); }
    });
  } catch { /* No Next request lifetime in isolated harnesses. */ }
}
