import { createHash } from "node:crypto";
import { query, transaction } from "@puffle/memory";

export type AgentEditConfirmationResult = { handled: false } | {
  handled: true;
  message: string;
  status?: string;
  agentAvatarPath?: string;
};

type Receipt = { kind: "done"; result: AgentEditConfirmationResult } | { kind: "unresolved" | "conflict" };

/** The existing tenant control ledger fences uncertain confirmations independently of chat history. */
export async function recordAgentEditConfirmation(input: {
  orgId: string; memberId: string; sessionId: string; environment: string; clientMessageId: string; message: string;
}, work: () => Promise<AgentEditConfirmationResult>): Promise<Receipt> {
  const { orgId, memberId, sessionId } = input;
  const operationId = `agent-edit-confirmation:${createHash("sha256").update(JSON.stringify([
    input.environment, memberId, sessionId, input.clientMessageId.toLowerCase()
  ])).digest("hex")}`;
  const fingerprint = createHash("sha256").update(JSON.stringify(["agent-edit-confirmation", input.message])).digest("hex");
  const claim = await transaction(async (): Promise<"claimed" | Receipt> => {
    const inserted = await query(`INSERT INTO workspace_control_requests
      (org_id, operation_id, member_id, session_id, turn_id, fingerprint, status)
      VALUES ($1,$2,$3,$4,$5,$6,'sending') ON CONFLICT DO NOTHING RETURNING operation_id`,
    [orgId, operationId, memberId, sessionId, input.clientMessageId.toLowerCase(), fingerprint]);
    if (inserted.length > 0) return "claimed";
    const [prior] = await query<{ member_id: string; session_id: string; fingerprint: string; status: string; result: AgentEditConfirmationResult | null }>(
      `SELECT member_id, session_id, fingerprint, status, result FROM workspace_control_requests WHERE org_id=$1 AND operation_id=$2`,
      [orgId, operationId]);
    if (!prior || prior.member_id !== memberId || prior.session_id !== sessionId || prior.fingerprint !== fingerprint) return { kind: "conflict" };
    return prior.status === "done" && prior.result !== null ? { kind: "done", result: prior.result } : { kind: "unresolved" };
  });
  if (claim !== "claimed") return claim;
  try {
    const result = await work();
    await query(`UPDATE workspace_control_requests SET status='done', result=$3::jsonb, updated_at=now()
      WHERE org_id=$1 AND operation_id=$2`, [orgId, operationId, JSON.stringify(result)]);
    return { kind: "done", result };
  } catch {
    await query(`UPDATE workspace_control_requests SET status='unknown', updated_at=now()
      WHERE org_id=$1 AND operation_id=$2 AND status='sending'`, [orgId, operationId]).catch(() => {});
    return { kind: "unresolved" };
  }
}
