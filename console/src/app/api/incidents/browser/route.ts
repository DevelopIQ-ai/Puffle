import { after } from "next/server";
import { withConsoleOrg, chatPermission } from "@/lib/server/console";
import { reportErrorIncident } from "../../../../../../agent/lib/production-incident";
import { admitScopedProductionIncident } from "../../../../../../agent/lib/production-incident-receipts";

export async function POST(request: Request): Promise<Response> {
  // A browser crash report cannot create cross-origin Slack notifications.
  if (request.headers.get("origin") !== new URL(request.url).origin
    || !request.headers.get("content-type")?.startsWith("application/json")) return new Response(null, { status: 403 });
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const reader = request.body?.getReader();
    if (!reader) return new Response(null, { status: 400 });
    let text = "";
    try {
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        if (text.length > 512) { await reader.cancel(); return new Response(null, { status: 413 }); }
      }
      const input = JSON.parse(text) as { kind?: unknown; occurrenceId?: unknown; sessionId?: unknown };
      if (input.kind !== "browser_render_failed" || typeof input.occurrenceId !== "string"
        || !/^[a-f0-9-]{36}$/i.test(input.occurrenceId)) return new Response(null, { status: 400 });
      const occurrenceId = input.occurrenceId;
      let sessionId: string | undefined;
      if (typeof input.sessionId === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(input.sessionId)) {
        const permission = await chatPermission(orgId, caller, input.sessionId);
        if (permission !== "none" && permission !== "unclaimed") {
          sessionId = input.sessionId;
          diagnostics.chat(sessionId, permission);
        }
      }
      after(async () => {
        console.info("puffle_browser_crash", { request_id: occurrenceId });
        await reportErrorIncident({ kind: "browser_crashed", orgId, ownerUserId: caller.userId, occurrenceId, requestId: occurrenceId, sessionId,
        operation: "console.chat.render", failureCode: "browser_render_failed" }, undefined, { admit: admitScopedProductionIncident }); });
      return new Response(null, { status: 202 });
    } catch { return new Response(null, { status: 400 }); }
    finally { reader.releaseLock(); }
  }, "/api/incidents/browser");
}
