import { createHash } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import { memberId, type OrgCaller, type OrgScopedContext } from "./org.ts";
import { canonicalJson } from "./automation-run-guard.ts";

function fingerprint(action: string, input: unknown): string {
  return createHash("sha256").update(canonicalJson([action, input])).digest("hex");
}

export async function workspaceControlDeclined(
  ctx: OrgScopedContext, caller: OrgCaller, action: string, input: unknown
): Promise<boolean> {
  if (!ctx.session.id || !ctx.session.turn?.id) throw new Error("Operation identity required");
  const rows = await query(`SELECT operation_id FROM workspace_control_requests
    WHERE org_id=$1 AND member_id=$2 AND session_id=$3 AND turn_id=$4
      AND fingerprint=$5 AND status='done' AND result->>'status'='declined' LIMIT 1`,
    [caller.orgId, memberId(caller), ctx.session.id, ctx.session.turn.id, fingerprint(action, input)]);
  return rows.length > 0;
}

export async function recordWorkspaceControlDecline(
  ctx: OrgScopedContext & { callId?: string }, caller: OrgCaller, action: string, input: unknown
): Promise<boolean> {
  const turnId = ctx.session.turn?.id;
  if (!ctx.session.id || !turnId || !ctx.callId) return false;
  const member = memberId(caller);
  const id = createHash("sha256").update(JSON.stringify([caller.orgId, member, ctx.session.id, turnId, ctx.callId])).digest("hex");
  const result = { ok: false, status: "declined",
    instruction: "The person declined this change. Do not request approval again in this turn. A new explicit human request needs a fresh approval." };
  const saved = await query(`INSERT INTO workspace_control_requests
    (org_id, operation_id, member_id, session_id, fingerprint, status, turn_id, result)
    VALUES ($1,$2,$3,$4,$5,'done',$6,$7::jsonb)
    ON CONFLICT (org_id, operation_id) DO UPDATE SET updated_at=workspace_control_requests.updated_at
      WHERE workspace_control_requests.fingerprint=EXCLUDED.fingerprint
        AND workspace_control_requests.status='done' AND workspace_control_requests.result->>'status'='declined'
    RETURNING operation_id`, [caller.orgId, id, member, ctx.session.id, fingerprint(action, input), turnId, JSON.stringify(result)]);
  return saved.length > 0;
}

export async function runWorkspaceControl(
  ctx: OrgScopedContext & { callId?: string }, caller: OrgCaller, action: string, input: unknown,
  work: () => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const turnId = ctx.session.turn?.id;
  if (!ctx.session.id || !turnId || !ctx.callId) return { ok: false, error: "operation_identity_required" };
  const member = memberId(caller);
  const id = createHash("sha256").update(JSON.stringify([caller.orgId, member, ctx.session.id, turnId, ctx.callId])).digest("hex");
  const changeFingerprint = fingerprint(action, input);
  const uncertain = { ok: false, operationId: id, status: "uncertain", instruction: "Do not retry this change. Inspect the current setting and report what is verified." };
  const claim = await transaction(async () => {
    await query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [JSON.stringify([caller.orgId, member, ctx.session.id, changeFingerprint])]);
    const [previous] = await query<{ operation_id: string; fingerprint: string; status: string; result: Record<string, unknown> | null }>(
      `SELECT operation_id, fingerprint, status, result FROM workspace_control_requests
       WHERE org_id=$1 AND member_id=$3 AND session_id=$4
         AND (operation_id=$2 OR (fingerprint=$5 AND (status IN ('sending','unknown')
           OR (turn_id=$6 AND status='done' AND result->>'status'='declined'))))
       ORDER BY (operation_id=$2) DESC, created_at ASC, operation_id ASC LIMIT 1`,
      [caller.orgId, id, member, ctx.session.id, changeFingerprint, turnId]);
    if (previous) return { run: false, receipt: previous.fingerprint !== changeFingerprint
      ? { ok: false, error: "operation_conflict" }
      : previous.status === "done" && previous.result
        ? { ...previous.result, operationId: previous.operation_id, replayed: true, instruction: "This is the prior operation's receipt, not a fresh read. Inspect current settings if needed; do not repeat the change." }
        : { ...uncertain, operationId: previous.operation_id } };
    const inserted = await query(`INSERT INTO workspace_control_requests (org_id, operation_id, member_id, session_id, fingerprint, status, turn_id)
      VALUES ($1,$2,$3,$4,$5,'sending',$6) ON CONFLICT DO NOTHING RETURNING operation_id`,
      [caller.orgId, id, member, ctx.session.id, changeFingerprint, turnId]);
    return inserted.length ? { run: true } : { run: false, receipt: { ok: false, error: "operation_conflict" } };
  });
  if (!claim.run) return claim.receipt!;
  try {
    const result = await work();
    await query(`UPDATE workspace_control_requests SET status=$3, result=$4::jsonb, updated_at=now() WHERE org_id=$1 AND operation_id=$2`,
      [caller.orgId, id, result.status === "uncertain" ? "unknown" : "done", JSON.stringify(result)]);
    return { ...result, operationId: id };
  } catch {
    await query(`UPDATE workspace_control_requests SET status='unknown', updated_at=now() WHERE org_id=$1 AND operation_id=$2 AND status='sending'`,
      [caller.orgId, id]).catch(() => {});
    return uncertain;
  }
}
