import type { AgentEditProposal } from "@puffle/memory";

/** What the chat card needs to show a proposal as a diff. */
export interface AgentEditProposalView {
  proposalId: string;
  automationId: string;
  agentName: string | null;
  summary: string;
  changes: Record<string, unknown>;
  before: Record<string, unknown>;
  createdAt: string;
}

export function agentEditView(proposal: AgentEditProposal, agentName: string | null): AgentEditProposalView {
  return {
    proposalId: proposal.proposalId,
    automationId: proposal.automationId,
    agentName,
    summary: proposal.summary,
    changes: proposal.changes,
    before: proposal.before,
    createdAt: proposal.createdAt.toISOString()
  };
}
