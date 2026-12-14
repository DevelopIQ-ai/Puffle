import { withBrowserLoginStore, browserLoginTransaction } from "./browser-login-store";
import { assertTenantId } from "./control-plane";
import type { PoolClient } from "pg";
import { browserLoginMembershipActive, lockBrowserLoginOwner } from "./browser-login-authority";
import { markAutomationBrowserReuseUnsupported } from "./automation-definition-health";

export interface BrowserLoginReuseUnsupportedProof {
  readonly revision: number;
  readonly generation: number;
  readonly site: string;
  readonly intentToken: string;
  readonly intentVersion: number;
  readonly confirmedVersion: number;
  readonly removalEpoch: number;
}

interface BrowserLoginSessionRow {
  phase: string;
  revision: string | number;
  browser_generation: string | number | null;
  stopping_generation: string | number | null;
  cancellation_pending: boolean;
  site_login_site: string | null;
  site_intent_token: string | null;
  site_intent_version: string | number | null;
}

interface BrowserLoginSiteRow {
  confirmed_version: string | number;
  removal_epoch: string | number;
  removal_status: "pending" | "completed" | null;
  intent_version: string | number;
  pending_intent_token: string | null;
  pending_session_id: string | null;
  reuse_unsupported_confirmed_version: string | number | null;
  reuse_unsupported_removal_epoch: string | number | null;
  reuse_unsupported_intent_version: string | number | null;
}

function validSite(site: string): boolean {
  if (site.length === 0 || site.length > 253 || site !== site.toLowerCase()) return false;
  try {
    const url = new URL(`https://${site}`);
    return url.hostname === site && url.host === site && url.pathname === "/" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

function validPrincipal(principalId: string): boolean {
  return principalId.startsWith("clerk:") && principalId.length > "clerk:".length && principalId.length <= 255;
}

function validProof(proof: BrowserLoginReuseUnsupportedProof): boolean {
  return Number.isSafeInteger(proof.revision) && proof.revision > 0
    && Number.isSafeInteger(proof.generation) && proof.generation > 0
    && validSite(proof.site)
    && proof.intentToken.length > 0 && proof.intentToken.length <= 200
    && Number.isSafeInteger(proof.intentVersion) && proof.intentVersion > 0
    && Number.isSafeInteger(proof.confirmedVersion) && proof.confirmedVersion >= 0
    && Number.isSafeInteger(proof.removalEpoch) && proof.removalEpoch >= 0;
}

/** Read only the owner-private, current unsupported-reuse marker. */
export async function browserLoginReuseUnsupported(orgId: string, principalId: string, site: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (!validPrincipal(principalId) || !validSite(site)) return false;
    const tenantId = assertTenantId(orgId);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, tenantId, principalId);
      if (!await browserLoginMembershipActive(client, tenantId, principalId)) return false;
      return currentUnsupported(client, tenantId, principalId, site);
    });
  });
}

async function currentUnsupported(client: PoolClient, tenantId: string, principalId: string, site: string): Promise<boolean> {
  const rows = await client.query<BrowserLoginSiteRow>(`SELECT confirmed_version,removal_epoch,removal_status,intent_version,
        pending_intent_token,pending_session_id,reuse_unsupported_confirmed_version,
        reuse_unsupported_removal_epoch,reuse_unsupported_intent_version
      FROM tenant_person_browser_logins
      WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
    [tenantId, principalId, site]);
  const row = rows.rows[0];
  return row !== undefined && row.removal_status !== "pending"
      && row.reuse_unsupported_confirmed_version !== null
      && row.reuse_unsupported_removal_epoch !== null
      && row.reuse_unsupported_intent_version !== null
      && Number(row.reuse_unsupported_confirmed_version) === Number(row.confirmed_version)
      && Number(row.reuse_unsupported_removal_epoch) === Number(row.removal_epoch)
      && Number(row.reuse_unsupported_intent_version) === Number(row.intent_version);
}

/** Recheck current authority after a delayed failed-run projection. */
export async function reconcileBrowserLoginUnsupportedAttention(orgId: string, principalId: string, site: string): Promise<string[]> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (!validPrincipal(principalId) || !validSite(site)) return [];
    const tenantId = assertTenantId(orgId);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, tenantId, principalId);
      if (!await browserLoginMembershipActive(client, tenantId, principalId)
          || !await currentUnsupported(client, tenantId, principalId, site)) return [];
      return markAutomationBrowserReuseUnsupported({ orgId: tenantId, principalId, site });
    });
  });
}

/** Persist a conservative negative result only for the exact live private Done intent. */
export async function markBrowserLoginReuseUnsupported(orgId: string, sessionId: string, principalId: string,
  proof: BrowserLoginReuseUnsupportedProof): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (!validPrincipal(principalId) || !validProof(proof) || sessionId.length === 0 || sessionId.length > 255) return false;
    const tenantId = assertTenantId(orgId);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, tenantId, principalId);
      if (!await browserLoginMembershipActive(client, tenantId, principalId)) return false;
      const sessions = await client.query<BrowserLoginSessionRow>(`SELECT phase,revision,browser_generation,stopping_generation,
          cancellation_pending,site_login_site,site_intent_token,site_intent_version
        FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`,
      [tenantId, sessionId, principalId]);
      const session = sessions.rows[0];
      if (!session || session.phase !== "checking" || session.cancellation_pending
          || session.stopping_generation !== null || Number(session.revision) !== proof.revision
          || Number(session.browser_generation) !== proof.generation || session.site_login_site !== proof.site
          || session.site_intent_token !== proof.intentToken || Number(session.site_intent_version) !== proof.intentVersion) return false;

      const sites = await client.query<BrowserLoginSiteRow>(`SELECT confirmed_version,removal_epoch,removal_status,intent_version,
          pending_intent_token,pending_session_id,reuse_unsupported_confirmed_version,
          reuse_unsupported_removal_epoch,reuse_unsupported_intent_version
        FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
      [tenantId, principalId, proof.site]);
      const authority = sites.rows[0];
      if (!authority || authority.removal_status === "pending"
          || Number(authority.confirmed_version) !== proof.confirmedVersion
          || Number(authority.removal_epoch) !== proof.removalEpoch
          || Number(authority.intent_version) !== proof.intentVersion
          || authority.pending_intent_token !== proof.intentToken || authority.pending_session_id !== sessionId) return false;

      const updated = await client.query(`UPDATE tenant_person_browser_logins SET
          reuse_unsupported_confirmed_version=$5,
          reuse_unsupported_removal_epoch=$6,
          reuse_unsupported_intent_version=$7,
          access_problem_resolved_at=CASE
            WHEN access_problem_confirmed_version=$5 AND access_problem_removal_epoch=$6
              THEN COALESCE(access_problem_resolved_at,now()) ELSE access_problem_resolved_at END,
          updated_at=now()
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3
          AND confirmed_version=$5 AND removal_epoch=$6 AND intent_version=$7
          AND pending_intent_token=$4 AND pending_session_id=$8 AND removal_status IS DISTINCT FROM 'pending'
        RETURNING site`,
      [tenantId, principalId, proof.site, proof.intentToken, proof.confirmedVersion, proof.removalEpoch,
        proof.intentVersion, sessionId]);
      if (updated.rowCount !== 1) return false;
      // Keep the exact owner/site authority locked through this short tenant
      // metadata commit. It cannot race a newer intent or withdraw uncertainty.
      await markAutomationBrowserReuseUnsupported({ orgId: tenantId, principalId, site: proof.site });
      return true;
    });
  });
}
