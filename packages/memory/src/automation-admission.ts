import type { PoolClient } from "pg";

export const AUTOMATION_ADMISSION_FENCE_VERSION = "executor-admission-automation-v1";

/** Existing Executor admission also fences automation producers and claims.
 * Hold this row lock until the caller's transaction commits. Take it before
 * definition, endpoint, run or delivery locks so freeze has one lock order.
 * Older tenants without the SDK table retain their existing behavior. */
export async function automationAdmissionOpen(client: PoolClient, orgId: string): Promise<boolean> {
  if (!orgId.trim()) throw new Error("Agent admission requires an org id");
  const table = await client.query<{ present: string | null }>(
    "SELECT to_regclass('puffle_executor_admission')::text AS present"
  );
  if (table.rows[0]?.present == null) return true;
  await client.query("INSERT INTO puffle_executor_admission (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [orgId]);
  const gate = await client.query<{ state: string }>(
    "SELECT state FROM puffle_executor_admission WHERE org_id=$1 FOR UPDATE", [orgId]
  );
  if (gate.rows.length !== 1 || !["open", "frozen"].includes(gate.rows[0]!.state)) {
    throw new Error("Agent admission state is invalid");
  }
  return gate.rows[0]!.state === "open";
}

export class AutomationAdmissionFrozenError extends Error {
  readonly code = "automation_temporarily_unavailable";
  constructor() { super("Agent admission is temporarily frozen"); this.name = "AutomationAdmissionFrozenError"; }
}

export async function requireAutomationAdmission(client: PoolClient, orgId: string): Promise<void> {
  if (!await automationAdmissionOpen(client, orgId)) throw new AutomationAdmissionFrozenError();
}
