import { createHash } from "node:crypto";
import { transaction } from "@puffle/memory";
import type { PoolClient } from "pg";
import { estimateTokens, LOADED_SKILLS_TOKEN_BUDGET } from "./usage-estimates.ts";

/** Runtime accounting only: no skill bodies or credentials enter this ledger. */
export async function admitLoadedSkill(orgId: string, sessionId: string, slug: string, body: string) {
  const fingerprint = createHash("sha256").update(body).digest("hex");
  const bodyTokens = estimateTokens(body);
  return transaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:loaded-skills:${orgId}:${sessionId}`]);
    // Seed from existing body rows for deployments upgrading the first ledger.
    await client.query(`INSERT INTO org_loaded_skill_totals (org_id,session_id,tokens,slugs,body_keys)
      SELECT $1,$2,COALESCE(sum(tokens),0)::int,COALESCE(jsonb_agg(DISTINCT slug),'[]'::jsonb),COALESCE(jsonb_agg(jsonb_build_array(slug,body_hash)),'[]'::jsonb)
      FROM org_loaded_skill_bodies WHERE org_id=$1 AND session_id=$2 ON CONFLICT DO NOTHING`, [orgId, sessionId]);
    const totals = await client.query<{ tokens: number; slugs: string[]; body_keys: [string, string][] }>(
      "SELECT tokens,slugs,body_keys FROM org_loaded_skill_totals WHERE org_id=$1 AND session_id=$2 FOR UPDATE", [orgId, sessionId]);
    const { tokens, slugs, body_keys: bodyKeys } = totals.rows[0];
    const alreadyLoaded = bodyKeys.some(([priorSlug, hash]) => priorSlug === slug && hash === fingerprint);
    const admitted = alreadyLoaded || tokens + bodyTokens <= LOADED_SKILLS_TOKEN_BUDGET;
    if (admitted && !alreadyLoaded) {
      await client.query(`INSERT INTO org_loaded_skill_bodies (org_id,session_id,slug,body_hash,tokens)
        VALUES ($1,$2,$3,$4,$5)`, [orgId, sessionId, slug, fingerprint, bodyTokens]);
      await client.query("UPDATE org_loaded_skill_totals SET tokens=$3,slugs=$4::jsonb,body_keys=$5::jsonb WHERE org_id=$1 AND session_id=$2",
        [orgId, sessionId, tokens + bodyTokens, JSON.stringify([...new Set([...slugs, slug])]), JSON.stringify([...bodyKeys, [slug, fingerprint]])]);
    }
    return { admitted, bodyTokens, tokens: tokens + (admitted && !alreadyLoaded ? bodyTokens : 0),
      slugs: [...new Set([...slugs, ...(admitted ? [slug] : [])])] };
  });
}

/** Prune per-body records on chat deletion/rollover without resetting accounting.
 * Eve retains the conversation, so keep one bounded total for safe resumption.
 * Fingerprints in the bounded total keep repeat loads free after resumption.
 */
export async function retireLoadedSkillBodies(client: PoolClient, orgId: string, sessionIds: string[]) {
  for (const sessionId of [...new Set(sessionIds)].sort()) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:loaded-skills:${orgId}:${sessionId}`]);
    await client.query(`INSERT INTO org_loaded_skill_totals (org_id,session_id,tokens,slugs,body_keys)
      SELECT org_id,session_id,sum(tokens)::int,jsonb_agg(DISTINCT slug),jsonb_agg(jsonb_build_array(slug,body_hash)) FROM org_loaded_skill_bodies
      WHERE org_id=$1 AND session_id=$2 GROUP BY org_id,session_id ON CONFLICT DO NOTHING`, [orgId, sessionId]);
    await client.query("DELETE FROM org_loaded_skill_bodies WHERE org_id=$1 AND session_id=$2", [orgId, sessionId]);
  }
}
