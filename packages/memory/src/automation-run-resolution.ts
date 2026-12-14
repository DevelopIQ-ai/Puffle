import type { PoolClient } from "pg";

/**
 * True when the run was claimed before the agent's latest resolution, so its
 * verdict is stale. A resolution by an owner or operator makes every earlier
 * claim stale. A resolution the run made itself (it resumed its own wait or
 * recovered its own dependency) does not, because that run is still the live
 * one and its later failure is current news. The run's own stamp counts only
 * while it is the latest resolution, so an owner save afterward still wins.
 */
export function automationRunPredatesResolution(run = "r", health = "h"): string {
  return `(COALESCE(${run}.claim_recorded_at,${run}.started_at,${run}.created_at)<${health}.resolved_at
    AND NOT COALESCE(${health}.resolved_run_id=${run}.run_id AND ${health}.resolved_run_at=${health}.resolved_at,false))`;
}

/** Stamps a resolution that the run itself made, so its own later verdict stays current. */
export async function stampAutomationRunResolution(client: PoolClient, orgId: string, automationId: string, runId: string): Promise<void> {
  await client.query(
    `INSERT INTO automation_definition_health (org_id,agent_id,resolved_at,resolved_run_id,resolved_run_at)
     SELECT $1,$2,stamp.at,$3::text,stamp.at FROM (SELECT clock_timestamp() AS at) stamp
     ON CONFLICT (org_id,agent_id) DO UPDATE SET resolved_at=EXCLUDED.resolved_at,
       resolved_run_id=EXCLUDED.resolved_run_id,resolved_run_at=EXCLUDED.resolved_run_at,updated_at=now()`,
    [orgId, automationId, runId]
  );
}
