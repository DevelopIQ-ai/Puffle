import type { AgentEditProposal, VersionedAutomationAdapterConfig } from "@puffle/memory";
import type { SlackInteractionAction, SlackInteractionContext } from "eve/channels/slack";
import { agentEditConversationId } from "./agent-edit-conversation.ts";
import { decideAgentEdit, type AgentEditDecision } from "./agent-edit-decisions.ts";
import { resolveCurrentChannelMember } from "./channel-member.ts";
import { deliverSlackMessage } from "./slack-delivery.ts";

const ACTION_PREFIX = "puffle_agent_edit:";
const PROPOSAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function slackAgentEditBlocks(proposal: Pick<AgentEditProposal, "proposalId" | "summary" | "changes" | "before">): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [
    { type: "section", text: { type: "plain_text", text: `Proposed change: ${proposal.summary}` } },
    { type: "context", elements: [{ type: "plain_text", text: "Apply change below, or reply in this thread to confirm. Nothing is saved until you confirm." }] }
  ];
  blocks.push({ type: "actions", elements: [
    ["apply", "Apply change"], ["request_approval", "Request owner approval"], ["dismiss", "Dismiss"]
  ].map(([decision, label]) => ({
    type: "button", action_id: `${ACTION_PREFIX}${decision}`, value: proposal.proposalId,
    text: { type: "plain_text", text: label }, ...(decision === "apply" ? { style: "primary" } : {})
  })) });
  return blocks;
}

export async function presentSlackAgentEdit(orgId: string, conversation: VersionedAutomationAdapterConfig, proposal: AgentEditProposal) {
  if (agentEditConversationId(conversation) === null || conversation.type !== "slack") throw new Error("Invalid approval conversation");
  const config = conversation.config as { workspace: string; target: string; threadTs: string };
  try {
    return await deliverSlackMessage(orgId, {
      deliveryKey: `agent-edit:${proposal.proposalId}`, workspace: config.workspace, target: config.target, threadTs: config.threadTs,
      body: `Proposed change: ${proposal.summary}\nApply change below, or reply in this thread to confirm. If you cannot edit this agent, request the owner's approval.`, blocks: slackAgentEditBlocks(proposal)
    });
  } catch {
    return { ok: false as const, failed: true as const, status: "retryable" as const,
      code: "approval_delivery_unconfirmed", message: "Approval card delivery could not be confirmed." };
  }
}

/** Called only inside the signed workspace route's tenant scope. */
export async function handleSlackAgentEdit(orgId: string, action: SlackInteractionAction, ctx: SlackInteractionContext) {
  if (!action.actionId.startsWith(ACTION_PREFIX)) return;
  const decision = action.actionId.slice(ACTION_PREFIX.length);
  if (!["apply", "dismiss", "request_approval"].includes(decision) || !action.value || !PROPOSAL_ID.test(action.value)) return;
  const workspace = ctx.slack.teamId;
  const speakerId = `slack:${workspace}:${action.user.id}`;
  const conversationId = agentEditConversationId({ type: "slack", version: 1, config: {
    workspace, target: ctx.slack.channelId, threadTs: ctx.slack.threadTs
  } });
  if (conversationId === null || !action.user.id) return;
  const member = await resolveCurrentChannelMember(orgId, {
    authenticator: "slack-webhook", principalType: "user", principalId: speakerId
  });
  if (member === null) {
    await ctx.thread.postEphemeral(action.user.id, "Your Slack account is not linked to a workspace member. The agent's owner can approve the change using Apply change here.");
    return;
  }
  const outcome = await decideAgentEdit({
    caller: { orgId, principalId: speakerId, clerkUserId: member.clerkUserId, clerkOrganizationId: member.clerkOrganizationId },
    conversationId, speakerId, proposalId: action.value, decision: decision as AgentEditDecision
  });
  const { body } = outcome;
  if (body.ok !== true) {
    await ctx.thread.postEphemeral(action.user.id, typeof body.detail === "string" ? body.detail : "This proposal is no longer available. Ask the agent for a fresh change.");
    return;
  }
  const message = typeof body.message === "string" ? body.message : body.status === "applied" ? "Done. The agent is updated."
    : body.status === "dismissed" ? "Change dismissed. Nothing was changed." : "Owner approval requested. Nothing has changed yet.";
  if (body.status === "approval_requested") {
    await ctx.thread.postEphemeral(action.user.id, message);
  } else if (action.messageTs) {
    const updated = await ctx.slack.request("chat.update", { channel: ctx.slack.channelId, ts: action.messageTs, text: message, blocks: [] });
    if (!updated.ok) await ctx.thread.postEphemeral(action.user.id, message);
  } else {
    await ctx.thread.postEphemeral(action.user.id, message);
  }
}
