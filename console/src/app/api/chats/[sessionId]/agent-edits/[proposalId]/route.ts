import { writeChatAgentReplyTurn } from "@puffle/memory";
import { chatPermission, withConsoleOrg } from "@/lib/server/console";
import { sameOriginChatMutation } from "@/lib/server/chat-mutation-origin";
import { decideAgentEdit } from "../../../../../../../../agent/lib/agent-edit-decisions";
import { configureDefaultManagedModelBilling } from "../../../../../../../../agent/lib/model-metering";

configureDefaultManagedModelBilling();

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const PROPOSAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const response = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { "cache-control": "private, no-store" }
});

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string; proposalId: string }> }) {
  if (!sameOriginChatMutation(request)) return response({ ok: false, error: "same_origin_required" }, 403);
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId, proposalId } = await params;
    if (!SESSION_ID.test(sessionId) || !PROPOSAL_ID.test(proposalId)) return response({ ok: false, error: "bad_request" }, 400);
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission === "none" || permission === "unclaimed") return response({ ok: false, error: "not_found" }, 404);
    diagnostics.chat(sessionId, permission);
    const body = await request.json().catch(() => null);
    const decision = body?.decision;
    if (decision !== "apply" && decision !== "dismiss" && decision !== "request_approval") return response({ ok: false, error: "bad_request" }, 400);
    const speakerId = `clerk:${caller.userId}`;
    const outcome = await decideAgentEdit({
      caller: { orgId, principalId: speakerId, clerkUserId: caller.userId, clerkOrganizationId: caller.clerkOrgId },
      conversationId: sessionId, speakerId, proposalId, decision
    });
    if (outcome.body.ok === true && (outcome.body.status === "applied" || outcome.body.status === "dismissed")
      && typeof outcome.body.message === "string") {
      let confirmationRecorded = true;
      try {
        const receipt = await writeChatAgentReplyTurn({
          orgId, environment: process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV ?? "development",
          chatSessionId: sessionId, turnId: `agent-edit-${outcome.body.status}:${proposalId}`, reply: outcome.body.message,
          ...(outcome.agentAvatarPath === undefined ? {} : { agentAvatarPath: outcome.agentAvatarPath })
        });
        confirmationRecorded = receipt === "written" || receipt === "duplicate";
      } catch {
        // The decision is already saved. A failed chat receipt must not offer another apply.
        confirmationRecorded = false;
      }
      return response({ ...outcome.body, confirmationRecorded }, outcome.status);
    }
    return response(outcome.body, outcome.status);
  }, "/api/chats/[sessionId]/agent-edits/[proposalId]");
}
