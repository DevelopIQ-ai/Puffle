import { NextResponse } from "next/server";
import { decideMemoryProposal, decideMemoryProposalGroup, listPendingMemoryProposals, type MemoryProposal } from "@puffle/memory";

import { withConsoleOrg } from "@/lib/server/console";
import { memoryProposalSessions } from "@/lib/server/memory-proposal-lineage";

/**
 * Shared memory (`org/`, `connections/`) that the background extractor wants
 * to write and is waiting on a member to approve. GET lists what is pending in
 * the caller's org; POST approves or rejects one, and the approval is the write,
 * attributed to the verified caller. The org and the caller come from
 * `withConsoleOrg`, never from the request.
 */
export interface MemoryProposalView {
  proposalId: string;
  proposalGroupId: string | null;
  path: string;
  content: string;
  reason: string;
  expectedRevision: number | null;
  proposedAt: string;
}

function view(proposal: MemoryProposal): MemoryProposalView {
  return {
    proposalId: proposal.proposalId,
    proposalGroupId: proposal.proposalGroupId,
    path: proposal.path,
    content: proposal.content,
    reason: proposal.reason,
    expectedRevision: proposal.expectedRevision,
    proposedAt: proposal.proposedAt.toISOString()
  };
}

export async function GET(request: Request) {
  return withConsoleOrg(async (orgId) => {
    const sessionId = new URL(request.url).searchParams.get("sessionId")?.trim() || undefined;
    if (sessionId !== undefined && sessionId.length > 200) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const sessions = sessionId === undefined ? undefined : await memoryProposalSessions(orgId, sessionId);
    const proposals = (await listPendingMemoryProposals(orgId, sessions)).map(view);
    return NextResponse.json({ ok: true, proposals });
  });
}

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = (await request.json().catch(() => ({}))) as { proposalId?: unknown; proposalGroupId?: unknown; decision?: unknown };
    const proposalId = typeof body.proposalId === "string" ? body.proposalId : "";
    const decision = body.decision === "approve" || body.decision === "reject" ? body.decision : null;
    const proposalGroupId = typeof body.proposalGroupId === "string" ? body.proposalGroupId : "";
    if ((proposalId === "" && proposalGroupId === "") || decision === null) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const result = proposalGroupId !== ""
      ? await decideMemoryProposalGroup({ orgId, proposalGroupId, decision, decidedBy: caller.userId })
      : await decideMemoryProposal({ orgId, proposalId, decision, decidedBy: caller.userId });
    if (result.status === "not_found") return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    if (result.status === "refused") {
      return NextResponse.json({ ok: false, error: "refused", detail: result.detail }, { status: 409 });
    }
    return NextResponse.json({
      ok: true,
      status: result.status,
      ...(result.status === "not_pending"
        ? { finalStatus: "finalStatus" in result ? result.finalStatus : result.proposal.status }
        : {}),
      ...(result.status === "stale" ? { detail: result.detail } : {}),
      ...(result.status === "approved" ? { ...("revision" in result ? { revision: result.revision } : {}), ...( "revisions" in result ? { revisions: result.revisions } : {}) } : {})
    });
  });
}
