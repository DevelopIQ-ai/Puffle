import { getTerminalTranscriptTurn, listPendingAgentEditProposals, readStoredTranscriptContext, TERMINAL_TURN_PROJECTION_VERSION, writeChatAgentReplyTurn, writeChatMentionRequestTurn } from "@puffle/memory";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";
import { automationDefinitionEditableBy, getDirectAutomationDefinition } from "../../../../../../../agent/lib/automation-definition-authoring";
import { agentEditView } from "@/lib/server/agent-edit-proposals";
import { sameOriginChatMutation } from "@/lib/server/chat-mutation-origin";
import { confirmAgentEditFromMessage } from "../../../../../../../agent/lib/agent-edit-confirmation";
import { configureDefaultManagedModelBilling } from "../../../../../../../agent/lib/model-metering";
import { recordAgentEditConfirmation } from "../../../../../../../agent/lib/agent-edit-confirmation-receipt";

configureDefaultManagedModelBilling();

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const response = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { "cache-control": "private, no-store" }
});

/**
 * The changes an agent proposed from an `@` mention in this chat and is still
 * waiting on the person to apply. Only the chat's owner sees them, and only
 * their own: the speaker was recorded from verified route auth when the
 * mention was accepted.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) return response({ ok: false, error: "bad_session_id" }, 400);
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return response({ ok: false, error: "not_found" }, 404);
    diagnostics.chat(sessionId, permission);
    const proposals = await Promise.all((await listPendingAgentEditProposals(orgId, sessionId)).map(async proposal => {
      const agent = await getDirectAutomationDefinition(orgId, proposal.automationId);
      const canApply = agent !== null && automationDefinitionEditableBy(agent, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId });
      if (!canApply && (proposal.chatSessionId !== sessionId || proposal.speakerId !== `clerk:${caller.userId}`)) return null;
      return { ...agentEditView(proposal, agent?.name ?? null), canApply, approvalRequested: Boolean(proposal.approvalSessionId) };
    }));
    return response({ ok: true, proposals: proposals.filter(proposal => proposal !== null) });
  }, "/api/chats/[sessionId]/agent-edits");
}

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  if (!sameOriginChatMutation(request)) return response({ ok: false, error: "same_origin_required" }, 403);
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) return response({ ok: false, error: "bad_session_id" }, 400);
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return response({ ok: false, error: "not_found" }, 404);
    if (permission !== "owner") return response({ ok: false, error: "send_denied" }, 403);
    diagnostics.chat(sessionId, permission);
    const body = await request.json().catch(() => null);
    if (typeof body?.message !== "string" || !body.message.trim() || body.message.length > 8000
      || typeof body.clientMessageId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(body.clientMessageId)) {
      return response({ ok: false, error: "bad_request" }, 400);
    }
    const environment = process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV ?? "development";
    const turnId = `agent-edit-confirmation:${body.clientMessageId.toLowerCase()}`;
    const receipt = await recordAgentEditConfirmation({ orgId, memberId: caller.userId, sessionId, environment,
      clientMessageId: body.clientMessageId, message: body.message }, async () => {
      const recorded = await getTerminalTranscriptTurn({ orgId, environment, sourceSessionId: sessionId, turnId, projectionVersion: TERMINAL_TURN_PROJECTION_VERSION });
      if (recorded !== null) return { handled: true, message: "This confirmation was already recorded. Nothing was applied again." };
      const outcome = await confirmAgentEditFromMessage({
        caller: { orgId, principalId: `clerk:${caller.userId}`, clerkUserId: caller.userId, clerkOrganizationId: caller.clerkOrgId },
        conversationId: sessionId, message: body.message,
        readContext: async () => {
          const context = await readStoredTranscriptContext({ orgId, environment, chatSessionId: sessionId, projectionVersion: TERMINAL_TURN_PROJECTION_VERSION, includeCurrent: true });
          return context.status === "ready" ? { history: context.messages.slice(-8).map(message => ({
            isPuffle: message.role === "assistant", truncated: message.text.length > 2000,
            text: message.text.length > 2000 ? `${message.text.slice(0, 1000)}\n[...truncated...]\n${message.text.slice(-1000)}` : message.text
          })) } : null;
        }
      });
      if (outcome === null) return { handled: false };
      return { handled: true, message: typeof outcome.body.message === "string" ? outcome.body.message : typeof outcome.body.detail === "string" ? outcome.body.detail
        : "That change could not be saved. Review the pending proposal before trying again.",
      ...(typeof outcome.body.status === "string" ? { status: outcome.body.status } : {}),
      ...(outcome.agentAvatarPath === undefined ? {} : { agentAvatarPath: outcome.agentAvatarPath }) };
    });
    if (receipt.kind !== "done") return response({ ok: false, error: `confirmation_${receipt.kind}`,
      message: "This confirmation could not be verified yet. Check the agent or retry the same confirmation; do not start a new change." }, 409);
    const result = receipt.result;
    if (!result.handled) return response({ ok: true, handled: false });
    const reply = result.message;
    let confirmationRecorded = false;
    try {
      const recorded = await getTerminalTranscriptTurn({ orgId, environment, sourceSessionId: sessionId, turnId, projectionVersion: TERMINAL_TURN_PROJECTION_VERSION });
      if (recorded !== null) confirmationRecorded = true;
      else {
        await writeChatMentionRequestTurn({ orgId, environment, chatSessionId: sessionId, turnId: `${turnId}:request`, message: body.message });
        const saved = await writeChatAgentReplyTurn({ orgId, environment, chatSessionId: sessionId, turnId, reply,
          ...(result.agentAvatarPath === undefined ? {} : { agentAvatarPath: result.agentAvatarPath }) });
        confirmationRecorded = saved === "written" || saved === "duplicate";
      }
    } catch { /* The edit outcome is already authoritative; never start a replacement proposal. */ }
    return response({ ok: true, handled: true, message: reply, confirmationRecorded, status: result.status });
  }, "/api/chats/[sessionId]/agent-edits");
}
