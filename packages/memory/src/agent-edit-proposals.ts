import { randomUUID } from "node:crypto";
import { query, transaction } from "./db";

/**
 * A change to a saved agent that the agent proposed from an `@` mention. A
 * mention run reads untrusted tool output, so it never writes its own
 * definition: the change waits here, complete, until a member who can edit the
 * agent applies it from the chat that asked. Only the fields in
 * AGENT_EDIT_FIELDS can be proposed, so enabling, ownership and sharing stay
 * out of reach of a mention.
 */
export const AGENT_EDIT_FIELDS = [
  "name",
  "description",
  "standingInstructions",
  "trigger",
  "destinations",
  "model",
  "titleGuidance",
  "memory"
] as const;

export type AgentEditField = (typeof AGENT_EDIT_FIELDS)[number];
export type AgentEditChanges = Partial<Record<AgentEditField, unknown>>;
export type AgentEditProposalStatus = "pending" | "applying" | "applied" | "dismissed" | "stale";

/** A pending proposal stops being offered once the conversation has moved on. */
export const AGENT_EDIT_PROPOSAL_TTL_HOURS = 24;

/**
 * An apply holds its proposal as `applying` while it saves. If the process
 * dies or times out before it finishes, the proposal is open again once this
 * many seconds have passed, so a lost save never strands it.
 */
export const AGENT_EDIT_APPLY_LEASE_SECONDS = 120;

/** Rows a person may still decide: pending, or applying with an expired lease. */
const OPEN = `(status = 'pending' OR (status = 'applying' AND decided_at < now() - make_interval(secs => ${AGENT_EDIT_APPLY_LEASE_SECONDS})))`;

export interface AgentEditProposal {
  proposalId: string;
  orgId: string;
  automationId: string;
  runId: string;
  chatSessionId: string;
  speakerId: string;
  approvalSessionId?: string | null;
  summary: string;
  changes: AgentEditChanges;
  before: AgentEditChanges;
  baseUpdatedAt: Date;
  status: AgentEditProposalStatus;
  createdAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
}

interface ProposalRow {
  proposal_id: string;
  org_id: string;
  automation_id: string;
  run_id: string;
  chat_session_id: string;
  speaker_id: string;
  approval_session_id: string | null;
  summary: string;
  changes: AgentEditChanges;
  before: AgentEditChanges;
  base_updated_at: Date;
  status: AgentEditProposalStatus;
  created_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  apply_token: string | null;
}

function fromRow(row: ProposalRow): AgentEditProposal {
  const leaseExpired = row.status === "applying" && row.decided_at !== null
    && Date.now() - row.decided_at.getTime() > AGENT_EDIT_APPLY_LEASE_SECONDS * 1000;
  return {
    proposalId: row.proposal_id,
    orgId: row.org_id,
    automationId: row.automation_id,
    runId: row.run_id,
    chatSessionId: row.chat_session_id,
    speakerId: row.speaker_id,
    approvalSessionId: row.approval_session_id ?? null,
    summary: row.summary,
    changes: row.changes,
    before: row.before,
    baseUpdatedAt: row.base_updated_at,
    status: leaseExpired ? "pending" : row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by
  };
}

function requiredId(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) throw new Error(`${label} is required`);
  return trimmed;
}

/** The changed fields only, in a fixed order, so a stored proposal is stable. */
function onlyEditableFields(values: AgentEditChanges, label: string): AgentEditChanges {
  const unknown = Object.keys(values).filter(key => !(AGENT_EDIT_FIELDS as readonly string[]).includes(key));
  if (unknown.length > 0) throw new Error(`${label} names fields an agent edit cannot change: ${unknown.join(", ")}`);
  const picked: AgentEditChanges = {};
  for (const field of AGENT_EDIT_FIELDS) if (values[field] !== undefined) picked[field] = values[field];
  return picked;
}

/**
 * Records one proposed edit. A newer proposal for the same agent in the same
 * chat supersedes the one still waiting, so the member is only ever asked to
 * decide the latest version of the change they discussed.
 */
export async function createAgentEditProposal(input: {
  proposalId?: string;
  orgId: string;
  automationId: string;
  runId: string;
  chatSessionId: string;
  speakerId: string;
  summary: string;
  changes: AgentEditChanges;
  before: AgentEditChanges;
  baseUpdatedAt: Date;
}): Promise<AgentEditProposal> {
  const orgId = requiredId(input.orgId, "org id");
  const automationId = requiredId(input.automationId, "agent id");
  const chatSessionId = requiredId(input.chatSessionId, "chat session id");
  const changes = onlyEditableFields(input.changes, "changes");
  if (Object.keys(changes).length === 0) throw new Error("an agent edit proposal needs at least one change");
  const before = onlyEditableFields(input.before, "before");
  const proposalId = input.proposalId === undefined ? randomUUID() : requiredId(input.proposalId, "proposal id");
  const runId = requiredId(input.runId, "run id");
  const speakerId = requiredId(input.speakerId, "speaker id");
  return transaction(async () => {
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`agent-edit:${orgId}:${automationId}:${chatSessionId}`]);
    const recorded = await getAgentEditProposal(orgId, proposalId);
    if (recorded !== null) {
      if (recorded.automationId !== automationId || recorded.runId !== runId
        || recorded.chatSessionId !== chatSessionId || recorded.speakerId !== speakerId) {
        throw new Error("agent edit proposal identity belongs to another invocation");
      }
      return recorded;
    }
    await query(
      `UPDATE agent_edit_proposals SET status = 'stale', decided_at = now()
        WHERE org_id = $1 AND automation_id = $2 AND chat_session_id = $3 AND ${OPEN}`,
      [orgId, automationId, chatSessionId]
    );
    const rows = await query<ProposalRow>(
      `INSERT INTO agent_edit_proposals
         (org_id, proposal_id, automation_id, run_id, chat_session_id, speaker_id, summary,
          changes, before, base_updated_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, 'pending')
       RETURNING *`,
      [
        orgId,
        proposalId,
        automationId,
        runId,
        chatSessionId,
        speakerId,
        input.summary.trim().slice(0, 500),
        JSON.stringify(changes),
        JSON.stringify(before),
        input.baseUpdatedAt
      ]
    );
    return fromRow(rows[0]!);
  });
}

export async function listPendingAgentEditProposals(orgId: string, chatSessionId: string): Promise<AgentEditProposal[]> {
  const rows = await query<ProposalRow>(
    `SELECT * FROM agent_edit_proposals
      WHERE org_id = $1 AND (chat_session_id = $2 OR approval_session_id = $2) AND ${OPEN}
        AND created_at > now() - ($3::text || ' hours')::interval
      ORDER BY created_at ASC`,
    [requiredId(orgId, "org id"), requiredId(chatSessionId, "chat session id"), String(AGENT_EDIT_PROPOSAL_TTL_HOURS)]
  );
  return rows.map(fromRow);
}

export async function getAgentEditProposal(orgId: string, proposalId: string): Promise<AgentEditProposal | null> {
  const rows = await query<ProposalRow>(
    "SELECT * FROM agent_edit_proposals WHERE org_id = $1 AND proposal_id = $2",
    [requiredId(orgId, "org id"), requiredId(proposalId, "proposal id")]
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

export async function requestAgentEditApproval(orgId: string, proposalId: string, sessionId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE agent_edit_proposals SET approval_session_id = $3
      WHERE org_id = $1 AND proposal_id = $2 AND ${OPEN}
        AND created_at > now() - ($4::text || ' hours')::interval
      RETURNING proposal_id`,
    [requiredId(orgId, "org id"), requiredId(proposalId, "proposal id"), requiredId(sessionId, "approval chat"), String(AGENT_EDIT_PROPOSAL_TTL_HOURS)]
  );
  return rows.length > 0;
}

/**
 * Takes a dismiss or stale decision on an open proposal. The row moves out of
 * `pending` atomically, so concurrent decisions cannot both win: the loser
 * gets null.
 */
export async function claimAgentEditProposal(input: {
  orgId: string;
  proposalId: string;
  status: "dismissed" | "stale";
  decidedBy: string;
}): Promise<AgentEditProposal | null> {
  const rows = await query<ProposalRow>(
    `UPDATE agent_edit_proposals
        SET status = $3, decided_at = now(), decided_by = $4
      WHERE org_id = $1 AND proposal_id = $2 AND ${OPEN}
        AND created_at > now() - ($5::text || ' hours')::interval
      RETURNING *`,
    [
      requiredId(input.orgId, "org id"),
      requiredId(input.proposalId, "proposal id"),
      input.status,
      requiredId(input.decidedBy, "decided by"),
      String(AGENT_EDIT_PROPOSAL_TTL_HOURS)
    ]
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

/**
 * Takes the one apply a proposal can have. The row moves to `applying`
 * atomically, so two concurrent applies cannot both write the agent: the loser
 * gets null. It is only `applied` once `finishAgentEditProposal` runs after the
 * save succeeded. If this process dies first, the lease expires and the
 * proposal is open again.
 */
export async function beginApplyAgentEditProposal(input: {
  orgId: string;
  proposalId: string;
  decidedBy: string;
}): Promise<(AgentEditProposal & { applyToken: string }) | null> {
  const rows = await query<ProposalRow>(
    `UPDATE agent_edit_proposals
        SET status = 'applying', decided_at = now(), decided_by = $3, apply_token = $5
      WHERE org_id = $1 AND proposal_id = $2 AND ${OPEN}
        AND created_at > now() - ($4::text || ' hours')::interval
      RETURNING *`,
    [
      requiredId(input.orgId, "org id"),
      requiredId(input.proposalId, "proposal id"),
      requiredId(input.decidedBy, "decided by"),
      String(AGENT_EDIT_PROPOSAL_TTL_HOURS),
      randomUUID()
    ]
  );
  return rows[0] ? { ...fromRow(rows[0]), applyToken: rows[0].apply_token! } : null;
}

/** Marks an applying proposal applied, after the agent was saved. */
export async function finishAgentEditProposal(orgId: string, proposalId: string, applyToken?: string): Promise<boolean> {
  const rows = await query<{ proposal_id: string }>(
    "UPDATE agent_edit_proposals SET status = 'applied', decided_at = now() WHERE org_id = $1 AND proposal_id = $2 AND status = 'applying' AND apply_token IS NOT DISTINCT FROM $3 RETURNING proposal_id",
    [requiredId(orgId, "org id"), requiredId(proposalId, "proposal id"), applyToken ?? null]
  );
  return rows.length > 0;
}

/**
 * Settles an applying proposal whose write did not finish. `reopen` puts it back
 * to pending so the person can retry, but only while nothing newer is waiting
 * for the same agent and chat: a proposal that was superseded while its apply
 * ran must not come back beside its replacement. `stale` is for a write that
 * may have changed the agent, so a retry against the old version is wrong.
 * Takes the same lock as creation so the two cannot interleave.
 */
export async function releaseAgentEditProposal(
  orgId: string,
  proposalId: string,
  outcome: "reopen" | "stale",
  applyToken?: string
): Promise<"pending" | "stale" | null> {
  const org = requiredId(orgId, "org id");
  const id = requiredId(proposalId, "proposal id");
  return transaction(async () => {
    const claimed = await query<Pick<ProposalRow, "automation_id" | "chat_session_id">>(
      "SELECT automation_id, chat_session_id FROM agent_edit_proposals WHERE org_id = $1 AND proposal_id = $2 AND status = 'applying' AND apply_token IS NOT DISTINCT FROM $3",
      [org, id, applyToken ?? null]
    );
    const row = claimed[0];
    if (!row) return null;
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`agent-edit:${org}:${row.automation_id}:${row.chat_session_id}`]);
    // Take the conversation lock before the row lock, matching proposal creation.
    const owned = await query<{ proposal_id: string }>(
      "SELECT proposal_id FROM agent_edit_proposals WHERE org_id=$1 AND proposal_id=$2 AND status='applying' AND apply_token IS NOT DISTINCT FROM $3 FOR UPDATE",
      [org, id, applyToken ?? null]
    );
    if (owned.length === 0) return null;
    const newer = outcome === "reopen" ? await query<{ proposal_id: string }>(
      `SELECT proposal_id FROM agent_edit_proposals
        WHERE org_id = $1 AND automation_id = $2 AND chat_session_id = $3 AND ${OPEN}
          AND proposal_id <> $5
          AND created_at > now() - ($4::text || ' hours')::interval
        LIMIT 1`,
      [org, row.automation_id, row.chat_session_id, String(AGENT_EDIT_PROPOSAL_TTL_HOURS), id]
    ) : [];
    if (outcome === "reopen" && newer.length === 0) {
      await query(
        `UPDATE agent_edit_proposals SET status = 'pending', decided_at = NULL, decided_by = NULL, apply_token = NULL
          WHERE org_id = $1 AND proposal_id = $2 AND status = 'applying'`,
        [org, id]
      );
      return "pending";
    }
    await query(
      "UPDATE agent_edit_proposals SET status = 'stale' WHERE org_id = $1 AND proposal_id = $2 AND status = 'applying'",
      [org, id]
    );
    return "stale";
  });
}
