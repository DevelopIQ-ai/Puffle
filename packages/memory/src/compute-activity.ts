import { query } from "./db";

export { COMPUTE_ACTIVITY_SCHEMA } from "./compute-activity-schema";

/** Opens the computer's activity record, or keeps it open. True when this call opened it. */
export async function openComputeActivity(orgId: string, computeKey: string, now: Date, idleMilliseconds: number): Promise<boolean> {
  const rows = await query<{ created: boolean }>(
    `INSERT INTO compute_activity (org_id, compute_key, open, last_activity_at) VALUES ($1, $2, true, $3)
     ON CONFLICT (org_id, compute_key) DO UPDATE SET open = true,
       last_activity_at = CASE
         WHEN compute_activity.open AND $3 - compute_activity.last_activity_at < $4 * interval '1 millisecond'
           THEN compute_activity.last_activity_at
         ELSE $3 END
     RETURNING last_activity_at = $3 AS created`,
    [orgId, computeKey, now, idleMilliseconds]
  );
  return rows[0]?.created ?? false;
}

export async function touchComputeActivity(orgId: string, computeKey: string, now = new Date()): Promise<void> {
  await query(
    "UPDATE compute_activity SET last_activity_at = GREATEST(last_activity_at, $3) WHERE org_id = $1 AND compute_key = $2 AND open",
    [orgId, computeKey, now]
  );
}

export async function lastComputeActivity(orgId: string, computeKey: string): Promise<Date | null> {
  const rows = await query<{ last_activity_at: Date }>(
    "SELECT last_activity_at FROM compute_activity WHERE org_id = $1 AND compute_key = $2 AND open",
    [orgId, computeKey]
  );
  return rows[0]?.last_activity_at ?? null;
}

export async function closeComputeActivity(orgId: string, computeKey: string, boundary = new Date()): Promise<void> {
  await query(
    "UPDATE compute_activity SET open = false, last_activity_at = GREATEST(last_activity_at, $3) WHERE org_id = $1 AND compute_key = $2 AND open",
    [orgId, computeKey, boundary]
  );
}
