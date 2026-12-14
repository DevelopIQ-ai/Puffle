import { randomUUID } from "node:crypto";
import { query } from "@puffle/memory";

/**
 * Per-org outbound receipts, the same idempotency discipline the puffle
 * ledger uses: one row per delivery key, so an at-least-once retry of the
 * surrounding step can never deliver twice.
 */
export interface OutboundReceipt {
  deliveryKey: string;
  channel: string;
  target: string;
  body: string;
  status: "pending" | "delivered" | "terminal" | "retryable" | "duplicate";
  deliveredAt: string | null;
  providerMessageId?: string | null;
  failureCode?: string | null;
}

/**
 * The insert is the claim: postgres decides the winner, so two invocations
 * racing on one delivery key cannot both believe they are the first. The loser
 * reads the winner's row back and reports a duplicate.
 */
export async function recordOutbound(
  orgId: string,
  input: { deliveryKey: string; channel: string; target: string; body: string }
): Promise<OutboundReceipt> {
  // Every execute() call lands one attempt row, so a test can tell an eve
  // journal replay (no new attempt) from a re-executed step (a duplicate
  // attempt absorbed by the receipt).
  await query(
    "INSERT INTO outbound_attempts (org_id, delivery_key, attempted_at) VALUES ($1, $2, now())",
    [orgId, input.deliveryKey]
  );
  const claimed = await query<{ delivered_at: Date }>(
    `INSERT INTO outbound_receipts (org_id, delivery_key, channel, target, body, status, delivered_at)
     VALUES ($1, $2, $3, $4, $5, 'delivered', now())
     ON CONFLICT (org_id, delivery_key) DO NOTHING
     RETURNING delivered_at`,
    [orgId, input.deliveryKey, input.channel, input.target, input.body]
  );
  if (claimed.length) {
    return { ...input, status: "delivered", deliveredAt: claimed[0]!.delivered_at.toISOString() };
  }
  const rows = await query<{
    delivery_key: string;
    channel: string;
    target: string;
    body: string;
    status: "pending" | "delivered" | "terminal" | "retryable";
    delivered_at: Date | null;
  }>(
    `SELECT delivery_key, channel, target, body, status, delivered_at FROM outbound_receipts
     WHERE org_id = $1 AND delivery_key = $2`,
    [orgId, input.deliveryKey]
  );
  const existing = rows[0]!;
  return {
    deliveryKey: existing.delivery_key,
    channel: existing.channel,
    target: existing.target,
    body: existing.body,
    status: "duplicate",
    deliveredAt: existing.delivered_at?.toISOString() ?? null
  };
}

export async function reserveOutbound(orgId: string, input: { deliveryKey: string; channel: string; target: string; body: string }, staleSeconds = 120) {
  const claimToken = randomUUID();
  const providerOperationKey = randomUUID();
  await query("INSERT INTO outbound_attempts (org_id, delivery_key, attempted_at) VALUES ($1, $2, now())", [orgId, input.deliveryKey]);
  const rows = await query<{ status: "pending"; claim_token: string }>(
    `INSERT INTO outbound_receipts (org_id, delivery_key, channel, target, body, status, claimed_at, claim_token, dispatch_started_at, provider_operation_key)
     VALUES ($1,$2,$3,$4,$5,'pending',now(),$6,NULL,$7)
     ON CONFLICT (org_id, delivery_key) DO NOTHING
     RETURNING status,claim_token`, [orgId, input.deliveryKey, input.channel, input.target, input.body, claimToken, providerOperationKey]
  );
  if (rows[0]) return { status: rows[0].status, deliveryKey: input.deliveryKey, claimed: true, claimToken: rows[0].claim_token, providerMessageId: null, providerOperationKey };
  await query(
    `UPDATE outbound_receipts
        SET status='terminal', claimed_at=NULL, claim_token=NULL, failure_code='outbound_delivery_ambiguous'
      WHERE org_id=$1 AND delivery_key=$2
        AND channel=$4 AND target=$5 AND body=$6
        AND status='pending' AND dispatch_started_at IS NOT NULL
        AND COALESCE(claimed_at,'-infinity') < now()-($3*interval '1 second')`,
    [orgId, input.deliveryKey, staleSeconds, input.channel, input.target, input.body]
  );
  const retried = await query<{ status: "pending"; claim_token: string; provider_operation_key: string }>(
    `UPDATE outbound_receipts SET status='pending', claimed_at=now(), claim_token=$7, dispatch_started_at=NULL, failure_code=NULL,
        provider_operation_key=COALESCE(provider_operation_key,$8)
      WHERE org_id=$1 AND delivery_key=$2
        AND channel=$4 AND target=$5 AND body=$6
        AND (status='retryable' OR (status='pending' AND dispatch_started_at IS NULL AND COALESCE(claimed_at,'-infinity') < now()-($3*interval '1 second')))
      RETURNING status,claim_token,provider_operation_key`, [orgId, input.deliveryKey, staleSeconds, input.channel, input.target, input.body, claimToken, providerOperationKey]
  );
  if (retried[0]) return { status: retried[0].status, deliveryKey: input.deliveryKey, claimed: true, claimToken: retried[0].claim_token,
    providerMessageId: null, providerOperationKey: retried[0].provider_operation_key };
  const existing = await query<{ status: "pending" | "delivered" | "terminal" | "retryable"; channel: string; target: string; body: string; provider_message_id: string | null; failure_code: string | null }>(
    "SELECT status,channel,target,body,provider_message_id,failure_code FROM outbound_receipts WHERE org_id=$1 AND delivery_key=$2", [orgId, input.deliveryKey]
  );
  const receipt = existing[0]!;
  if (receipt.channel !== input.channel || receipt.target !== input.target || receipt.body !== input.body) {
    return { status: "conflict" as const, deliveryKey: input.deliveryKey, claimed: false, claimToken: null, providerMessageId: receipt.provider_message_id, failureCode: receipt.failure_code };
  }
  return { status: receipt.status, deliveryKey: input.deliveryKey, claimed: false, claimToken: null, providerMessageId: receipt.provider_message_id, failureCode: receipt.failure_code };
}

export async function markOutboundDispatchStarted(orgId: string, deliveryKey: string, claimToken: string): Promise<boolean> {
  const rows = await query<{ delivery_key: string }>(
    "UPDATE outbound_receipts SET dispatch_started_at=now(), claimed_at=now(), dispatch_count=dispatch_count+1 WHERE org_id=$1 AND delivery_key=$2 AND status='pending' AND claim_token=$3 AND dispatch_started_at IS NULL RETURNING delivery_key",
    [orgId, deliveryKey, claimToken]
  );
  return rows.length === 1;
}

/** Claim only verification of an uncertain delivery, retaining its dispatch fence. */
export async function claimOutboundReconciliation(orgId: string,
  input: { deliveryKey: string; channel: string; target: string; body: string }, failureCode: string) {
  const claimToken = randomUUID();
  const rows = await query<{ claim_token: string; provider_message_id: string | null; dispatch_started_at: Date; provider_operation_key: string | null }>(
    `UPDATE outbound_receipts SET status='pending', claimed_at=now(), claim_token=$7
      WHERE org_id=$1 AND delivery_key=$2 AND channel=$3 AND target=$4 AND body=$5
        AND status='terminal' AND failure_code=$6 AND dispatch_started_at IS NOT NULL
      RETURNING claim_token,provider_message_id,dispatch_started_at,provider_operation_key`,
    [orgId, input.deliveryKey, input.channel, input.target, input.body, failureCode, claimToken]
  );
  const receipt = rows[0];
  return receipt ? { claimToken: receipt.claim_token, providerMessageId: receipt.provider_message_id,
    dispatchStartedAt: receipt.dispatch_started_at.toISOString(), providerOperationKey: receipt.provider_operation_key } : null;
}

export async function renewOutboundClaim(orgId: string, deliveryKey: string, claimToken: string): Promise<boolean> {
  const rows = await query<{ delivery_key: string }>(
    "UPDATE outbound_receipts SET claimed_at=now() WHERE org_id=$1 AND delivery_key=$2 AND status='pending' AND claim_token=$3 RETURNING delivery_key",
    [orgId, deliveryKey, claimToken]
  );
  return rows.length === 1;
}

export async function markOutboundDelivered(orgId: string, deliveryKey: string, claimToken: string, providerMessageId?: string): Promise<boolean> {
  const rows = await query<{ delivery_key: string }>(
    "UPDATE outbound_receipts SET status='delivered', delivered_at=now(), claimed_at=NULL, claim_token=NULL, failure_code=NULL, provider_message_id=$4 WHERE org_id=$1 AND delivery_key=$2 AND status='pending' AND claim_token=$3 RETURNING delivery_key",
    [orgId, deliveryKey, claimToken, providerMessageId ?? null]
  );
  return rows.length === 1;
}

/**
 * Fence a delivery after the provider accepted it but the delivered receipt
 * could not be recorded. A terminal receipt prevents a later tool retry from
 * sending the same message again.
 */
export async function markOutboundAmbiguous(orgId: string, deliveryKey: string, claimToken: string, providerMessageId?: string): Promise<boolean> {
  const rows = await query<{ delivery_key: string }>(
    "UPDATE outbound_receipts SET status='terminal', claimed_at=NULL, claim_token=NULL, failure_code='outbound_delivery_ambiguous', provider_message_id=COALESCE($4, provider_message_id) WHERE org_id=$1 AND delivery_key=$2 AND status='pending' AND claim_token=$3 RETURNING delivery_key",
    [orgId, deliveryKey, claimToken, providerMessageId ?? null]
  );
  return rows.length === 1;
}

/** How long a send must have been in flight before a provider read that lacks it counts as proof it never arrived. */
export const OUTBOUND_ABSENCE_GRACE_SECONDS = 120;
/** Sends allowed for one delivery key, counting the first, when reads keep proving earlier ones absent. */
export const OUTBOUND_ABSENT_RESEND_LIMIT = 3;

/**
 * Reopens an uncertain send for one more attempt after a complete provider read
 * found no copy of it. Only the reconciliation owner can do this, only once the
 * send is old enough that the provider would show it, and only a bounded number
 * of times. The provider operation key is kept, so every copy carries the same
 * identity and a later read still recognizes whichever one arrived.
 */
export async function releaseOutboundAfterVerifiedAbsence(orgId: string, deliveryKey: string, claimToken: string): Promise<boolean> {
  const rows = await query<{ delivery_key: string }>(
    `UPDATE outbound_receipts
        SET status='retryable', claimed_at=NULL, claim_token=NULL, failure_code='outbound_delivery_absent', dispatch_started_at=NULL
      WHERE org_id=$1 AND delivery_key=$2 AND status='pending' AND claim_token=$3 AND provider_message_id IS NULL
        AND dispatch_started_at < now()-($4*interval '1 second')
        AND dispatch_count < $5
      RETURNING delivery_key`,
    [orgId, deliveryKey, claimToken, OUTBOUND_ABSENCE_GRACE_SECONDS, OUTBOUND_ABSENT_RESEND_LIMIT]
  );
  return rows.length === 1;
}

export async function markOutboundFailed(orgId: string, deliveryKey: string, claimToken: string, status: "terminal" | "retryable", failureCode: string): Promise<boolean> {
  const rows = await query<{ delivery_key: string }>(
    `UPDATE outbound_receipts
        SET status=$4, claimed_at=NULL, claim_token=NULL, failure_code=$5,
            dispatch_count=CASE WHEN $4='retryable' AND dispatch_started_at IS NOT NULL THEN GREATEST(0,dispatch_count-1) ELSE dispatch_count END,
            dispatch_started_at=CASE WHEN $4='retryable' THEN NULL ELSE dispatch_started_at END
      WHERE org_id=$1 AND delivery_key=$2 AND status='pending' AND claim_token=$3
      RETURNING delivery_key`,
    [orgId, deliveryKey, claimToken, status, failureCode]
  );
  return rows.length === 1;
}

export async function countOutbound(orgId: string): Promise<number> {
  const rows = await query<{ n: string }>(
    "SELECT COUNT(*) AS n FROM outbound_receipts WHERE org_id = $1",
    [orgId]
  );
  return Number(rows[0]?.n ?? 0);
}
