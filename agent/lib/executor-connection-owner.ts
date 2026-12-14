import { randomUUID } from "node:crypto";
import { query, transaction } from "@puffle/memory";

export interface ExecutorConnectionOwner {
  integration: string;
  owner: "org" | "user";
  name: string;
  clerkUserId: string;
}

const INTEGRATION = /^[A-Za-z0-9_-]{1,64}$/u;
const CONNECTION_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;

function valid(input: Omit<ExecutorConnectionOwner, "clerkUserId"> & { clerkUserId: string }): boolean {
  return INTEGRATION.test(input.integration)
    && CONNECTION_NAME.test(input.name)
    && (input.owner === "org" || input.owner === "user")
    && input.clerkUserId.length > 0
    && input.clerkUserId.length <= 128;
}

/** Records the verified member who completed this connection, never a provider identity. */
export async function rememberExecutorConnectionOwner(
  orgId: string,
  input: ExecutorConnectionOwner,
  options: { saved?: boolean } = {}
): Promise<void> {
  if (!valid(input)) return;
  await transaction(async client => {
    await client.query(
      `INSERT INTO executor_connection_owners
       (org_id, integration, connection_owner, connection_name, clerk_user_id)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (org_id, integration, connection_owner, connection_name) DO UPDATE SET
       clerk_user_id=EXCLUDED.clerk_user_id, updated_at=now()`,
      [orgId, input.integration, input.owner, input.name, input.clerkUserId]
    );
    if (options.saved === true) {
      await client.query(
        `INSERT INTO executor_connection_saves (org_id,save_id,member_id,service,scope,account_id)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [orgId, randomUUID(), input.clerkUserId, input.integration,
          input.owner === "org" ? "workspace" : "personal", `${input.owner}.${input.name}`]
      );
    }
  });
}

/** The verified members attached to the connections in this workspace. */
export async function executorConnectionOwners(orgId: string): Promise<ExecutorConnectionOwner[]> {
  const rows = await query<{
    integration: string;
    connection_owner: "org" | "user";
    connection_name: string;
    clerk_user_id: string;
  }>(
    `SELECT DISTINCT ON (integration, connection_owner, connection_name)
            integration, connection_owner, connection_name, clerk_user_id
       FROM (
         SELECT integration, connection_owner, connection_name, clerk_user_id, 0 AS source
           FROM executor_connection_owners
          WHERE org_id=$1
         UNION ALL
         SELECT integration, connection_owner, connection_name, clerk_user_id, 1 AS source
           FROM executor_key_connection_attempts
          WHERE org_id=$1
            AND status='connected'
            AND connection_owner IS NOT NULL
            AND connection_name IS NOT NULL
       ) AS recorded
      ORDER BY integration, connection_owner, connection_name, source`,
    [orgId]
  );
  return rows.map((row) => ({
    integration: row.integration,
    owner: row.connection_owner,
    name: row.connection_name,
    clerkUserId: row.clerk_user_id
  }));
}

/** Removes every local discovery record for a connection Executor has removed. */
export async function forgetExecutorConnectionOwner(
  orgId: string,
  integration: string,
  owner: "org" | "user",
  name: string
): Promise<void> {
  if (!valid({ integration, owner, name, clerkUserId: "member" })) return;
  await transaction(async (client) => {
    await client.query(
      `DELETE FROM executor_connection_owners
        WHERE org_id=$1 AND integration=$2 AND connection_owner=$3 AND connection_name=$4`,
      [orgId, integration, owner, name]
    );
    await client.query(
      `UPDATE executor_key_connection_attempts
          SET status='superseded', lease_token=NULL, lease_until=NULL, updated_at=now()
        WHERE org_id=$1 AND integration=$2 AND connection_owner=$3 AND connection_name=$4
          AND status='connected'`,
      [orgId, integration, owner, name]
    );
  });
}
