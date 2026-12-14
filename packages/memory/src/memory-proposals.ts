import { randomUUID } from "node:crypto";
import { query, transaction } from "./db";
import { MemoryStore } from "./tools";
import { indexLinkTargets } from "./packages";
import type { WriteResult } from "./packages";

/**
 * A change to shared memory (`org/`, `connections/`) that the background
 * extractor wants to make. Shared notes are read by everyone in the workspace,
 * so nothing writes them unattended: the change waits here, complete, until a
 * signed-in member of the same org approves it, and the approval is the write.
 * Proposals are append-only: a group decides every member it proposed. A
 * repeated edit in another group keeps its own row so dependent notes never
 * leave the index proposal they were extracted with.
 */
export type MemoryProposalStatus = "pending" | "approved" | "rejected" | "stale";

export interface MemoryProposal {
  proposalId: string;
  orgId: string;
  sessionId: string;
  proposalGroupId: string | null;
  path: string;
  content: string;
  reason: string;
  expectedRevision: number | null;
  status: MemoryProposalStatus;
  proposedAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
}

interface ProposalRow {
  proposal_id: string;
  org_id: string;
  session_id: string;
  proposal_group_id: string | null;
  path: string;
  content: string;
  reason: string;
  expected_revision: number | null;
  status: MemoryProposalStatus;
  proposed_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
}

function fromRow(row: ProposalRow): MemoryProposal {
  return {
    proposalId: row.proposal_id,
    orgId: row.org_id,
    sessionId: row.session_id,
    proposalGroupId: row.proposal_group_id,
    path: row.path,
    content: row.content,
    reason: row.reason,
    expectedRevision: row.expected_revision,
    status: row.status,
    proposedAt: row.proposed_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by
  };
}

function requiredId(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) throw new Error(`${label} is required`);
  return trimmed;
}

/** How long an approval may hold a pending row while its write runs. */
const CLAIM_SECONDS = 120;
const UNCLAIMED = `(memory_proposals.decided_by IS NULL OR memory_proposals.decided_at < now() - interval '${CLAIM_SECONDS} seconds')`;

/**
 * Records one shared edit for approval. Append-only: every proposal is its own
 * row, so two sessions proposing the same path each keep their own card and no
 * group or session is ever rewritten under a member reading it. Approval is
 * the only operation that writes memory; overlapping proposals resolve on
 * decision through `expected_revision`. An identical edit in the same group
 * returns its existing row. An identical edit in a different group needs a
 * separate row: the other group may include dependent notes that this one
 * does not, and moving or staling its index would break that approval.
 */
export async function proposeMemoryWrite(input: {
  orgId: string;
  sessionId: string;
  path: string;
  content: string;
  reason: string;
  expectedRevision?: number;
  proposalGroupId?: string;
}): Promise<MemoryProposal> {
  const orgId = requiredId(input.orgId, "org id");
  const sessionId = requiredId(input.sessionId, "session id");
  const proposalGroupId = input.proposalGroupId?.slice(0, 300) ?? null;
  const expectedRevision = input.expectedRevision ?? null;
  return transaction(async () => {
    // The dedupe read and the insert below are check-then-act, and with the
    // pending-path constraint gone nothing else stops two extractions from
    // both missing the other's row. One proposer per path at a time keeps an
    // identical pair from ever stacking duplicate cards.
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${orgId}:${input.path}`]);
    const duplicates = await query<ProposalRow>(
      `SELECT * FROM memory_proposals
       WHERE org_id = $1 AND path = $2 AND status = 'pending' AND content = $3
         AND expected_revision IS NOT DISTINCT FROM $4
       ORDER BY proposed_at ASC`,
      [orgId, input.path, input.content, expectedRevision]
    );
    const own = duplicates.find(row => row.proposal_group_id === proposalGroupId);
    if (own) return fromRow(own);
    const rows = await query<ProposalRow>(
      `INSERT INTO memory_proposals
         (org_id, proposal_id, session_id, proposal_group_id, path, content, reason, expected_revision, status, proposed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', now())
       RETURNING *`,
      [
        orgId,
        randomUUID(),
        sessionId,
        proposalGroupId,
        input.path,
        input.content,
        input.reason.slice(0, 500),
        expectedRevision
      ]
    );
    return fromRow(rows[0]!);
  });
}

export async function listPendingMemoryProposals(orgId: string, sessionId?: string | readonly string[]): Promise<MemoryProposal[]> {
  const scopedSession = sessionId === undefined ? null
    : (typeof sessionId === "string" ? [sessionId] : [...sessionId]).map(id => requiredId(id, "session id"));
  const rows = await query<ProposalRow>(
    `SELECT * FROM memory_proposals WHERE org_id = $1 AND status = 'pending'
       AND ($2::text[] IS NULL OR session_id = ANY($2))
     ORDER BY (path LIKE '%/index.md') DESC, proposed_at ASC, path ASC`,
    [requiredId(orgId, "org id"), scopedSession]
  );
  return rows.map(fromRow);
}

/**
 * A declined proposal should not come back after every similar connector turn.
 * The fingerprint is the normalized content itself: only the exact note a
 * member rejected at this path is suppressed, so a correction or different
 * learning for the same connector still gets proposed.
 */
export async function recentlyRejectedMemoryProposal(
  orgId: string,
  path: string,
  content: string,
  cooldownDays = 7
): Promise<boolean> {
  const days = Math.max(1, Math.min(90, Math.floor(cooldownDays)));
  const rows = await query<{ proposal_id: string }>(
    `SELECT proposal_id FROM memory_proposals
     WHERE org_id = $1 AND status = 'rejected'
       AND path = $2 AND content = $3
       AND decided_at > now() - ($4::text || ' days')::interval
     LIMIT 1`,
    [requiredId(orgId, "org id"), path, content, String(days)]
  );
  return rows.length > 0;
}

export async function getMemoryProposal(orgId: string, proposalId: string): Promise<MemoryProposal | null> {
  const rows = await query<ProposalRow>(
    "SELECT * FROM memory_proposals WHERE org_id = $1 AND proposal_id = $2",
    [requiredId(orgId, "org id"), requiredId(proposalId, "proposal id")]
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

export type MemoryProposalDecision =
  | { status: "approved"; proposal: MemoryProposal; revision: number }
  | { status: "rejected"; proposal: MemoryProposal }
  | { status: "stale"; proposal: MemoryProposal; detail: string }
  | { status: "refused"; proposal: MemoryProposal; detail: string }
  | { status: "not_pending"; proposal: MemoryProposal }
  | { status: "not_found" };

export type MemoryProposalGroupDecision =
  | { status: "approved"; proposals: MemoryProposal[]; revisions: number[] }
  | { status: "rejected"; proposals: MemoryProposal[] }
  | { status: "refused"; detail: string }
  | { status: "stale"; detail: string }
  | { status: "not_pending"; finalStatus: "approved" | "rejected" | "stale" | "mixed" }
  | { status: "not_found" };

function refusalDetail(result: WriteResult): string {
  switch (result.outcome) {
    case "validation_failed":
      return result.errors.join("; ");
    case "blocked":
      return `${result.reason}: quarantined at ${result.quarantinePath}`;
    case "not_mounted":
    case "conflict":
      return result.detail;
    default:
      return result.outcome;
  }
}

/**
 * Applies or discards one proposal. `decidedBy` is the verified identity of
 * the member deciding, recorded on the row and as the revision's actor. The
 * decision claims the pending row first, so two members deciding the same
 * proposal cannot both act on it and a rejected proposal can never be written.
 * An approval whose note moved on since the proposal was made is marked stale
 * rather than overwriting what someone else wrote; a proposal the package
 * rules refuse (a note whose index link has not been approved yet) goes back
 * to pending with the reason returned, so it can be approved once the index is.
 */
export async function decideMemoryProposal(input: {
  orgId: string;
  proposalId: string;
  decision: "approve" | "reject";
  decidedBy: string;
}): Promise<MemoryProposalDecision> {
  const orgId = requiredId(input.orgId, "org id");
  const decidedBy = requiredId(input.decidedBy, "decider").slice(0, 64);
  const proposal = await getMemoryProposal(orgId, input.proposalId);
  if (proposal === null) return { status: "not_found" };
  if (proposal.status !== "pending") return { status: "not_pending", proposal };

  const notPending = async (): Promise<MemoryProposalDecision> => ({
    status: "not_pending",
    proposal: (await getMemoryProposal(orgId, proposal.proposalId)) ?? proposal
  });

  if (input.decision === "reject") {
    const rows = await query<ProposalRow>(
      `UPDATE memory_proposals SET status = 'rejected', decided_at = now(), decided_by = $3
       WHERE org_id = $1 AND proposal_id = $2 AND status = 'pending' AND ${UNCLAIMED} RETURNING *`,
      [orgId, proposal.proposalId, decidedBy]
    );
    return rows[0] ? { status: "rejected", proposal: fromRow(rows[0]) } : notPending();
  }

  // Claim the row before writing. The claim is `decided_by` set on a pending
  // row, and it lapses after CLAIM_SECONDS so a process that died mid-write
  // leaves nothing stuck. A re-proposal can still slip in under the write as
  // its own row; its stale revision resolves on decision. The
  // write runs in its own revision-checked transaction; a rival decision that
  // claimed first wins, and a rejection can never be followed by a write.
  const claimedRows = await query<ProposalRow>(
    `UPDATE memory_proposals SET decided_at = now(), decided_by = $3
     WHERE org_id = $1 AND proposal_id = $2 AND status = 'pending' AND ${UNCLAIMED} RETURNING *`,
    [orgId, proposal.proposalId, decidedBy]
  );
  const claimed = claimedRows[0] ? fromRow(claimedRows[0]) : null;
  if (claimed === null) return notPending();
  const settle = async (status: MemoryProposalStatus): Promise<MemoryProposal | null> => {
    const rows = await query<ProposalRow>(
      `UPDATE memory_proposals
       SET status = $4::text, decided_at = CASE WHEN $4::text = 'pending' THEN NULL ELSE now() END,
           decided_by = CASE WHEN $4::text = 'pending' THEN NULL ELSE $3::text END
       WHERE org_id = $1 AND proposal_id = $2 AND status = 'pending' AND decided_by = $3 RETURNING *`,
      [orgId, claimed.proposalId, decidedBy, status]
    );
    return rows[0] ? fromRow(rows[0]) : null;
  };

  const view = new MemoryStore(orgId).packages([
    { package: { kind: "org" }, writable: true },
    { package: { kind: "connections" }, writable: true }
  ]);
  // The write and the row's move to `approved` commit together. If the claim
  // lapsed mid-write and someone else decided the proposal, the settle finds
  // no row to move, the transaction rolls the write back, and nothing a member
  // rejected reaches shared memory.
  class ClaimLost extends Error {}
  let outcome: { result: WriteResult; approved: MemoryProposal | null };
  try {
    outcome = await transaction(async () => {
      const result = await view.write(claimed.path, claimed.content, {
        actor: `approved:${decidedBy}`,
        reason: claimed.reason,
        ...(claimed.expectedRevision === null ? {} : { expectedRevision: claimed.expectedRevision })
      });
      if (result.outcome !== "written" && result.outcome !== "unchanged") return { result, approved: null };
      const approved = await settle("approved");
      if (approved === null) throw new ClaimLost();
      return { result, approved };
    });
  } catch (cause) {
    if (cause instanceof ClaimLost) return notPending();
    await settle("pending").catch(() => null);
    throw cause;
  }
  const { result, approved } = outcome;
  if (approved !== null && (result.outcome === "written" || result.outcome === "unchanged")) {
    return { status: "approved", proposal: approved, revision: result.revision };
  }
  if (result.outcome === "conflict") {
    const stale = await settle("stale");
    return { status: "stale", proposal: stale ?? claimed, detail: result.detail };
  }
  const reopened = await settle("pending");
  return { status: "refused", proposal: reopened ?? proposal, detail: refusalDetail(result) };
}

/**
 * Applies every pending edit from one extraction for one package as one
 * transaction. Indexes are written first so linked notes pass package rules;
 * any stale or invalid member rolls the entire package back.
 */
export async function decideMemoryProposalGroup(input: {
  orgId: string;
  proposalGroupId: string;
  decision: "approve" | "reject";
  decidedBy: string;
}): Promise<MemoryProposalGroupDecision> {
  const orgId = requiredId(input.orgId, "org id");
  const groupId = requiredId(input.proposalGroupId, "proposal group id");
  const decidedBy = requiredId(input.decidedBy, "decider").slice(0, 64);
  class GroupRefused extends Error { constructor(readonly detail: string) { super(detail); } }
  class GroupStale extends Error { constructor(readonly detail: string) { super(detail); } }
  // The settle statements decide only the members locked when the decision
  // began: a proposal that lands in the group mid-decision was never shown on
  // this card and stays pending for a decision of its own.
  let memberIds: string[] = [];
  try {
    return await transaction(async () => {
      const rows = await query<ProposalRow>(
        `SELECT * FROM memory_proposals WHERE org_id = $1 AND proposal_group_id = $2 AND status = 'pending'
         ORDER BY (path LIKE '%/index.md') DESC, path FOR UPDATE`, [orgId, groupId]
      );
      if (rows.length === 0) {
        const decided = await query<{ status: MemoryProposalStatus }>(
          "SELECT status FROM memory_proposals WHERE org_id = $1 AND proposal_group_id = $2", [orgId, groupId]
        );
        if (decided.length === 0) return { status: "not_found" };
        const statuses = new Set(decided.map(row => row.status));
        const finalStatus = statuses.size === 1
          ? [...statuses][0]!
          : "mixed";
        return {
          status: "not_pending",
          finalStatus: finalStatus === "pending" ? "mixed" : finalStatus
        };
      }
      const proposals = rows.map(fromRow);
      memberIds = proposals.map(proposal => proposal.proposalId);
      // Serialize approvals per package (`connections/<svc>` or the org path
      // prefix): two cards covering the same connector are decided one after
      // the other instead of racing their writes. The lock is transaction
      // scoped and taken only after this group's own rows are held, so a
      // waiter can never hold a row another decider needs.
      const packageKey = proposals[0]!.path.split("/").slice(0, 2).join("/");
      await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${orgId}:${packageKey}`]);
      if (input.decision === "reject") {
        const settled = await query<ProposalRow>(
          `UPDATE memory_proposals SET status = 'rejected', decided_at = now(), decided_by = $3
           WHERE org_id = $1 AND proposal_id = ANY($2::text[]) AND status = 'pending' RETURNING *`,
          [orgId, memberIds, decidedBy]
        );
        return { status: "rejected", proposals: settled.map(fromRow) };
      }
      const view = new MemoryStore(orgId).packages([
        { package: { kind: "org" }, writable: true },
        { package: { kind: "connections" }, writable: true }
      ]);
      const revisions: number[] = [];
      for (const proposal of proposals) {
        const result = await view.write(proposal.path, proposal.content, {
          actor: `approved:${decidedBy}`,
          reason: proposal.reason,
          ...(proposal.expectedRevision === null ? {} : { expectedRevision: proposal.expectedRevision })
        });
        if (result.outcome === "conflict") throw new GroupStale(result.detail);
        if (result.outcome !== "written" && result.outcome !== "unchanged") throw new GroupRefused(refusalDetail(result));
        revisions.push(result.revision);
      }
      // Package writes allow an index to point at a note that has not been
      // saved yet so the note can be written next. Before committing a whole
      // approval, every link in an edited index must resolve to a saved note.
      for (const proposal of proposals) {
        if (!proposal.path.endsWith("/index.md")) continue;
        const prefix = proposal.path.slice(0, -"index.md".length);
        for (const target of indexLinkTargets(proposal.content)) {
          if (await view.read(`${prefix}${target}`) === null) {
            throw new GroupRefused(`index.md links to missing note ${target}`);
          }
        }
      }
      const settled = await query<ProposalRow>(
        `UPDATE memory_proposals SET status = 'approved', decided_at = now(), decided_by = $3
         WHERE org_id = $1 AND proposal_id = ANY($2::text[]) AND status = 'pending' RETURNING *`,
        [orgId, memberIds, decidedBy]
      );
      if (settled.length !== proposals.length) throw new GroupRefused("proposal group changed while it was being approved");
      return { status: "approved", proposals: settled.map(fromRow), revisions };
    });
  } catch (error) {
    if (error instanceof GroupStale) {
      // The write transaction already rolled the package back; the stale
      // settle commits on its own so the dead card clears instead of coming
      // back as pending and refusing on every future decision.
      const settled = await query<ProposalRow>(
        `UPDATE memory_proposals SET status = 'stale', decided_at = now(), decided_by = $3
         WHERE org_id = $1 AND proposal_id = ANY($2::text[]) AND status = 'pending' RETURNING *`,
        [orgId, memberIds, decidedBy]
      );
      return { status: "stale", detail: `${error.detail}; marked ${settled.length} proposal${settled.length === 1 ? "" : "s"} stale` };
    }
    if (error instanceof GroupRefused) return { status: "refused", detail: error.detail };
    throw error;
  }
}
