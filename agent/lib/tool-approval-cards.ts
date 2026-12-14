import { query } from "@puffle/memory";
import type { ApprovalDetail, ApprovalIntent } from "./approval-intent.ts";

const CARD_TTL = "1 day";

export interface ToolApprovalCard {
  service: string;
  account: string | null;
  action: string;
  details: readonly ApprovalDetail[];
  /** What the approval is bound to, checked when the call runs. Never shown. */
  subject?: string;
}

/**
 * Records what a first-party tool call is asking a person to approve, so the
 * card can show it. Called from the tool's approval policy, inside the
 * verified org scope, before the card is rendered.
 */
export async function recordToolApprovalCard(
  orgId: string,
  memberId: string,
  sessionId: string,
  callId: string,
  card: ToolApprovalCard
): Promise<void> {
  await query(`DELETE FROM tool_approval_cards WHERE org_id = $1 AND created_at < now() - $2::interval`, [orgId, CARD_TTL]);
  await query(
    `INSERT INTO tool_approval_cards (org_id, member_id, session_id, call_id, service, account, action, details, subject)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     ON CONFLICT (org_id, session_id, call_id) DO UPDATE SET member_id = EXCLUDED.member_id, service = EXCLUDED.service,
       account = EXCLUDED.account, action = EXCLUDED.action, details = EXCLUDED.details, subject = EXCLUDED.subject, created_at = now()`,
    [orgId, memberId, sessionId, callId, card.service, card.account, card.action, JSON.stringify(card.details), card.subject ?? null]
  );
}

/** The recorded card for one call, only for the member it was asked of. */
export async function toolApprovalCardIntent(
  orgId: string,
  memberId: string,
  sessionId: string,
  callId: string
): Promise<ApprovalIntent | null> {
  const [row] = await query<{ service: string; account: string | null; action: string; details: unknown }>(
    `SELECT service, account, action, details FROM tool_approval_cards
      WHERE org_id = $1 AND member_id = $2 AND session_id = $3 AND call_id = $4 AND created_at >= now() - $5::interval`,
    [orgId, memberId, sessionId, callId, CARD_TTL]
  );
  if (row === undefined) return null;
  const details = Array.isArray(row.details)
    ? row.details.filter((detail): detail is ApprovalDetail =>
      typeof detail === "object" && detail !== null && typeof detail.label === "string" && typeof detail.value === "string")
    : [];
  return { service: row.service, slug: row.service.toLocaleLowerCase(), account: row.account, action: row.action, pattern: null, details };
}

/** What the member approved this call for, or null when no live card was recorded for them. */
export async function approvedToolSubject(
  orgId: string,
  memberId: string,
  sessionId: string,
  callId: string
): Promise<string | null> {
  const [row] = await query<{ subject: string | null }>(
    `SELECT subject FROM tool_approval_cards
      WHERE org_id = $1 AND member_id = $2 AND session_id = $3 AND call_id = $4 AND created_at >= now() - $5::interval`,
    [orgId, memberId, sessionId, callId, CARD_TTL]
  );
  return row?.subject ?? null;
}
