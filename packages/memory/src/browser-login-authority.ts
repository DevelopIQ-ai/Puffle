import type { PoolClient } from "pg";
import { browserLoginMembershipInScope, browserLoginMembershipInScopeForPredicate } from "./browser-login-store";

/** Serialize short metadata mutations, including rows that do not exist yet.
 * Never retain this transaction while doing browser or provider work. */
export async function lockBrowserLoginOwner(client: PoolClient, orgId: string, principalId: string): Promise<void> {
  // The scoped store already holds this lock in the control plane. Taking it
  // again on a tenant client would self-block when both stores share a database.
  if (browserLoginMembershipInScope(orgId, principalId) !== undefined) return;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [JSON.stringify(["browser-login-owner", orgId, principalId])]);
}

/** Historical rows have no active snapshot. An explicit signed revocation
 * overrides cached caller claims without changing cleanup authority. */
export function browserLoginMembershipPredicate(orgParameter: number, principalParameter: number): string {
  // In a tenant operation, membership was read under the control-plane owner
  // lock. The tenant database never queries or mirrors identity records.
  const active = browserLoginMembershipInScopeForPredicate();
  if (active !== undefined) return `($${orgParameter}::text IS NOT NULL AND $${principalParameter}::text IS NOT NULL AND ${active})`;
  return `NOT EXISTS (SELECT 1 FROM clerk_membership_events WHERE tenant_id=$${orgParameter}
    AND clerk_user_id=regexp_replace($${principalParameter}::text,'^clerk:','') AND active=false)`;
}

export async function browserLoginMembershipActive(client: PoolClient, orgId: string, principalId: string): Promise<boolean> {
  const active = browserLoginMembershipInScope(orgId, principalId);
  if (active !== undefined) return active;
  const rows = await client.query(`SELECT 1 WHERE ${browserLoginMembershipPredicate(1, 2)}`, [orgId, principalId]);
  return rows.rowCount === 1;
}

/** A legacy publisher cannot recreate a removed host through a sibling copy.
 * Only a verified private Done may exempt its own exact host. */
export async function loginGrantsRemovedSite(client: PoolClient, orgId: string, principalId: string,
  login: string, allowExactSite?: string): Promise<boolean> {
  const removed = await client.query<{ site: string }>(`SELECT site FROM tenant_person_browser_logins
    WHERE tenant_id=$1 AND principal_id=$2 AND kind='site'
      AND removal_status IS NOT NULL AND sealed_login IS NULL`, [orgId, principalId]);
  const hosts = removed.rows.map(row => row.site).filter(site => site !== allowExactSite);
  if (hosts.length === 0) return false;
  let cookies: unknown[];
  try {
    const value: unknown = JSON.parse(login);
    if (Array.isArray(value)) cookies = value;
    else if (value !== null && typeof value === "object"
        && "format" in value && value.format === "private-saved-login-v1"
        && "cookies" in value && Array.isArray(value.cookies)) {
      cookies = value.cookies;
      if ("oidc" in value && value.oidc !== null && typeof value.oidc === "object" && "applicationOrigin" in value.oidc) {
        if (typeof value.oidc.applicationOrigin !== "string" || hosts.includes(new URL(value.oidc.applicationOrigin).hostname)) return true;
      }
    }
    else return true;
  } catch { return true; }
  return cookies.some(cookie => {
    if (cookie === null || typeof cookie !== "object" || !("domain" in cookie) || typeof cookie.domain !== "string") return true;
    const domain = cookie.domain.replace(/^\./u, "").toLowerCase();
    return domain === "" || hosts.some(host => host === domain || host.endsWith(`.${domain}`));
  });
}
