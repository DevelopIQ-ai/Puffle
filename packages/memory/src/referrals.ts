import { randomBytes } from "node:crypto";
import { controlPlaneQuery, withControlPlaneTransaction } from "./control-plane";

export interface ReferralSource {
  orgId: string;
  principalId: string;
  clerkOrgId: string;
}

export interface ReferralReward {
  orgId: string;
  principalId: string;
  createdAt: Date;
  /** When the link was opened; null for claims recorded before this was kept. */
  clickedAt: Date | null;
  rewardedAt: Date | null;
}

export function validReferralCode(code: string): boolean {
  return /^[a-f0-9]{32}$/.test(code);
}

export async function workspaceReferralCode(source: ReferralSource): Promise<string> {
  const rows = await controlPlaneQuery<{ code: string }>(
    `INSERT INTO referral_codes (org_id,code,principal_id,clerk_org_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT (org_id) DO UPDATE SET org_id=EXCLUDED.org_id
     RETURNING code`,
    [source.orgId, randomBytes(16).toString("hex"), source.principalId, source.clerkOrgId]
  );
  return rows[0]!.code;
}

export async function referralSource(code: string): Promise<ReferralSource | null> {
  if (!validReferralCode(code)) return null;
  const rows = await controlPlaneQuery<{ org_id: string; principal_id: string; clerk_org_id: string }>(
    `SELECT r.org_id,r.principal_id,r.clerk_org_id FROM referral_codes r
     JOIN tenants t ON t.tenant_id=r.org_id AND t.status='active' WHERE r.code=$1`, [code]
  );
  const row = rows[0];
  return row ? { orgId: row.org_id, principalId: row.principal_id, clerkOrgId: row.clerk_org_id } : null;
}

/** Identities come only from verified signup, never from the referral URL. */
export async function claimWorkspaceReferral(code: string, orgId: string, principalId: string, clickedAt: Date): Promise<boolean> {
  if (!validReferralCode(code)) return false;
  const rows = await controlPlaneQuery(
    `INSERT INTO workspace_referrals (referred_org_id,principal_id,referrer_org_id,clicked_at)
     SELECT $2,$3,r.org_id,$4 FROM referral_codes r
     JOIN tenants source ON source.tenant_id=r.org_id AND source.status='active'
     JOIN tenants recipient ON recipient.tenant_id=$2 AND recipient.status='active'
     WHERE r.code=$1 AND r.org_id<>$2 AND r.principal_id<>$3
     ON CONFLICT DO NOTHING RETURNING referred_org_id`, [code, orgId, principalId, clickedAt]
  );
  return rows.length > 0;
}

export async function workspaceReferralReward(referredOrgId: string): Promise<ReferralReward | null> {
  const rows = await controlPlaneQuery<{ referrer_org_id: string; principal_id: string; created_at: Date; clicked_at: Date | null; rewarded_at: Date | null }>(
    `SELECT r.referrer_org_id,r.principal_id,r.created_at,r.clicked_at,r.rewarded_at FROM workspace_referrals r
     JOIN tenants t ON t.tenant_id=r.referrer_org_id AND t.status='active' WHERE referred_org_id=$1`, [referredOrgId]
  );
  const row = rows[0];
  return row ? { orgId: row.referrer_org_id, principalId: row.principal_id, createdAt: row.created_at, clickedAt: row.clicked_at, rewardedAt: row.rewarded_at } : null;
}

/**
 * Takes one of the referrer's `limit` reward slots for this referral. A slot
 * already taken stays taken, so a retry after a failed grant can finish it.
 * The referrer's code row is locked so concurrent rewards cannot exceed the limit.
 */
export async function reserveWorkspaceReferralReward(referredOrgId: string, limit: number): Promise<boolean> {
  return withControlPlaneTransaction(async (client) => {
    const referral = await client.query<{ referrer_org_id: string; reserved: boolean }>(
      `SELECT referrer_org_id, reward_reserved_at IS NOT NULL AS reserved FROM workspace_referrals WHERE referred_org_id=$1`,
      [referredOrgId]
    );
    const row = referral.rows[0];
    if (row === undefined) return false;
    if (row.reserved) return true;
    await client.query("SELECT 1 FROM referral_codes WHERE org_id=$1 FOR UPDATE", [row.referrer_org_id]);
    const reserved = await client.query(
      `UPDATE workspace_referrals SET reward_reserved_at=now()
        WHERE referred_org_id=$1 AND reward_reserved_at IS NULL
          AND (SELECT count(*) FROM workspace_referrals WHERE referrer_org_id=$2 AND reward_reserved_at IS NOT NULL) < $3
        RETURNING referred_org_id`,
      [referredOrgId, row.referrer_org_id, limit]
    );
    return reserved.rows.length > 0;
  }, { operation: "referrals.reserve_reward" });
}

/**
 * Referred workspaces still owed a check: those holding a slot whose grant has
 * not landed, then, while slots remain, the ones looked at least recently. Each
 * returned row is stamped, so friends who never buy cannot starve later ones.
 */
export async function pendingWorkspaceReferrals(referrerOrgId: string, limit: number, count: number): Promise<string[]> {
  const rows = await controlPlaneQuery<{ referred_org_id: string }>(
    `UPDATE workspace_referrals SET reward_checked_at=clock_timestamp()
      WHERE referred_org_id IN (
        SELECT referred_org_id FROM workspace_referrals
         WHERE referrer_org_id=$1 AND rewarded_at IS NULL
           AND (reward_reserved_at IS NOT NULL OR
                (SELECT count(*) FROM workspace_referrals WHERE referrer_org_id=$1 AND reward_reserved_at IS NOT NULL) < $2)
         ORDER BY reward_reserved_at IS NULL, reward_checked_at NULLS FIRST, created_at
         LIMIT $3 FOR UPDATE SKIP LOCKED)
      RETURNING referred_org_id`,
    [referrerOrgId, limit, count]
  );
  return rows.map((row) => row.referred_org_id);
}

export async function markWorkspaceReferralRewarded(referredOrgId: string): Promise<void> {
  await controlPlaneQuery(
    `UPDATE workspace_referrals SET rewarded_at=COALESCE(rewarded_at,now()),
     reward_reserved_at=COALESCE(reward_reserved_at,now()) WHERE referred_org_id=$1`, [referredOrgId]
  );
}

/** `reserved` is the reward slots taken; `rewarded` only counts credits already granted. */
export async function workspaceReferralCounts(orgId: string): Promise<{ pending: number; reserved: number; rewarded: number }> {
  const rows = await controlPlaneQuery<{ pending: number; reserved: number; rewarded: number }>(
    `SELECT count(*) FILTER (WHERE reward_reserved_at IS NULL)::int AS pending,
     count(*) FILTER (WHERE reward_reserved_at IS NOT NULL)::int AS reserved,
     count(*) FILTER (WHERE rewarded_at IS NOT NULL)::int AS rewarded
     FROM workspace_referrals WHERE referrer_org_id=$1`, [orgId]
  );
  return rows[0]!;
}
