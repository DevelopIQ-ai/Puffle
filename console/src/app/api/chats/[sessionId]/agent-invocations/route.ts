import { chatPermission, getReadableChatLineage, withConsoleOrg } from "@/lib/server/console";
import { sameOriginChatMutation } from "@/lib/server/chat-mutation-origin";
import { automationAgentMentionDeliveryId, enqueueAutomationAgentMention, recoverChatAgentMention } from "../../../../../../../agent/lib/automation-agent-mentions.ts";
import { hasAutomationAgentMention } from "../../../../../../../agent/lib/automation-agent-address.ts";
import { after } from "next/server";
import { wakeAutomationQueue } from "../../../../../../../agent/lib/automation-preview-dispatch.ts";
import { eveInternalConnection } from "../../../../../../../agent/lib/eve-internal-connection.ts";
import { getStoredTerminalTranscriptCompleteness, listChatAgentInvocations, listPendingChatAgentRuns, TERMINAL_TURN_PROJECTION_VERSION, withActiveTenant, withTenant } from "@puffle/memory";
import { pendingApprovalIntent } from "@/lib/server/connections";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const CLIENT_MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const response = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { "cache-control": "private, no-store" }
});

export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) return response({ ok: false }, 400);
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return response({ ok: false }, 404);
    diagnostics.chat(sessionId, permission);
    const chat = await getReadableChatLineage(orgId, caller, sessionId);
    if (chat === null || chat.sessionId !== sessionId) return response({ ok: false }, 404);
    if (chat.environment === null) return response({ ok: false }, 409);
    const environment = chat.environment;
    const tasks = await withActiveTenant(orgId, tenant => withTenant(tenant, async () => {
      const history = await getStoredTerminalTranscriptCompleteness({ orgId, environment, chatSessionId: sessionId,
        sourceSessionIds: [...chat.priorSessionIds, sessionId].reverse(), projectionVersion: TERMINAL_TURN_PROJECTION_VERSION });
      return history.revoked ? null : listChatAgentInvocations(orgId, sessionId);
    }));
    if (tasks === null) return response({ ok: false }, 404);
    const clientMessageId = new URL(request.url).searchParams.get("clientMessageId");
    if (clientMessageId !== null) {
      if (permission !== "owner") return response({ ok: false, error: "send_denied" }, 403);
      if (!CLIENT_MESSAGE_ID.test(clientMessageId)) return response({ ok: false, error: "invalid_invocation" }, 400);
      const deliveryId = automationAgentMentionDeliveryId({ type: "chat", version: 1, config: {} }, "chat", `chat:${sessionId}:${clientMessageId.toLowerCase()}`);
      const invocation = await recoverChatAgentMention(orgId, sessionId, deliveryId);
      if (invocation !== null) scheduleDispatch(request, orgId, invocation.runId);
      return response({ ok: true, invocation });
    }
    const runs = permission === "owner" ? await listPendingChatAgentRuns(orgId, sessionId) : [];
    const visible = await Promise.all((tasks ?? []).map(async task => {
      const intent = task.permission && permission === "owner"
        ? await pendingApprovalIntent(orgId, task.permission.sessionId, task.permission.callId, caller) : null;
      return { ...task, permission: intent && task.permission ? { ...task.permission, intent } : null };
    }));
    return response({ ok: true, tasks: visible, runs });
  }, "/api/chats/[sessionId]/agent-invocations");
}

/**
 * A message carrying an `@agent` mention becomes an agent run whose answer is
 * delivered back into this chat's transcript instead of starting a Puffle
 * turn. The client falls back to an ordinary send when nothing matches, so a
 * name that resolves to no agent still reaches Puffle as plain text.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  if (!sameOriginChatMutation(request)) return response({ ok: false, error: "same_origin_required" }, 403);
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) return response({ ok: false, error: "bad_session_id" }, 400);
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return response({ ok: false, error: "not_found" }, 404);
    diagnostics.chat(sessionId, permission);
    if (permission !== "owner") return response({ ok: false, error: "send_denied" }, 403);
    const body = await request.json().catch(() => null);
    const message = typeof body?.message === "string" ? body.message : "";
    const clientMessageId = typeof body?.clientMessageId === "string" ? body.clientMessageId : "";
    if (message.trim() === "" || message.length > 8000 || !CLIENT_MESSAGE_ID.test(clientMessageId)) {
      return response({ ok: false, error: "invalid_invocation" }, 400);
    }
    if (!hasAutomationAgentMention(message)) return response({ ok: false, error: "no_matching_agent" }, 404);
    const deliveryId = `chat:${sessionId}:${clientMessageId.toLowerCase()}`;
    const result = await enqueueAutomationAgentMention({
      orgId,
      conversation: { type: "chat", version: 1, config: { target: sessionId } },
      message,
      deliveryId,
      speakerId: `clerk:${caller.userId}`,
      invoker: { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId }
    });
    if (result.kind === "unmatched" || result.kind === "forbidden") return response({ ok: false, error: "no_matching_agent" }, 404);
    if (result.kind === "ambiguous") return response({ ok: false, error: "ambiguous_agent" }, 409);
    scheduleDispatch(request, orgId, result.runId);
    return response({ ok: true, runId: result.runId, automationId: result.automationId, agentName: result.agentName });
  }, "/api/chats/[sessionId]/agent-invocations");
}

// Starts an accepted mention now instead of on the minute tick. Elsewhere the
// runtime's gateway worker wakes the agent's queue; the tick stays the fallback.
function scheduleDispatch(request: Request, orgId: string, runId: string): void {
  if (process.env.VERCEL_ENV === "preview") {
    schedulePreviewDispatch(request, runId);
    return;
  }
  if (eveInternalConnection() === null) return;
  after(() => wakeAutomationQueue(orgId, runId).catch(() => {
    console.warn("agent_mention_wake_failed", { runId });
  }));
}

// Preview has no cron worker. Resume only an already accepted occurrence,
// through the runtime's existing owner/tenant/lease checks.
function schedulePreviewDispatch(request: Request, runId: string): void {
  const deploymentHost = process.env.VERCEL_URL;
  const authorization = request.headers.get("authorization");
  if (process.env.VERCEL_ENV === "preview" && deploymentHost
    && /^[a-z0-9-]+\.vercel\.app$/iu.test(deploymentHost) && authorization?.startsWith("Bearer ")) {
    const origin = `https://${deploymentHost}`;
    after(async () => {
      try {
        const launched = await fetch(`${origin}/eve/v1/automations/preview-dispatch`, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
          headers: { authorization, origin, "content-type": "application/json" },
          body: JSON.stringify({ runId })
        });
        if (!launched.ok && launched.status !== 409) {
          console.warn("preview_agent_dispatch_failed", { runId, status: launched.status });
        }
      } catch {
        console.warn("preview_agent_dispatch_failed", { runId, reason: "unavailable" });
      }
    });
  }
}
