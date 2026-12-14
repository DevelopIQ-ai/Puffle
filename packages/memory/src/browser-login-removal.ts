import { withBrowserLoginStore, browserLoginQuery, browserLoginTransaction, openBrowserLogin as open, sealBrowserLogin as seal } from "./browser-login-store";
import { getTenant } from "./control-plane";
import { query as tenantQuery, withTenantDatabase } from "./db";
import { browserLoginMembershipPredicate, lockBrowserLoginOwner } from "./browser-login-authority";

export type BrowserLoginRemovalStatus = "pending" | "completed";
export interface BrowserLoginRemoval {
  readonly site: string;
  readonly status: BrowserLoginRemovalStatus;
  readonly epoch: number;
}
export interface BrowserLoginInventory {
  readonly logins: readonly { site: string }[];
  readonly removals: readonly { site: string; status: BrowserLoginRemovalStatus }[];
  readonly unsupported?: readonly { site: string }[];
}

interface LoginRow {
  site: string;
  sealed_login: string | null;
  confirmed_version: string | number;
  intent_version: string | number;
  removal_epoch: string | number;
  removal_status: BrowserLoginRemovalStatus | null;
}
interface SessionRow {
  session_id: string;
  sealed_copy_snapshot: string | null;
  sealed_copy_versions: string | null;
  sealed_copy_removal_epochs: string | null;
  sealed_challenge: string | null;
  site_login_site: string | null;
  cancellation_pending: boolean;
  startup_token: string | null;
  browser_generation: string | number | null;
  stopping_generation: string | number | null;
}
interface SavedCopy {
  format?: unknown;
  origin?: unknown;
  cookies?: unknown;
  localStorage?: unknown;
  [key: string]: unknown;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function hostname(site: string): string {
  if (site.length > 253 || /[\u0000-\u0020/\\@?#]/u.test(site)) throw new Error("Invalid website.");
  const parsed = new URL(`https://${site}/`);
  if (parsed.hostname !== site.toLowerCase() || parsed.port || parsed.username || parsed.password) throw new Error("Invalid website.");
  return parsed.hostname;
}

function copyFrom(sealed: string | null): SavedCopy | null {
  if (sealed === null) return null;
  try {
    const value = JSON.parse(open(sealed)) as SavedCopy;
    if (value?.format !== "private-saved-login-v1" || typeof value.origin !== "string" || !Array.isArray(value.cookies)) return null;
    return value;
  } catch { return null; }
}

function copyFromPlain(value: unknown): SavedCopy | null {
  if (typeof value !== "string") return null;
  try {
    const copy = JSON.parse(value) as SavedCopy;
    return copy?.format === "private-saved-login-v1" && typeof copy.origin === "string" && Array.isArray(copy.cookies) ? copy : null;
  } catch { return null; }
}

function cookieAppliesToHost(cookie: unknown, targetHost: string): boolean {
  const domain = typeof object(cookie).domain === "string" ? (object(cookie).domain as string).replace(/^\./u, "").toLowerCase() : "";
  return domain !== "" && (targetHost === domain || targetHost.endsWith(`.${domain}`));
}

function applicationAppliesToHost(copy: SavedCopy, targetHost: string): boolean {
  const origin = object(copy.oidc).applicationOrigin;
  try { return typeof origin === "string" && new URL(origin).hostname === targetHost; } catch { return true; }
}

function scrubCopy(copy: SavedCopy, targetHost: string, removeWholeSite: boolean): SavedCopy | null {
  if (removeWholeSite || applicationAppliesToHost(copy, targetHost)) return null;
  const cookies = (copy.cookies as unknown[]).filter(cookie => !cookieAppliesToHost(cookie, targetHost));
  const localStorage = Array.isArray(copy.localStorage) ? copy.localStorage : [];
  if (cookies.length === 0 && localStorage.length === 0) return null;
  return { ...copy, cookies };
}

function decodeMap(value: string | null): Record<string, unknown> {
  if (value === null) return {};
  try { return object(JSON.parse(open(value))); } catch { return {}; }
}

function decodeMapMaybe(value: string | null): Record<string, unknown> | null {
  if (value === null) return {};
  try { return object(JSON.parse(open(value))); } catch { return null; }
}

/**
 * Installs the removal fence before any provider cleanup starts. It also strips
 * cookies scoped to a parent domain from sibling-site copies and snapshots,
 * because a cookie stored while visiting one host may authenticate another.
 * The removal epoch is separate from ordinary saves, so concurrent saves do
 * not invalidate a still-live browser unless the owner removed its access.
 */
export async function startBrowserLoginRemoval(orgId: string, principalId: string, site: string): Promise<BrowserLoginRemoval[]> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const targetHost = hostname(site);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      // Lock snapshots before authority rows. Save and handoff paths take these
      // locks in the same order, which makes a racing callback either finish
      // before the removal fence or lose its epoch check after it.
      const sessions = await client.query<SessionRow>(`SELECT session_id,sealed_copy_snapshot,sealed_copy_versions,
          sealed_copy_removal_epochs,sealed_challenge,site_login_site,startup_token,browser_generation,stopping_generation
        FROM tenant_browser_login_sessions WHERE org_id=$1 AND principal_id=$2 ORDER BY session_id FOR UPDATE`, [orgId, principalId]);
      const snapshotGrantSites = new Set<string>([targetHost]);
      const unknownSnapshotSessions = new Set<string>();
      for (const session of sessions.rows) {
        const snapshot = decodeMapMaybe(session.sealed_copy_snapshot);
        if (snapshot === null) { unknownSnapshotSessions.add(session.session_id); continue; }
        for (const [snapshotSite, value] of Object.entries(snapshot)) {
          const copy = copyFromPlain(value);
          if (copy && (snapshotSite.toLowerCase() === targetHost
              || applicationAppliesToHost(copy, targetHost)
              || (copy.cookies as unknown[]).some(cookie => cookieAppliesToHost(cookie, targetHost)))) {
            snapshotGrantSites.add(hostname(snapshotSite));
          } else if (!copy) {
            unknownSnapshotSessions.add(session.session_id);
            try { snapshotGrantSites.add(hostname(snapshotSite)); } catch { /* retained as unknown scope */ }
          }
        }
      }
      for (const grantSite of [...snapshotGrantSites].sort()) {
        await client.query(`INSERT INTO tenant_person_browser_logins (tenant_id,principal_id,kind,site,sealed_login)
          SELECT $1::text,$2,'site',$3,NULL WHERE ${browserLoginMembershipPredicate(1, 2)}
          ON CONFLICT (tenant_id,principal_id,kind,site) DO NOTHING`, [orgId, principalId, grantSite]);
      }
      const rows = await client.query<LoginRow>(`SELECT site,sealed_login,confirmed_version,intent_version,removal_epoch,removal_status
        FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' ORDER BY site FOR UPDATE`, [orgId, principalId]);
      if (!rows.rows.some(row => row.site === targetHost)) throw new Error("Saved login ownership could not be verified.");
      const requested = rows.rows.find(row => row.site === targetHost)!;
      // Repeated clicks on a pending removal retry the same epoch. They must not
      // revoke a fresh, unrelated session started while cleanup is pending.
      if (requested.removal_status === "pending") {
        return rows.rows.flatMap(row => row.removal_status === "pending"
          ? [{ site: row.site, status: "pending" as const, epoch: Number(row.removal_epoch) }] : []);
      }
      const changed: Array<{ site: string; epoch: number; login: string | null; version: number }> = [];
      for (const row of rows.rows) {
        const copy = copyFrom(row.sealed_login);
        const targetSite = row.site.toLowerCase() === targetHost;
        if (!targetSite && !snapshotGrantSites.has(row.site)
            && (!copy || (!applicationAppliesToHost(copy, targetHost)
              && !(copy.cookies as unknown[]).some(cookie => cookieAppliesToHost(cookie, targetHost))))) continue;
        const nextCopy = copy ? scrubCopy(copy, targetHost, targetSite) : null;
        const nextLogin = nextCopy === null ? null : JSON.stringify(nextCopy);
        const epoch = Number(row.removal_epoch) + 1;
        const version = Number(row.confirmed_version) + 1;
        await client.query(`UPDATE tenant_person_browser_logins SET sealed_login=$4,confirmed_version=$5,intent_version=intent_version+1,
            removal_epoch=$6,removal_status='pending',removal_updated_at=now(),pending_intent_token=NULL,pending_session_id=NULL,
            reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=NULL,fresh_verified_version=NULL,fresh_verified_removal_epoch=NULL,
            access_problem_id=NULL,access_problem_origin=NULL,access_problem_first_failure_token=NULL,
            access_problem_created_at=NULL,access_problem_resolved_at=now(),updated_at=now()
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3`,
        [orgId, principalId, row.site, nextLogin === null ? null : seal(nextLogin), version, epoch]);
        changed.push({ site: row.site, epoch, login: nextLogin, version });
      }
      // Even when no saved copy existed, the requested site gets a tombstone and
      // an epoch so an old, delayed sign-in completion cannot write through it.
      if (!changed.some(entry => entry.site === targetHost)) {
        const row = rows.rows.find(entry => entry.site === targetHost);
        const epoch = Number(row?.removal_epoch ?? 0) + 1;
        const version = Number(row?.confirmed_version ?? 0) + 1;
        await client.query(`UPDATE tenant_person_browser_logins SET sealed_login=NULL,confirmed_version=$4,intent_version=intent_version+1,
            removal_epoch=$5,removal_status='pending',removal_updated_at=now(),pending_intent_token=NULL,pending_session_id=NULL,
            reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=NULL,fresh_verified_version=NULL,fresh_verified_removal_epoch=NULL,
            access_problem_id=NULL,access_problem_origin=NULL,access_problem_first_failure_token=NULL,
            access_problem_created_at=NULL,access_problem_resolved_at=now(),updated_at=now()
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3`, [orgId, principalId, targetHost, version, epoch]);
        changed.push({ site: targetHost, epoch, login: null, version });
      }

      const bySite = new Map(changed.map(entry => [entry.site, entry]));
      for (const session of sessions.rows) {
        const snapshot = decodeMap(session.sealed_copy_snapshot) as Record<string, string>;
        const versions = decodeMap(session.sealed_copy_versions) as Record<string, number>;
        const epochs = decodeMap(session.sealed_copy_removal_epochs) as Record<string, number>;
        let affected = unknownSnapshotSessions.has(session.session_id) || session.site_login_site === targetHost;
        if (session.sealed_challenge !== null) {
          try {
            const challenge = JSON.parse(open(session.sealed_challenge) as string);
            affected ||= new URL(challenge.origin).hostname === targetHost || applicationAppliesToHost(challenge, targetHost);
          } catch { /* malformed legacy challenge cannot grant saved access */ }
        }
        // Session snapshots can lag the central row after an older save race.
        // Scrub their own cookie payload too, even when the current authority row
        // no longer contains the credential that the live browser once held.
        for (const [snapshotSite, value] of Object.entries(snapshot)) {
          const copy = copyFromPlain(value);
          if (!copy) {
            affected = true;
            delete snapshot[snapshotSite];
            delete versions[snapshotSite];
            epochs[targetHost] = bySite.get(targetHost)?.epoch ?? 0;
            continue;
          }
          if (snapshotSite !== targetHost && !applicationAppliesToHost(copy, targetHost)
            && !(copy.cookies as unknown[]).some(cookie => cookieAppliesToHost(cookie, targetHost))) continue;
          affected = true;
          const authority = bySite.get(snapshotSite);
          const nextCopy = scrubCopy(copy, targetHost, snapshotSite === targetHost);
          if (nextCopy === null) { delete snapshot[snapshotSite]; delete versions[snapshotSite]; }
          else { snapshot[snapshotSite] = JSON.stringify(nextCopy); if (authority) versions[snapshotSite] = authority.version; }
          epochs[snapshotSite] = authority?.epoch ?? Number(epochs[snapshotSite] ?? 0) + 1;
        }
        for (const [changedSite, authority] of bySite) {
          // Rows changed above already carry their filtered copy. The session
          // snapshot was scrubbed from its own bytes in the preceding pass.
          epochs[changedSite] = authority.epoch;
        }
        if (!affected) continue;
        // Fence every old private browser and its callbacks. The task stop is
        // requested by the runtime coordinator after this transaction commits.
        await client.query(`UPDATE tenant_browser_login_sessions SET phase='cancelled',revision=revision+1,cancellation_pending=true,
            operation_token=NULL,operation_expires_at=NULL,startup_token=CASE WHEN session_id LIKE 'browser-login-check:%'
              OR startup_token LIKE 'copy-restore:%' THEN startup_token ELSE NULL END,selected_target=NULL,browser_generation=NULL,
            stopping_generation=COALESCE(browser_generation,stopping_generation),site_login_site=NULL,site_intent_token=NULL,
            site_intent_version=NULL,sealed_copy_snapshot=$4,sealed_copy_versions=$5,sealed_copy_removal_epochs=$6
          WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`,
        [orgId, session.session_id, principalId, seal(JSON.stringify(snapshot)), seal(JSON.stringify(versions)), seal(JSON.stringify(epochs))]);
      }
      return changed.map(({ site: changedSite, epoch }) => ({ site: changedSite, status: "pending" as const, epoch }));
    });
  });
}

export async function browserLoginRemovalStatus(orgId: string, principalId: string): Promise<BrowserLoginRemoval[]> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await browserLoginQuery<{ site: string; removal_status: BrowserLoginRemovalStatus | null; removal_epoch: string | number }>(
      `SELECT site,removal_status,removal_epoch FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND removal_status IS NOT NULL ORDER BY site`, [orgId, principalId]);
    return rows.flatMap(row => row.removal_status === null ? [] : [{ site: row.site, status: row.removal_status, epoch: Number(row.removal_epoch) }]);
  });
}

/** Sessions fenced by a removal, retained for retries after their browser row stops. */
export async function browserLoginRemovalSessions(orgId: string, principalId: string): Promise<string[]> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const [pending, sessions] = await Promise.all([
      browserLoginRemovalStatus(orgId, principalId),
      browserLoginQuery<SessionRow>(`SELECT session_id,sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs,
        sealed_challenge,site_login_site,startup_token,browser_generation,stopping_generation FROM tenant_browser_login_sessions
        WHERE org_id=$1 AND principal_id=$2 ORDER BY session_id`, [orgId, principalId])
    ]);
    const epochs = new Map(pending.filter(item => item.status === "pending").map(item => [item.site, item.epoch]));
    return sessions.flatMap(session => {
      if (session.site_login_site !== null && epochs.has(session.site_login_site)) return [session.session_id];
      const captured = decodeMap(session.sealed_copy_removal_epochs) as Record<string, number>;
      return Object.entries(captured).some(([site, epoch]) => epochs.get(site) === epoch) ? [session.session_id] : [];
    });
  });
}

/** Releases only a session fenced by a current removal after runtime/provider cleanup was confirmed. */
export async function confirmBrowserLoginRemovalSessionCleanup(orgId: string, principalId: string, sessionId: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const sessions = await client.query<SessionRow>(`SELECT session_id,sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs,
          sealed_challenge,site_login_site,cancellation_pending,startup_token,browser_generation,stopping_generation FROM tenant_browser_login_sessions
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND cancellation_pending=true FOR UPDATE`, [orgId, sessionId, principalId]);
      const session = sessions.rows[0];
      if (!session || session.stopping_generation !== null || session.startup_token !== null) return false;
      const captured = decodeMap(session.sealed_copy_removal_epochs) as Record<string, number>;
      if (Object.hasOwn(captured, "__unknown_scope__")) return false;
      const pending = await client.query<{ site: string; removal_epoch: string | number }>(`SELECT site,removal_epoch FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND removal_status='pending'`, [orgId, principalId]);
      const matches = pending.rows.some(row => Number(captured[row.site] ?? -1) === Number(row.removal_epoch)
        || session.site_login_site === row.site);
      if (!matches) return false;
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET cancellation_pending=false,
          startup_token=CASE WHEN session_id LIKE 'browser-login-check:%' THEN NULL ELSE startup_token END
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND cancellation_pending=true AND stopping_generation IS NULL RETURNING session_id`,
      [orgId, sessionId, principalId]);
      return updated.rowCount === 1;
    });
  });
}

export async function browserLoginInventory(orgId: string, principalId: string): Promise<BrowserLoginInventory> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await browserLoginQuery<{ site: string; sealed_login: string | null; removal_status: BrowserLoginRemovalStatus | null; unsupported: boolean }>(
      `SELECT site,sealed_login,removal_status,
          (reuse_unsupported_confirmed_version=confirmed_version
            AND reuse_unsupported_removal_epoch=removal_epoch
            AND reuse_unsupported_intent_version=intent_version
            AND removal_status IS DISTINCT FROM 'pending'
            AND ${browserLoginMembershipPredicate(1, 2)}) IS TRUE AS unsupported FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' ORDER BY site`, [orgId, principalId]);
    return {
      logins: rows.flatMap(row => row.sealed_login === null ? [] : [{ site: row.site }]),
      removals: rows.flatMap(row => row.removal_status === null ? [] : [{ site: row.site, status: row.removal_status }]),
      ...(rows.some(row => row.unsupported) ? { unsupported: rows.filter(row => row.unsupported).map(row => ({ site: row.site })) } : {})
    };
  });
}

/**
 * Whether ordinary browser work may touch this host. A completed removal with
 * no freshly confirmed saved copy remains blocked so a sibling-site SSO cookie
 * or local-storage flow cannot silently reacquire the removed access.
 */
export async function browserLoginSiteAdmission(orgId: string, principalId: string, site: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const host = hostname(site);
    const rows = await browserLoginQuery<{ sealed_login: string | null; removal_status: BrowserLoginRemovalStatus | null }>(
      `SELECT sealed_login,removal_status FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3`, [orgId, principalId, host]);
    const row = rows[0];
    if (!row) return true;
    if (row.removal_status === "pending") return false;
    return row.removal_status !== "completed" || row.sealed_login !== null;
  });
}

export async function completeBrowserLoginRemoval(orgId: string, principalId: string, site: string, epoch: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const affectedSessionIds = await browserLoginRemovalSessions(orgId, principalId);
    if (affectedSessionIds.length > 0) {
      const tenant = await getTenant(orgId);
      if (!tenant) return false;
      const live = await withTenantDatabase(tenant.postgresUrl, () => tenantQuery<{ session_id: string }>(`SELECT session_id FROM cloud_browsers
        WHERE org_id=$1 AND session_id=ANY($2::text[]) AND status<>'stopped' LIMIT 1`, [orgId, affectedSessionIds]));
      if (live.length > 0) return false;
    }
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const pending = await client.query<{ site: string; removal_epoch: string | number }>(`SELECT site,removal_epoch FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND removal_status='pending'`, [orgId, principalId]);
      if (!pending.rows.some(row => row.site === hostname(site) && Number(row.removal_epoch) === epoch)) return false;
      // If any sealed login cannot be opened, its host/cookie scope is unknown.
      // Do not claim that removal cleared it: keep the durable tombstone pending
      // so a repair or later retry can resolve the uncertain authority first.
      const savedCopies = await client.query<{ site: string; sealed_login: string | null }>(`SELECT site,sealed_login FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND sealed_login IS NOT NULL`, [orgId, principalId]);
      if (savedCopies.rows.some(row => copyFrom(row.sealed_login) === null)) return false;
      const pendingEpochs = new Map(pending.rows.map(row => [row.site, Number(row.removal_epoch)]));
      const sessions = await client.query<SessionRow>(`SELECT session_id,sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs,
          sealed_challenge,site_login_site,cancellation_pending,startup_token,browser_generation,stopping_generation FROM tenant_browser_login_sessions
        WHERE org_id=$1 AND principal_id=$2 AND (cancellation_pending=true OR stopping_generation IS NOT NULL OR startup_token IS NOT NULL) FOR UPDATE`, [orgId, principalId]);
      if (sessions.rows.some(session => {
        const captured = decodeMap(session.sealed_copy_removal_epochs) as Record<string, number>;
        const affected = Object.entries(captured).some(([capturedSite, capturedEpoch]) => pendingEpochs.get(capturedSite) === capturedEpoch)
          || (session.site_login_site !== null && pendingEpochs.has(session.site_login_site));
        return affected && (session.cancellation_pending || session.startup_token !== null || session.stopping_generation !== null);
      })) return false;
      const rows = await client.query(`UPDATE tenant_person_browser_logins SET removal_status='completed',removal_updated_at=now(),updated_at=now()
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND removal_epoch=$4 AND removal_status='pending' RETURNING site`,
      [orgId, principalId, hostname(site), epoch]);
      if (rows.rowCount !== 1) return false;
      // Temporary verification consumers remain durable through any provider
      // stop failure. Once the affected bindings were confirmed stopped and the
      // control-plane fences settled above, their epoch records can be removed.
      const temporary = await client.query<SessionRow & { cancellation_pending: boolean }>(`SELECT session_id,sealed_copy_snapshot,sealed_copy_versions,
          sealed_copy_removal_epochs,sealed_challenge,site_login_site,startup_token,browser_generation,stopping_generation,cancellation_pending
        FROM tenant_browser_login_sessions WHERE org_id=$1 AND principal_id=$2 AND session_id LIKE 'browser-login-check:%' FOR UPDATE`,
      [orgId, principalId]);
      for (const consumer of temporary.rows) {
        const captured = decodeMap(consumer.sealed_copy_removal_epochs) as Record<string, number>;
        const affected = Object.entries(captured).some(([capturedSite, capturedEpoch]) => pendingEpochs.get(capturedSite) === Number(capturedEpoch));
        if (!affected || consumer.cancellation_pending || consumer.startup_token !== null
            || consumer.stopping_generation !== null || consumer.browser_generation !== null) continue;
        await client.query(`DELETE FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`,
          [orgId, consumer.session_id, principalId]);
      }
      return true;
    });
  });
}
