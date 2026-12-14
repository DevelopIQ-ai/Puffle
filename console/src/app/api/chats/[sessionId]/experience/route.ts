import { after, NextResponse } from "next/server";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";
import { captureSessionEvent, consoleEventIdentity, postHogEventSink } from "../../../../../../../agent/lib/posthog-events";
import { parseChatExperienceEvents } from "@/lib/server/chat-experience";

/**
 * Browser-side chat experience events (when the first word reached the screen,
 * cancelled or re-sent while waiting, tab hidden, reconnects, error banners)
 * forwarded to PostHog as the verified person in the verified org. The body is
 * a bounded batch of allowlisted kinds with numeric timings and short codes;
 * nothing else in it is forwarded, so a page cannot put text into telemetry.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none") {
      return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (permission !== "unclaimed") diagnostics.chat(sessionId, permission);
    let body: unknown;
    try {
      const text = await request.text();
      if (new TextEncoder().encode(text).byteLength > 64_000) return NextResponse.json({ ok: false, error: "batch_too_large" }, { status: 413 });
      body = JSON.parse(text);
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const events = parseChatExperienceEvents(body);
    if (events === undefined) return NextResponse.json({ ok: false, error: "bad_events" }, { status: 400 });
    const identity = await consoleEventIdentity({ orgId, userId: caller.userId, clerkOrgId: caller.clerkOrgId, sessionId });
    const sink = identity === undefined ? undefined : postHogEventSink(identity.project);
    let accepted = 0;
    if (identity !== undefined && sink !== undefined) {
      for (const event of events) if (captureSessionEvent(identity, `chat_${event.kind}`, event.kind === "trace" ? {
        ...event.properties, trace_side: "frontend",
        deployment_commit: process.env.VERCEL_GIT_COMMIT_SHA ?? "local",
        deployment_environment: process.env.VERCEL_ENV ?? "development"
      } : event.properties, sink)) accepted++;
      if (sink !== undefined && events.length > 0) after(async () => {
        try {
          await sink.flush();
        } catch {
          console.warn("chat_trace_export_failed", { chat_id: sessionId, event_count: events.length });
        }
      });
    }
    // This acknowledges local queuing, not independent proof of PostHog ingestion.
    return NextResponse.json({ ok: true, accepted });
  }, "/api/chats/[sessionId]/experience");
}
