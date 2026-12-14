import { randomUUID } from "node:crypto";
import { controlPlaneQuery } from "./control-plane";

/** Durable threshold transitions for the one Daytona organization Puffle monitors. */
export async function claimDaytonaStorageAlert(environment: string, state: string): Promise<string | null> {
  const token = randomUUID();
  const rows = await controlPlaneQuery(
    `INSERT INTO daytona_storage_alert_deliveries (environment, attempted_state, lease_until, claim_token)
     VALUES ($1, $2, now() + interval '2 minutes', $3)
     ON CONFLICT (environment) DO UPDATE SET attempted_state = $2,
       lease_until = now() + interval '2 minutes', claim_token = $3
     WHERE daytona_storage_alert_deliveries.lease_until <= now()
       AND daytona_storage_alert_deliveries.delivered_state <> $2
       AND (daytona_storage_alert_deliveries.next_attempt_at <= now()
         OR daytona_storage_alert_deliveries.attempted_state <> $2)
     RETURNING claim_token`,
    [environment, state, token]
  );
  if (!rows.length) return null;
  if (state !== "healthy") return token;
  const previous = await controlPlaneQuery<{ delivered_state: string }>(
    "SELECT delivered_state FROM daytona_storage_alert_deliveries WHERE environment = $1 AND claim_token = $2",
    [environment, token]
  );
  if (previous[0]?.delivered_state === "healthy") {
    await finishDaytonaStorageAlert(environment, token, true);
    return null;
  }
  return token;
}

export async function finishDaytonaStorageAlert(environment: string, token: string, delivered: boolean): Promise<void> {
  await controlPlaneQuery(
    `UPDATE daytona_storage_alert_deliveries SET
       delivered_state = CASE WHEN $3 THEN attempted_state ELSE delivered_state END,
       lease_until = now(), next_attempt_at = now() + interval '6 hours'
     WHERE environment = $1 AND claim_token = $2`,
    [environment, token, delivered]
  );
}
