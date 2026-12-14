import { query } from "@puffle/memory";

/** A person's explicit choice of a connector's documented API-key method.
 * The preference outlives the chat so a later bare connect does not return to
 * provider sign-in the person already declined. It only selects among methods
 * the runtime verified on the connector; it never stores a credential, never
 * widens account scope, and a missing key method simply falls back to the
 * default flow. The owner is the verified member id for a personal connection
 * or the literal string org for a shared workspace connection. */
const valid = (orgId: string, ownerId: string, service: string) =>
  orgId.length > 0 && ownerId.length > 0 && ownerId.length <= 512 && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(service);

export async function rememberConnectionAuthenticationPreference(orgId: string, ownerId: string, service: string): Promise<void> {
  if (!valid(orgId, ownerId, service)) return;
  await query(`INSERT INTO executor_connection_method_preferences (org_id,owner_id,service,authentication)
    VALUES ($1,$2,$3,'api_key')
    ON CONFLICT (org_id,owner_id,service) DO UPDATE SET authentication='api_key',updated_at=now()`,
  [orgId, ownerId, service]);
}

export async function forgetConnectionAuthenticationPreference(orgId: string, ownerId: string, service: string): Promise<void> {
  if (!valid(orgId, ownerId, service)) return;
  await query("DELETE FROM executor_connection_method_preferences WHERE org_id=$1 AND owner_id=$2 AND service=$3",
    [orgId, ownerId, service]);
}

export async function connectionAuthenticationPreference(orgId: string, ownerId: string, service: string): Promise<"api_key" | null> {
  if (!valid(orgId, ownerId, service)) return null;
  const rows = await query<{ authentication: string }>(
    "SELECT authentication FROM executor_connection_method_preferences WHERE org_id=$1 AND owner_id=$2 AND service=$3",
    [orgId, ownerId, service]);
  return rows[0]?.authentication === "api_key" ? "api_key" : null;
}
