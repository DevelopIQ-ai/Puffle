import type { PoolClient } from "pg";
import { assertTenantId } from "./control-plane";
import { lockBrowserLoginOwner, loginGrantsRemovedSite, browserLoginMembershipActive, browserLoginMembershipPredicate } from "./browser-login-authority";
import { withBrowserLoginStore, browserLoginQuery, browserLoginTransaction, openBrowserLogin as open, sealBrowserLogin as seal } from "./browser-login-store";

export interface BrowserLogin {
  readonly kind: "site" | "profile";
  readonly site: string;
  readonly login: string;
}

export interface BrowserLoginWithRevision extends BrowserLogin {
  readonly revision: number;
  readonly removalEpoch: number;
  readonly removalStatus: "pending" | "completed" | null;
}

/**
 * Replaces the logins this person's computer ended with.
 *
 * Sites this chat never visited keep the row another chat wrote, so a chat that
 * only logged into one site cannot log the person out of the others. A tenant
 * that is no longer active stores nothing, the same as every other write here.
 */
export async function saveBrowserLogins(
  tenantId: string,
  principalId: string,
  logins: readonly BrowserLogin[]
): Promise<number> {
  return withBrowserLoginStore(tenantId, principalId, async () => {
    const tenant = assertTenantId(tenantId);
    const principal = requirePrincipalId(principalId);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, tenant, principal);
      if (!await browserLoginMembershipActive(client, tenant, principal)) return 0;
      let saved = 0;
      for (const login of logins) {
        if (await loginGrantsRemovedSite(client, tenant, principal, login.login)) continue;
        const rows = await client.query<{ site: string }>(
          `INSERT INTO tenant_person_browser_logins (tenant_id, principal_id, kind, site, sealed_login, confirmed_version)
           SELECT $1::text, $2, $3, $4, $5, 1 WHERE ${browserLoginMembershipPredicate(1, 2)}
           ON CONFLICT (tenant_id, principal_id, kind, site)
           DO UPDATE SET sealed_login = EXCLUDED.sealed_login, confirmed_version = tenant_person_browser_logins.confirmed_version + 1,
             intent_version=tenant_person_browser_logins.intent_version+1,pending_intent_token=NULL,pending_session_id=NULL,reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=NULL,fresh_verified_version=NULL,fresh_verified_removal_epoch=NULL,updated_at = now()
           WHERE tenant_person_browser_logins.removal_status IS NULL
           RETURNING site`,
          [tenant, principal, requireLoginKind(login.kind), requireLoginSite(login.site), seal(login.login)]
        );
        saved += rows.rows.length;
      }
      return saved;
    });
  });
}

/** Everything stored for this person, opened for the runtime that will use it. */
export async function browserLogins(tenantId: string, principalId: string): Promise<readonly BrowserLogin[]> {
  return withBrowserLoginStore(tenantId, principalId, async () => {
    return (await readBrowserLogins(tenantId, principalId)).map(({ kind, site, login }) => ({ kind, site, login }));
  });
}

/** Open only site rows when a cloud action needs its shared cookies. */
export async function browserSiteLogins(tenantId: string, principalId: string): Promise<readonly BrowserLogin[]> {
  return withBrowserLoginStore(tenantId, principalId, async () => {
    return (await browserSiteLoginsWithRevision(tenantId, principalId)).map(({ kind, site, login }) => ({ kind, site, login }));
  });
}

/** Open site rows with their confirmed-copy revisions for runtime CAS baselines. */
export async function browserSiteLoginsWithRevision(tenantId: string, principalId: string): Promise<readonly BrowserLoginWithRevision[]> {
  return withBrowserLoginStore(tenantId, principalId, async () => {
    return readBrowserLogins(tenantId, principalId, "site");
  });
}

async function readBrowserLogins(tenantId: string, principalId: string, kind?: "site"): Promise<readonly BrowserLoginWithRevision[]> {
  const rows = await browserLoginQuery<{ kind: string; site: string; sealed_login: string | null; confirmed_version: string | number;
    removal_epoch: string | number; removal_status: "pending" | "completed" | null }>(
    `SELECT kind, site, sealed_login, confirmed_version, removal_epoch, removal_status FROM tenant_person_browser_logins
      WHERE tenant_id = $1 AND principal_id = $2 AND sealed_login IS NOT NULL AND ($3::text IS NULL OR kind = $3) AND ${browserLoginMembershipPredicate(1, 2)}`,
    [assertTenantId(tenantId), requirePrincipalId(principalId), kind ?? null]
  );
  const logins: BrowserLoginWithRevision[] = [];
  for (const row of rows) {
    // a row written before the sealing key was rotated is that site logged out,
    // not every other site with it
    let login: string;
    try {
      if (row.sealed_login === null) continue;
      login = open(row.sealed_login);
    } catch {
      continue;
    }
    logins.push({ kind: row.kind === "profile" ? "profile" : "site", site: row.site, login, revision: Number(row.confirmed_version),
      removalEpoch: Number(row.removal_epoch), removalStatus: row.removal_status });
  }
  return logins;
}

/** Metadata only: exact current copies descended from a checked private Done. */
export async function freshBrowserLoginLineages(tenantId: string, principalId: string, client?: PoolClient): Promise<{
  site: string; confirmationId: string; verifiedVersion: number; removalEpoch: number; active: true;
}[]> {
  return withBrowserLoginStore(tenantId, principalId, async () => {
    const rows = await browserLoginQuery<{ site: string; fresh_confirmation_id: string;
      fresh_verified_version: string | number; fresh_verified_removal_epoch: string | number }>(
      `SELECT site,fresh_confirmation_id,fresh_verified_version,fresh_verified_removal_epoch FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND sealed_login IS NOT NULL
          AND removal_status IS DISTINCT FROM 'pending' AND fresh_confirmation_id IS NOT NULL
          AND fresh_verified_version=confirmed_version AND fresh_verified_removal_epoch=removal_epoch
          AND ${browserLoginMembershipPredicate(1, 2)} ORDER BY site`, [assertTenantId(tenantId), requirePrincipalId(principalId)]);
    return rows.map(row => ({ site: row.site, confirmationId: row.fresh_confirmation_id,
      verifiedVersion: Number(row.fresh_verified_version), removalEpoch: Number(row.fresh_verified_removal_epoch), active: true as const }));
  }, client);
}

/** Replace a site only if it still has the value captured before this action. */
export async function replaceBrowserSiteLoginIfUnchanged(
  tenantId: string, principalId: string, site: string, expectedLogin: string | null, login: string
): Promise<boolean> {
  return withBrowserLoginStore(tenantId, principalId, async () => {
    const tenant = assertTenantId(tenantId);
    const principal = requirePrincipalId(principalId);
    const name = requireLoginSite(site);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, tenant, principal);
      if (!await browserLoginMembershipActive(client, tenant, principal)) return false;
      if (await loginGrantsRemovedSite(client, tenant, principal, login)) return false;
      if (expectedLogin === null) {
        const inserted = await client.query(
          `INSERT INTO tenant_person_browser_logins (tenant_id, principal_id, kind, site, sealed_login, confirmed_version)
           SELECT $1::text, $2, 'site', $3, $4, 1 WHERE ${browserLoginMembershipPredicate(1, 2)}
           ON CONFLICT (tenant_id, principal_id, kind, site) DO UPDATE SET sealed_login=EXCLUDED.sealed_login,
             confirmed_version=tenant_person_browser_logins.confirmed_version+1,intent_version=tenant_person_browser_logins.intent_version+1,
             pending_intent_token=NULL,pending_session_id=NULL,reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=NULL,fresh_verified_version=NULL,fresh_verified_removal_epoch=NULL,updated_at=now()
             WHERE tenant_person_browser_logins.sealed_login IS NULL AND tenant_person_browser_logins.removal_status IS NULL RETURNING site`,
          [tenant, principal, name, seal(login)]
        );
        return inserted.rows.length === 1;
      }
      const result = await client.query<{ sealed_login: string; confirmed_version: string | number }>(
        `SELECT p.sealed_login, p.confirmed_version FROM tenant_person_browser_logins p
          WHERE p.tenant_id=$1 AND p.principal_id=$2 AND p.kind='site' AND p.site=$3 AND ${browserLoginMembershipPredicate(1, 2)}`,
        [tenant, principal, name]
      );
      const rows = result.rows;
      const sealed = rows[0]?.sealed_login;
      if (sealed === undefined) return false;
      try { if (open(sealed) !== expectedLogin) return false; }
      catch { return false; }
      const updated = await client.query(
        `UPDATE tenant_person_browser_logins SET sealed_login=$5,confirmed_version=confirmed_version+1,
            intent_version=intent_version+1,pending_intent_token=NULL,pending_session_id=NULL,reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=NULL,fresh_verified_version=NULL,fresh_verified_removal_epoch=NULL,updated_at=now()
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND sealed_login=$4
            AND confirmed_version=$6 AND removal_status IS NULL RETURNING site`,
        [tenant, principal, name, sealed, seal(login), Number(rows[0]!.confirmed_version)]
      );
      return updated.rows.length === 1;
    });
  });
}

/** Delete only the sealed site row observed before a browser action. */
export async function deleteBrowserLoginIfUnchanged(
  tenantId: string, principalId: string, site: string, expectedLogin: string
): Promise<boolean> {
  return withBrowserLoginStore(tenantId, principalId, async () => {
    const tenant = assertTenantId(tenantId);
    const principal = requirePrincipalId(principalId);
    const name = requireLoginSite(site);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, tenant, principal);
      const result = await client.query<{ sealed_login: string }>(
        `SELECT p.sealed_login FROM tenant_person_browser_logins p
          WHERE p.tenant_id=$1 AND p.principal_id=$2 AND p.kind='site' AND p.site=$3 AND ${browserLoginMembershipPredicate(1, 2)}`,
        [tenant, principal, name]
      );
      const rows = result.rows;
      const sealed = rows[0]?.sealed_login;
      if (sealed === undefined) return false;
      try {
        if (open(sealed) !== expectedLogin) return false;
      } catch { return false; }
      const removed = await client.query(
        `UPDATE tenant_person_browser_logins SET sealed_login=NULL,confirmed_version=confirmed_version+1,intent_version=intent_version+1,
            pending_intent_token=NULL,pending_session_id=NULL,reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=NULL,fresh_verified_version=NULL,fresh_verified_removal_epoch=NULL,updated_at=now()
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND sealed_login=$4 RETURNING site`,
        [tenant, principal, name, sealed]
      );
      return removed.rows.length === 1;
    });
  });
}

function requireLoginKind(value: string): string {
  if (value !== "site" && value !== "profile") throw new Error("a browser login is a site or a profile");
  return value;
}

function requireLoginSite(value: string): string {
  if (value.length > 253) throw new Error("invalid browser login site");
  return value;
}

function requirePrincipalId(value: string): string {
  const id = value.trim();
  if (!id || id.length > 255) throw new Error("principalId is required");
  return id;
}
