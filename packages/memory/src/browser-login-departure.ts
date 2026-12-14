import { withBrowserLoginStore, browserLoginQuery, browserLoginTransaction, openBrowserLogin as open, sealBrowserLogin as seal } from "./browser-login-store";
import type { PoolClient } from "pg";
import { lockBrowserLoginOwner } from "./browser-login-authority";

interface SiteRow {
  site: string;
  confirmed_version: string | number;
  intent_version: string | number;
  removal_epoch: string | number;
}

interface SessionRow {
  session_id: string;
  sealed_copy_snapshot: string | null;
  sealed_copy_versions: string | null;
  sealed_copy_removal_epochs: string | null;
  sealed_challenge: string | null;
  site_login_site: string | null;
  startup_token: string | null;
  browser_generation: string | number | null;
  stopping_generation: string | number | null;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function openedMap(value: string | null): Record<string, unknown> | null {
  if (value === null) return {};
  try { return object(JSON.parse(open(value))); } catch { return null; }
}

function privateSite(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 253
      || /[\u0000-\u0020/\\@?#]/u.test(value)) return null;
  try {
    const parsed = new URL(`https://${value}/`);
    return parsed.hostname === value.toLowerCase() && !parsed.port && !parsed.username && !parsed.password
      ? parsed.hostname : null;
  } catch { return null; }
}

function originSite(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.hostname.toLowerCase() : null;
  } catch { return null; }
}

/**
 * Install one workspace-wide departure fence inside the accepted Clerk
 * membership transaction. Tenant fences commit while the control-plane owner
 * lock is held, before the departure is acknowledged. No provider work runs.
 * The caller must already hold the owner metadata transaction; taking the
 * owner lock again is safe and keeps this helper safe for internal use.
 */
export async function fenceBrowserLoginWorkspaceDeparture(controlClient: PoolClient, orgId: string,
  principalId: string, sourceVersion: number): Promise<boolean> {
  const prefix = "clerk:";
  if (!orgId || !principalId.startsWith(prefix) || principalId.length === prefix.length
      || !Number.isSafeInteger(sourceVersion) || sourceVersion < 0) return false;
  const clerkUserId = principalId.slice(prefix.length);

  await lockBrowserLoginOwner(controlClient, orgId, principalId);
  const membership = await controlClient.query<{ source_version: string | number; active: boolean | null }>(
    `SELECT source_version,active FROM clerk_membership_events
      WHERE tenant_id=$1 AND clerk_user_id=$2 FOR UPDATE`, [orgId, clerkUserId]);
  const event = membership.rows[0];
  if (!event || Number(event.source_version) !== sourceVersion || event.active !== false) return false;

  return withBrowserLoginStore(orgId, principalId, () => browserLoginTransaction(async client => {
    // Lock consumer rows before site authority rows, matching save, handoff, and
    // ordinary removal lock ordering. Every consumer is cancelled, including a
    // private handoff with no confirmed site copy yet.
    const consumers = await client.query<SessionRow>(`SELECT session_id,sealed_copy_snapshot,sealed_copy_versions,
        sealed_copy_removal_epochs,sealed_challenge,site_login_site,startup_token,browser_generation,stopping_generation
      FROM tenant_browser_login_sessions WHERE org_id=$1 AND principal_id=$2 ORDER BY session_id FOR UPDATE`, [orgId, principalId]);
    const initialSites = await client.query<SiteRow>(`SELECT site,confirmed_version,intent_version,removal_epoch
      FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' ORDER BY site FOR UPDATE`, [orgId, principalId]);

    const sites = new Set<string>(initialSites.rows.map(row => row.site));
    const unknownScopeSessions = new Set<string>();
    for (const consumer of consumers.rows) {
      if (consumer.site_login_site !== null) {
        const site = privateSite(consumer.site_login_site);
        if (site) sites.add(site);
        else unknownScopeSessions.add(consumer.session_id);
      }
      const snapshot = openedMap(consumer.sealed_copy_snapshot);
      if (snapshot === null) {
        unknownScopeSessions.add(consumer.session_id);
      } else {
        for (const [key, bytes] of Object.entries(snapshot)) {
          const site = privateSite(key);
          let copySite: string | null = null;
          if (typeof bytes === "string") {
            try {
              const copy = JSON.parse(bytes) as { origin?: unknown };
              copySite = originSite(copy?.origin);
            } catch { unknownScopeSessions.add(consumer.session_id); }
          } else unknownScopeSessions.add(consumer.session_id);
          if (site) sites.add(site);
          else if (copySite) sites.add(copySite);
          else unknownScopeSessions.add(consumer.session_id);
        }
      }
      if (consumer.sealed_challenge !== null) {
        try {
          const challenge = JSON.parse(open(consumer.sealed_challenge)) as { origin?: unknown };
          const site = originSite(challenge?.origin);
          if (site) sites.add(site);
          else unknownScopeSessions.add(consumer.session_id);
        } catch { unknownScopeSessions.add(consumer.session_id); }
      }
    }

    // Snapshot-only sites need their own tombstone so a delayed Done or save
    // callback cannot recreate a copy after the owner rejoins.
    for (const site of [...sites].sort()) {
      await client.query(`INSERT INTO tenant_person_browser_logins (tenant_id,principal_id,kind,site,sealed_login)
        VALUES ($1,$2,'site',$3,NULL) ON CONFLICT (tenant_id,principal_id,kind,site) DO NOTHING`, [orgId, principalId, site]);
    }
    const lockedSites = await client.query<SiteRow>(`SELECT site,confirmed_version,intent_version,removal_epoch
      FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' ORDER BY site FOR UPDATE`, [orgId, principalId]);
    const nextEpochs: Record<string, number> = {};
    for (const row of lockedSites.rows) {
      const epoch = Number(row.removal_epoch) + 1;
      nextEpochs[row.site] = epoch;
      await client.query(`UPDATE tenant_person_browser_logins SET sealed_login=NULL,confirmed_version=confirmed_version+1,
          intent_version=intent_version+1,removal_epoch=$4,removal_status='pending',removal_updated_at=now(),
          pending_intent_token=NULL,pending_session_id=NULL,access_problem_id=NULL,access_problem_origin=NULL,
          access_problem_first_failure_token=NULL,access_problem_confirmed_version=NULL,access_problem_removal_epoch=NULL,
          access_problem_created_at=NULL,access_problem_resolved_at=now(),reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=NULL,
          fresh_verified_version=NULL,fresh_verified_removal_epoch=NULL,updated_at=now()
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3`,
      [orgId, principalId, row.site, epoch]);
    }

    const snapshot = seal(JSON.stringify({}));
    const versions = seal(JSON.stringify({}));
    for (const consumer of consumers.rows) {
      const sessionEpochs = unknownScopeSessions.has(consumer.session_id)
        ? { ...nextEpochs, __unknown_scope__: true }
        : nextEpochs;
      const removalEpochs = seal(JSON.stringify(sessionEpochs));
      // Any allocation or restore admitted before this fence must settle before
      // cleanup can finish, even if no provider binding has been written yet.
      const startupToken = consumer.startup_token;
      await client.query(`UPDATE tenant_browser_login_sessions SET phase='cancelled',revision=revision+1,cancellation_pending=true,
          operation_token=NULL,operation_expires_at=NULL,startup_token=$4,selected_target=NULL,
          stopping_generation=COALESCE(browser_generation,stopping_generation),browser_generation=NULL,
          sealed_challenge=NULL,sealed_copy_snapshot=$5,sealed_copy_versions=$6,sealed_copy_removal_epochs=$7,
          site_login_site=NULL,site_intent_token=NULL,site_intent_version=NULL,
          outcome_unknown_call_id=NULL,outcome_unknown_origin=NULL
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`,
      [orgId, consumer.session_id, principalId, startupToken, snapshot, versions, removalEpochs]);
    }

    // An unreadable scope remains cancelled and pending. The workspace membership
    // row is the durable fail-closed admission marker; no guessed site is added.
    return true;
  }), controlClient);
}

/** Exact-owner private consumers retained for retries, including unknown scope. */
export async function browserLoginWorkspaceDepartureSessions(orgId: string, principalId: string): Promise<string[]> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await browserLoginQuery<{ session_id: string }>(`SELECT session_id FROM tenant_browser_login_sessions
      WHERE org_id=$1 AND principal_id=$2 AND cancellation_pending=true ORDER BY session_id`, [orgId, principalId]);
    return rows.map(row => row.session_id);
  });
}

/** Settle a cancelled consumer with no current removal epoch after exact cleanup. */
export async function completeBrowserLoginWorkspaceDepartureSessionCleanup(orgId: string,
  principalId: string, sessionId: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const rows = await client.query<{ session_id: string; sealed_copy_removal_epochs: string | null;
        site_login_site: string | null; startup_token: string | null; browser_generation: string | number | null;
        stopping_generation: string | number | null }>(`SELECT session_id,sealed_copy_removal_epochs,site_login_site,startup_token,
          browser_generation,stopping_generation FROM tenant_browser_login_sessions
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND cancellation_pending=true FOR UPDATE`,
      [orgId, sessionId, principalId]);
      const row = rows.rows[0];
      if (!row || row.startup_token !== null || row.browser_generation !== null || row.stopping_generation !== null) return false;
      const epochs = openedMap(row.sealed_copy_removal_epochs);
      if (epochs === null || Object.hasOwn(epochs, "__unknown_scope__")) return false;
      const pending = await client.query<{ site: string; removal_epoch: string | number }>(`SELECT site,removal_epoch FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND removal_status='pending'`, [orgId, principalId]);
      if (pending.rows.some(site => Number(epochs[site.site] ?? -1) === Number(site.removal_epoch)
          || row.site_login_site === site.site)) return false;
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET cancellation_pending=false
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND cancellation_pending=true
          AND startup_token IS NULL AND browser_generation IS NULL AND stopping_generation IS NULL RETURNING session_id`,
      [orgId, sessionId, principalId]);
      return updated.rowCount === 1;
    });
  });
}
