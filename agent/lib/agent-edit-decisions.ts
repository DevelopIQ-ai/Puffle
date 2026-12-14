import {
  AutomationAdmissionFrozenError, beginApplyAgentEditProposal, claimAgentEditProposal,
  finishAgentEditProposal, getAgentEditProposal, releaseAgentEditProposal,
  listAutomationDefinitionConversations, requestAgentEditApproval, writeChatAgentReplyTurn
} from "@puffle/memory";
import {
  AutomationDefinitionOwnershipError, AutomationDefinitionStaleError,
  applyAgentEditChanges, automationDefinitionEditableBy, getDirectAutomationDefinition
} from "./automation-definition-authoring.ts";
import { automationAgentAvatarPath } from "./automation-agent-avatar-art.ts";

export type AgentEditDecision = "apply" | "dismiss" | "request_approval";
export interface AgentEditCaller {
  orgId: string;
  principalId: string;
  clerkUserId: string;
  clerkOrganizationId: string;
}
type AgentEditOutcome = { body: Record<string, unknown>; status: number; agentAvatarPath?: string };
const result = (body: Record<string, unknown>, status = 200): AgentEditOutcome => ({ body, status });

/** Channel adapters verify identity and conversation access; all edit rules live here. */
export async function decideAgentEdit(input: {
  caller: AgentEditCaller; conversationId: string; speakerId: string;
  proposalId: string; decision: AgentEditDecision;
}) {
  const { caller, conversationId, speakerId, proposalId, decision } = input;
  const { orgId } = caller;
  const proposal = await getAgentEditProposal(orgId, proposalId);
  if (proposal === null || (proposal.chatSessionId !== conversationId && proposal.approvalSessionId !== conversationId)) {
    return result({ ok: false, error: "not_found" }, 404);
  }
  const existing = await getDirectAutomationDefinition(orgId, proposal.automationId);
  const canEdit = existing !== null && automationDefinitionEditableBy(existing, {
    principalId: caller.clerkUserId, clerkOrganizationId: caller.clerkOrganizationId
  });
  // The chat confirmation is the agent's reply, so it carries the agent's avatar.
  const confirmed = (body: Record<string, unknown>): AgentEditOutcome => ({ ...result(body),
    ...(existing === null ? {} : { agentAvatarPath: automationAgentAvatarPath(existing.avatarTone, existing.avatarShape) }) });
  const requester = proposal.chatSessionId === conversationId && proposal.speakerId === speakerId;
  if (!requester && !canEdit) return result({ ok: false, error: "speaker_required" }, 403);
  if (proposal.status !== "pending") return result({ ok: false, error: "not_pending", status: proposal.status }, 409);
  if (decision === "dismiss") {
    const dismissed = await claimAgentEditProposal({ orgId, proposalId, status: "dismissed", decidedBy: speakerId });
    return dismissed === null ? result({ ok: false, error: "not_pending" }, 409)
      : confirmed({ ok: true, status: "dismissed", message: "Change dismissed. Nothing was changed." });
  }
  if (existing === null) {
    await claimAgentEditProposal({ orgId, proposalId, status: "stale", decidedBy: speakerId });
    return result({ ok: false, error: "agent_not_found" }, 404);
  }
  if (existing.updatedAt.getTime() !== proposal.baseUpdatedAt.getTime()) {
    await claimAgentEditProposal({ orgId, proposalId, status: "stale", decidedBy: speakerId });
    return result({ ok: false, error: "stale", detail: "This agent was edited after the change was proposed. Ask again to get a fresh proposal." }, 409);
  }
  if (decision === "request_approval") {
    const sessionId = (await listAutomationDefinitionConversations(orgId)).get(proposal.automationId)?.sessionId;
    if (!sessionId) return result({ ok: false, error: "approval_unavailable", detail: "The owner's agent conversation is unavailable. The owner can approve this proposal here." }, 409);
    if (!await requestAgentEditApproval(orgId, proposalId, sessionId)) return result({ ok: false, error: "not_pending" }, 409);
    await writeChatAgentReplyTurn({
      orgId, environment: process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV ?? "development", chatSessionId: sessionId,
      turnId: `agent-edit-approval:${proposalId}`, reply: `Owner approval requested for ${existing.name}: ${proposal.summary}`,
      agentAvatarPath: automationAgentAvatarPath(existing.avatarTone, existing.avatarShape)
    });
    return result({ ok: true, status: "approval_requested", automationId: proposal.automationId, sessionId,
      message: "Owner approval requested. Nothing has changed yet." });
  }
  if (!canEdit) return result({ ok: false, error: "agent_edit_not_allowed", detail: "This change needs the agent owner's approval. Use Request owner approval." }, 403);
  const claimed = await beginApplyAgentEditProposal({ orgId, proposalId, decidedBy: speakerId });
  if (claimed === null) return result({ ok: false, error: "not_pending" }, 409);
  try {
    await applyAgentEditChanges(caller, existing, claimed.changes, proposal.baseUpdatedAt);
    await finishAgentEditProposal(orgId, proposalId, claimed.applyToken).catch(() => false);
    return confirmed({ ok: true, status: "applied", automationId: proposal.automationId,
      message: `Done. Saved change: ${proposal.summary}` });
  } catch (cause) {
    if (cause instanceof AutomationDefinitionStaleError) {
      await releaseAgentEditProposal(orgId, proposalId, "stale", claimed.applyToken);
      return result({ ok: false, error: "stale", detail: cause.message }, 409);
    }
    let changedMeanwhile = false;
    try {
      const current = await getDirectAutomationDefinition(orgId, proposal.automationId);
      changedMeanwhile = current === null || current.updatedAt.getTime() !== proposal.baseUpdatedAt.getTime();
    } catch { /* The locked version check still fences a retry after an uncertain save. */ }
    await releaseAgentEditProposal(orgId, proposalId, changedMeanwhile ? "stale" : "reopen", claimed.applyToken);
    if (changedMeanwhile) return result({ ok: false, error: "agent_edit_partial", detail: "The agent was changed but the save did not finish. Open the agent to review it." }, 409);
    if (cause instanceof AutomationAdmissionFrozenError) return result({ ok: false, error: "agent_temporarily_unavailable" }, 503);
    if (cause instanceof AutomationDefinitionOwnershipError) return result({ ok: false, error: "agent_edit_not_allowed", detail: "Only this agent's owner or a member it is shared with can change it." }, 403);
    return result({ ok: false, error: "agent_edit_failed", detail: cause instanceof Error ? cause.message : "The change could not be saved." }, 400);
  }
}
