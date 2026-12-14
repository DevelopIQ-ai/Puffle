import { withBrowserLoginStore, withBrowserLoginStatusStore, browserLoginQuery as query, browserLoginTransaction, openBrowserLogin as open, sealBrowserLogin as seal } from "./browser-login-store";
import { randomUUID } from "node:crypto";
import { getTenant } from "./control-plane";
import { lockBrowserLoginOwner, loginGrantsRemovedSite, browserLoginMembershipActive, browserLoginMembershipPredicate } from "./browser-login-authority";
import { query as tenantQuery, withTenantDatabase } from "./db";

export type BrowserLoginPhase = "available" | "private" | "verifying" | "checking" | "ready" | "not_saved" | "cancelled" | "account_required";
export interface BrowserLoginSession {
  phase: BrowserLoginPhase;
  revision: number;
  resumeRevision?: number;
  challenge: string | null;
  cancellationPending: boolean;
  browserGeneration: number | null;
  stoppingGeneration: number | null;
  selectedTarget: string | null;
  startupToken: string | null;
  operationPending?: boolean;
  savedCopySnapshot: Record<string, string>;
  savedCopyVersions: Record<string, number>;
  savedCopyRemovalEpochs: Record<string, number>;
  siteLoginSite: string | null;
  siteIntentToken: string | null;
  siteIntentVersion: number | null;
}
interface Row {
  phase: BrowserLoginPhase;
  revision: string | number;
  resume_revision: string | number | null;
  sealed_challenge: string | null;
  cancellation_pending: boolean;
  browser_generation: string | number | null;
  stopping_generation: string | number | null;
  selected_target: string | null;
  startup_token: string | null;
  sealed_copy_snapshot: string | null;
  sealed_copy_versions: string | null;
  sealed_copy_removal_epochs: string | null;
  site_login_site: string | null;
  site_intent_token: string | null;
  site_intent_version: string | number | null;
  operation_pending: boolean;
}

const parseJson = <T>(value: string | null, fallback: T): T => value === null ? fallback : JSON.parse(open(value));

export interface BrowserLoginCopyConsumerSnapshot {
  readonly snapshot: Record<string, string>;
  readonly versions: Record<string, number>;
  readonly removalEpochs: Record<string, number>;
  readonly rejectedSites: string[];
}

export type BrowserLoginCopyConsumerOptions =
  | { readonly kind: "restore"; readonly generation: number; readonly operationToken: string; readonly restoring: boolean }
  | { readonly kind: "handoff"; readonly sourceSessionId: string; readonly site: string; readonly intentToken: string;
      readonly intentVersion: number; readonly removalEpoch: number; readonly confirmedVersion: number;
      readonly expectedLogin: string | null; readonly candidateLogin: string };
export type BrowserLoginHandoffConsumerProof = Extract<BrowserLoginCopyConsumerOptions, { kind: "handoff" }>;

const TEMPORARY_CONSUMER_PREFIX = "browser-login-check:";

/**
 * The chat that holds this person's open sign-in for a website, the intent it
 * holds, and how long that intent has stood, or null when none is open.
 */
export async function pendingPrivateLoginSession(orgId: string, principalId: string, site: string):
  Promise<{ sessionId: string; intentToken: string; idleMs: number } | null> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const row = (await query<{ pending_session_id: string | null; pending_intent_token: string | null; idle_ms: string | number }>(
      `SELECT pending_session_id, pending_intent_token, extract(epoch FROM now() - updated_at) * 1000 AS idle_ms
         FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND pending_intent_token IS NOT NULL`, [orgId, principalId, site]))[0];
    return row?.pending_session_id && row.pending_intent_token
      ? { sessionId: row.pending_session_id, intentToken: row.pending_intent_token, idleMs: Number(row.idle_ms) } : null;
  });
}

export async function browserLoginSession(orgId: string, sessionId: string, principalId: string): Promise<BrowserLoginSession | null> {
  return withBrowserLoginStatusStore(orgId, principalId, async () => {
    const row = (await query<Row>(`SELECT phase, revision, resume_revision, sealed_challenge, cancellation_pending, browser_generation, selected_target,
        startup_token, sealed_copy_snapshot, sealed_copy_versions, sealed_copy_removal_epochs, site_login_site, site_intent_token, site_intent_version, stopping_generation,
        (operation_token IS NOT NULL AND operation_expires_at>now()) AS operation_pending
      FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`, [orgId, sessionId, principalId]))[0];
    return row ? { phase: row.phase, revision: Number(row.revision),
      ...(row.resume_revision === null ? {} : { resumeRevision: Number(row.resume_revision) }),
      challenge: row.sealed_challenge === null ? null : open(row.sealed_challenge),
      cancellationPending: row.cancellation_pending, browserGeneration: row.browser_generation === null ? null : Number(row.browser_generation),
      stoppingGeneration: row.stopping_generation === null ? null : Number(row.stopping_generation),
      selectedTarget: row.selected_target, startupToken: row.startup_token,
      operationPending: row.operation_pending,
      savedCopySnapshot: parseJson(row.sealed_copy_snapshot, {}), savedCopyVersions: parseJson(row.sealed_copy_versions, {}),
      savedCopyRemovalEpochs: parseJson(row.sealed_copy_removal_epochs, {}),
      siteLoginSite: row.site_login_site, siteIntentToken: row.site_intent_token,
      siteIntentVersion: row.site_intent_version === null ? null : Number(row.site_intent_version) } : null;
  });
}

/** Find an owner-confirmed account when an unattended run reached a sign-in
 * wall before naming one. The selected account still needs a fresh page check. */
export async function verifiedBrowserLoginSessionForOrigin(orgId: string, principalId: string, origin: string): Promise<string | null> {
  const website = new URL(origin);
  if (website.protocol !== "https:" || website.origin !== origin) return null;
  return withBrowserLoginStore(orgId, principalId, async () => {
    const candidates = await query<{ session_id: string; sealed_challenge: string }>(`SELECT session_id,sealed_challenge
      FROM tenant_browser_login_sessions WHERE org_id=$1 AND principal_id=$2 AND phase='ready'
        AND resume_revision IS NOT NULL AND NOT cancellation_pending AND stopping_generation IS NULL AND sealed_challenge IS NOT NULL
        AND ${browserLoginMembershipPredicate(1, 2)} ORDER BY session_id DESC LIMIT 33`, [orgId, principalId]);
    if (candidates.length > 32) return null;
    let selected: { sessionId: string; account: string } | null = null;
    for (const row of candidates) {
      try {
        const expected = JSON.parse(open(row.sealed_challenge)) as { account?: unknown; origin?: string; oidc?: { applicationOrigin?: string } };
        if (typeof expected.account === "string" && expected.account.trim()
          && (expected.origin === origin || expected.oidc?.applicationOrigin === origin)) {
          const account = expected.account.trim().toLowerCase();
          if (selected && selected.account !== account) return null;
          selected ??= { sessionId: row.session_id, account };
        }
      } catch { /* An unreadable historical account cannot authorize recovery. */ }
    }
    return selected?.sessionId ?? null;
  });
}

export async function setBrowserLoginCopySnapshot(orgId: string, sessionId: string, principalId: string, generation: number,
  snapshot: Record<string, string>, versions: Record<string, number>, operationToken?: string,
  removalEpochs?: Record<string, number>): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (operationToken === undefined || removalEpochs === undefined) return false;
    const registered = await registerBrowserLoginCopyConsumer(orgId, sessionId, principalId, snapshot, versions, removalEpochs,
      { kind: "restore", generation, operationToken, restoring: false });
    // The admitted subset is retained, but callers must not mistake a partial restore for success.
    return registered !== null && registered.rejectedSites.length === 0;
  });
}

/** Validate and register every copy before any provider restore transport. The
 * returned maps contain only rows that still match the central confirmed
 * version and removal epoch; one stale origin does not reject unrelated ones. */
export async function registerBrowserLoginCopyConsumer(orgId: string, consumerSessionId: string, principalId: string,
  snapshot: Record<string, string>, versions: Record<string, number>, removalEpochs: Record<string, number>,
  options: BrowserLoginCopyConsumerOptions): Promise<BrowserLoginCopyConsumerSnapshot | null> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (!await browserLoginMembershipActive(client, orgId, principalId)) return null;
      if (options.kind === "handoff") {
        if (!consumerSessionId.startsWith(TEMPORARY_CONSUMER_PREFIX)) return null;
        const sourceRows = await client.query<{ phase: BrowserLoginPhase; cancellation_pending: boolean; site_login_site: string | null;
          site_intent_token: string | null; site_intent_version: string | number | null; sealed_copy_removal_epochs: string | null }>(
        `SELECT phase,cancellation_pending,site_login_site,site_intent_token,site_intent_version,sealed_copy_removal_epochs
          FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`,
        [orgId, options.sourceSessionId, principalId]);
        const source = sourceRows.rows[0];
        const sourceEpochs = parseJson(source?.sealed_copy_removal_epochs ?? null, {} as Record<string, number>);
        if (!source || !["private", "checking"].includes(source.phase) || source.cancellation_pending
            || source.site_login_site !== options.site || source.site_intent_token !== options.intentToken
            || Number(source.site_intent_version) !== options.intentVersion
            || Number(sourceEpochs[options.site] ?? 0) !== options.removalEpoch) return null;
        const rows = await client.query<{ sealed_login: string | null; confirmed_version: string | number; intent_version: string | number;
          pending_intent_token: string | null; pending_session_id: string | null; removal_epoch: string | number;
          removal_status: "pending" | "completed" | null }>(`SELECT sealed_login,confirmed_version,intent_version,pending_intent_token,
            pending_session_id,removal_epoch,removal_status FROM tenant_person_browser_logins
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [orgId, principalId, options.site]);
        const row = rows.rows[0];
        const current = row?.sealed_login === null || row?.sealed_login === undefined ? null : open(row.sealed_login);
        if (!row || row.removal_status === "pending" || Number(row.removal_epoch) !== options.removalEpoch
            || Number(row.confirmed_version) !== options.confirmedVersion || current !== options.expectedLogin
            || row.pending_intent_token !== options.intentToken || row.pending_session_id !== options.sourceSessionId
            || Number(row.intent_version) !== options.intentVersion
            || await loginGrantsRemovedSite(client, orgId, principalId, options.candidateLogin, options.site)) return null;
        const tempSnapshot = { [options.site]: options.candidateLogin };
        const tempVersions = { [options.site]: options.confirmedVersion };
        const tempEpochs = { [options.site]: options.removalEpoch };
        const inserted = await client.query(`INSERT INTO tenant_browser_login_sessions
          (org_id,session_id,principal_id,phase,startup_token,sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs)
          VALUES ($1,$2,$3,'private','temporary-consumer',$4,$5,$6) ON CONFLICT DO NOTHING RETURNING session_id`,
        [orgId, consumerSessionId, principalId, seal(JSON.stringify(tempSnapshot)), seal(JSON.stringify(tempVersions)), seal(JSON.stringify(tempEpochs))]);
        if (inserted.rowCount !== 1) return null;
        return { snapshot: tempSnapshot, versions: tempVersions, removalEpochs: tempEpochs, rejectedSites: [] };
      }

      if (options.restoring && options.operationToken.length === 0) return null;
      const restoreMarker = `copy-restore:${options.generation}:${options.operationToken}`;
      const sessions = await client.query<{ phase: BrowserLoginPhase; browser_generation: string | number | null; operation_token: string | null;
        operation_expires_at: Date | null; cancellation_pending: boolean; startup_token: string | null }>(`SELECT phase,browser_generation,operation_token,operation_expires_at,cancellation_pending,startup_token
        FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`,
      [orgId, consumerSessionId, principalId]);
      const session = sessions.rows[0];
      if (!session || session.cancellation_pending || Number(session.browser_generation) !== options.generation
          || session.operation_token !== options.operationToken || !session.operation_expires_at || session.operation_expires_at <= new Date()
          || !["available", "ready", "not_saved"].includes(session.phase)
          || (options.restoring ? session.startup_token !== null
            : session.startup_token !== null && session.startup_token !== restoreMarker)) return null;

      const nextSnapshot: Record<string, string> = {};
      const nextVersions: Record<string, number> = {};
      const nextEpochs: Record<string, number> = {};
      const rejectedSites: string[] = [];
      for (const site of Object.keys(snapshot).sort()) {
        const rows = await client.query<{ sealed_login: string | null; confirmed_version: string | number; removal_epoch: string | number;
          removal_status: "pending" | "completed" | null }>(`SELECT sealed_login,confirmed_version,removal_epoch,removal_status
          FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
        [orgId, principalId, site]);
        const row = rows.rows[0];
        if (!row || row.sealed_login === null || row.removal_status === "pending"
            || Number(row.confirmed_version) !== Number(versions[site] ?? -1)
            || Number(row.removal_epoch) !== Number(removalEpochs[site] ?? -1)
            || open(row.sealed_login) !== snapshot[site]
            || await loginGrantsRemovedSite(client, orgId, principalId, snapshot[site]!)) {
          rejectedSites.push(site);
          continue;
        }
        nextSnapshot[site] = snapshot[site]!;
        nextVersions[site] = Number(row.confirmed_version);
        nextEpochs[site] = Number(row.removal_epoch);
      }
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET sealed_copy_snapshot=$5,sealed_copy_versions=$6,sealed_copy_removal_epochs=$7,
        startup_token=CASE WHEN $9::boolean THEN $10 ELSE startup_token END
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND browser_generation=$4 AND operation_token=$8
          AND operation_expires_at>now() AND cancellation_pending=false
          AND (startup_token IS NULL OR startup_token=$10) RETURNING session_id`,
      [orgId, consumerSessionId, principalId, options.generation, seal(JSON.stringify(nextSnapshot)), seal(JSON.stringify(nextVersions)),
        seal(JSON.stringify(nextEpochs)), options.operationToken, options.restoring, restoreMarker]);
      if (updated.rowCount !== 1) return null;
      return { snapshot: nextSnapshot, versions: nextVersions, removalEpochs: nextEpochs, rejectedSites };
    });
  });
}

/** Settle temporary startup and authorize candidate installation only while
 * the exact source handoff, candidate snapshot, and site epoch remain current. */
export async function finishBrowserLoginTemporaryConsumerStartup(orgId: string, sessionId: string, principalId: string,
  proof: BrowserLoginHandoffConsumerProof, expectedGeneration: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (!sessionId.startsWith(TEMPORARY_CONSUMER_PREFIX)) return false;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const admitted = await browserLoginTemporaryConsumerProofCurrent(client, orgId, sessionId, principalId, proof,
        "temporary-consumer", expectedGeneration);
      const restoreMarker = temporaryRestoreMarker(expectedGeneration, proof);
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET startup_token=$4
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND startup_token='temporary-consumer' RETURNING session_id`,
      [orgId, sessionId, principalId, admitted ? restoreMarker : null]);
      return admitted && updated.rowCount === 1;
    });
  });
}

/** Revalidate a restore step immediately before and after each credential or
 * account-bearing CDP request. This transaction never spans provider I/O. */
export async function browserLoginTemporaryConsumerRestoreAdmitted(orgId: string, sessionId: string, principalId: string,
  proof: BrowserLoginHandoffConsumerProof, expectedGeneration: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (!sessionId.startsWith(TEMPORARY_CONSUMER_PREFIX)) return false;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      return browserLoginTemporaryConsumerProofCurrent(client, orgId, sessionId, principalId, proof,
        temporaryRestoreMarker(expectedGeneration, proof), expectedGeneration);
    });
  });
}

/** Clear the durable in-flight restore fence after its provider attempt settles.
 * Removal may already have revoked the proof, so cleanup keys on the exact
 * registered consumer snapshot rather than requiring current admission. */
export async function finishBrowserLoginTemporaryConsumerRestore(orgId: string, sessionId: string, principalId: string,
  proof: BrowserLoginHandoffConsumerProof, expectedGeneration: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (!sessionId.startsWith(TEMPORARY_CONSUMER_PREFIX)) return false;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      return (await client.query(`UPDATE tenant_browser_login_sessions SET startup_token=NULL
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND startup_token=$4 RETURNING session_id`,
      [orgId, sessionId, principalId, temporaryRestoreMarker(expectedGeneration, proof)])).rowCount === 1;
    });
  });
}

function temporaryRestoreMarker(generation: number, proof: BrowserLoginHandoffConsumerProof): string {
  return `temporary-restore:${generation}:${proof.intentToken}`;
}

/** Release the ordinary saved-copy restore fence after every CDP attempt settles. */
export async function finishBrowserLoginCopyConsumerRestore(orgId: string, sessionId: string, principalId: string,
  generation: number, operationToken: string, outcome: "complete" | "discard" | "failed" = "complete"): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const marker = `copy-restore:${generation}:${operationToken}`;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const row = await client.query(`UPDATE tenant_browser_login_sessions SET
        startup_token=CASE WHEN $5='failed' THEN replace($4,'copy-restore:','copy-restore-failed:') ELSE NULL END,
        selected_target=CASE WHEN $5!='complete' THEN NULL ELSE selected_target END,
        sealed_copy_snapshot=CASE WHEN $5!='complete' THEN NULL ELSE sealed_copy_snapshot END,
        sealed_copy_versions=CASE WHEN $5!='complete' THEN NULL ELSE sealed_copy_versions END
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND startup_token=$4 RETURNING session_id`,
      [orgId, sessionId, principalId, marker, outcome]);
      return row.rowCount === 1;
    });
  });
}

async function browserLoginTemporaryConsumerProofCurrent(client: import("pg").PoolClient, orgId: string, sessionId: string,
  principalId: string, proof: BrowserLoginHandoffConsumerProof, expectedStartupToken: string,
  expectedGeneration: number): Promise<boolean> {
  if (!await browserLoginMembershipActive(client, orgId, principalId)) return false;
  const sourceRows = await client.query<{ phase: BrowserLoginPhase; cancellation_pending: boolean; site_login_site: string | null;
    site_intent_token: string | null; site_intent_version: string | number | null; sealed_copy_removal_epochs: string | null }>(
  `SELECT phase,cancellation_pending,site_login_site,site_intent_token,site_intent_version,sealed_copy_removal_epochs
    FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`,
  [orgId, proof.sourceSessionId, principalId]);
  const source = sourceRows.rows[0];
  const sourceEpochs = parseJson(source?.sealed_copy_removal_epochs ?? null, {} as Record<string, number>);
  const authorityRows = await client.query<{ sealed_login: string | null; confirmed_version: string | number; intent_version: string | number;
    pending_intent_token: string | null; pending_session_id: string | null; removal_epoch: string | number;
    removal_status: "pending" | "completed" | null }>(`SELECT sealed_login,confirmed_version,intent_version,pending_intent_token,
      pending_session_id,removal_epoch,removal_status FROM tenant_person_browser_logins
    WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [orgId, principalId, proof.site]);
  const authority = authorityRows.rows[0];
  const consumerRows = await client.query<{ phase: BrowserLoginPhase; cancellation_pending: boolean; startup_token: string | null;
    browser_generation: string | number | null; stopping_generation: string | number | null;
    sealed_copy_snapshot: string | null; sealed_copy_versions: string | null; sealed_copy_removal_epochs: string | null }>(
  `SELECT phase,cancellation_pending,startup_token,browser_generation,stopping_generation,sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs
    FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`, [orgId, sessionId, principalId]);
  const consumer = consumerRows.rows[0];
  const snapshot = parseJson(consumer?.sealed_copy_snapshot ?? null, {} as Record<string, string>);
  const versions = parseJson(consumer?.sealed_copy_versions ?? null, {} as Record<string, number>);
  const epochs = parseJson(consumer?.sealed_copy_removal_epochs ?? null, {} as Record<string, number>);
  const currentLogin = authority?.sealed_login === null || authority?.sealed_login === undefined ? null : open(authority.sealed_login);
  return source !== undefined && consumer !== undefined && authority !== undefined
    && ["private", "checking"].includes(source.phase) && !source.cancellation_pending
    && source.site_login_site === proof.site && source.site_intent_token === proof.intentToken
    && Number(source.site_intent_version) === proof.intentVersion
    && Number(sourceEpochs[proof.site] ?? 0) === proof.removalEpoch
    && consumer.phase === "private" && !consumer.cancellation_pending && consumer.startup_token === expectedStartupToken
    && Number(consumer.browser_generation) === expectedGeneration && consumer.stopping_generation === null
    && snapshot[proof.site] === proof.candidateLogin
    && Number(versions[proof.site] ?? -1) === proof.confirmedVersion
    && Number(epochs[proof.site] ?? -1) === proof.removalEpoch
    && authority.removal_status !== "pending" && Number(authority.removal_epoch) === proof.removalEpoch
    && Number(authority.confirmed_version) === proof.confirmedVersion && currentLogin === proof.expectedLogin
    && authority.pending_intent_token === proof.intentToken && authority.pending_session_id === proof.sourceSessionId
    && Number(authority.intent_version) === proof.intentVersion
    && !(await loginGrantsRemovedSite(client, orgId, principalId, proof.candidateLogin, proof.site));
}

/** Drop a temporary verification consumer only after its exact provider binding
 * is stopped and no pending removal still relies on its epoch record. */
export async function discardBrowserLoginTemporaryConsumer(orgId: string, sessionId: string, principalId: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (!sessionId.startsWith(TEMPORARY_CONSUMER_PREFIX)) return false;
    const tenant = await getTenant(orgId);
    if (!tenant) return false;
    const binding = await withTenantDatabase(tenant.postgresUrl, () => tenantQuery<{ status: string }>(
      `SELECT status FROM cloud_browsers WHERE org_id=$1 AND session_id=$2`, [orgId, sessionId]));
    if (binding.length > 0 && binding[0]!.status !== "stopped") return false;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const rows = await client.query<{ sealed_copy_removal_epochs: string | null; stopping_generation: string | number | null;
        startup_token: string | null; browser_generation: string | number | null }>(`SELECT sealed_copy_removal_epochs,stopping_generation,
        startup_token,browser_generation
        FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`, [orgId, sessionId, principalId]);
      const row = rows.rows[0];
      if (!row || row.stopping_generation !== null || row.browser_generation !== null) return false;
      const epochs = parseJson(row.sealed_copy_removal_epochs, {} as Record<string, number>);
      const pending = await client.query<{ site: string; removal_epoch: string | number }>(`SELECT site,removal_epoch FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND removal_status='pending'`, [orgId, principalId]);
      const needsRemovalCleanup = pending.rows.some(item => Number(epochs[item.site] ?? -1) === Number(item.removal_epoch));
      if (row.startup_token !== null) {
        await client.query(`UPDATE tenant_browser_login_sessions SET startup_token=NULL WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`,
          [orgId, sessionId, principalId]);
      }
      if (needsRemovalCleanup) return false;
      const removed = await client.query(`DELETE FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 RETURNING session_id`,
        [orgId, sessionId, principalId]);
      return removed.rowCount === 1;
    });
  });
}

export async function saveBrowserLoginCopy(orgId: string, sessionId: string, principalId: string, generation: number, token: string,
  site: string, expectedLogin: string | null, expectedVersion: number, login: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (!await browserLoginMembershipActive(client, orgId, principalId)) return false;
      const sessions = await client.query<{ phase: BrowserLoginPhase; browser_generation: string | number | null; operation_token: string | null;
        operation_expires_at: Date | null; sealed_copy_snapshot: string | null; sealed_copy_versions: string | null; sealed_copy_removal_epochs: string | null }>(
        `SELECT phase,browser_generation,operation_token,operation_expires_at,sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs
          FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`, [orgId, sessionId, principalId]);
      const session = sessions.rows[0];
      if (!session || !["available", "ready", "not_saved"].includes(session.phase) || Number(session.browser_generation) !== generation
          || session.operation_token !== token || !session.operation_expires_at || session.operation_expires_at <= new Date()) return false;
      const snapshot: Record<string, string> = parseJson(session.sealed_copy_snapshot, {});
      const versions: Record<string, number> = parseJson(session.sealed_copy_versions, {});
      const removalEpochs: Record<string, number> = parseJson(session.sealed_copy_removal_epochs, {});
      if ((snapshot[site] ?? null) !== expectedLogin || (versions[site] ?? 0) !== expectedVersion) return false;
      const saved = await client.query<{ sealed_login: string | null; confirmed_version: string | number; removal_epoch: string | number;
        removal_status: "pending" | "completed" | null; fresh_confirmation_id: string | null;
        fresh_verified_version: string | number | null; fresh_verified_removal_epoch: string | number | null }>(`SELECT sealed_login,confirmed_version,removal_epoch,removal_status,fresh_confirmation_id,fresh_verified_version,fresh_verified_removal_epoch FROM tenant_person_browser_logins
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [orgId, principalId, site]);
      const row = saved.rows[0];
      if ((row?.removal_status === "pending") || (Number(removalEpochs[site] ?? 0) !== Number(row?.removal_epoch ?? 0))) return false;
      if (await loginGrantsRemovedSite(client, orgId, principalId, login)) return false;
      if (expectedLogin === null ? row?.sealed_login != null : row === undefined || row.sealed_login === null || open(row.sealed_login) !== expectedLogin
          || Number(row.confirmed_version) !== expectedVersion) return false;
      const nextVersion = expectedVersion + 1;
      if (row) {
        const carryFresh = row.fresh_confirmation_id !== null && Number(row.fresh_verified_version) === expectedVersion
          && Number(row.fresh_verified_removal_epoch) === Number(row.removal_epoch) && sameVerifiedLoginLineage(expectedLogin, login);
        const updated = await client.query(`UPDATE tenant_person_browser_logins SET sealed_login=$5,confirmed_version=$6::bigint,updated_at=now(),
            fresh_confirmation_id=CASE WHEN $7 THEN fresh_confirmation_id ELSE NULL END,
            fresh_verified_version=CASE WHEN $7::boolean THEN $6::bigint ELSE NULL END,
            fresh_verified_removal_epoch=CASE WHEN $7 THEN removal_epoch ELSE NULL END
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND confirmed_version=$4
          RETURNING site`, [orgId, principalId, site, expectedVersion, seal(login), nextVersion, carryFresh]);
        if (updated.rowCount !== 1) return false;
      } else {
        const inserted = await client.query(`INSERT INTO tenant_person_browser_logins (tenant_id,principal_id,kind,site,sealed_login,confirmed_version)
          SELECT $1::text,$2,'site',$3,$4,$5 WHERE ${browserLoginMembershipPredicate(1, 2)}
          ON CONFLICT (tenant_id,principal_id,kind,site) DO NOTHING RETURNING site`, [orgId, principalId, site, seal(login), nextVersion]);
        if (inserted.rowCount !== 1) return false;
      }
      snapshot[site] = login;
      versions[site] = nextVersion;
      removalEpochs[site] = Number(row?.removal_epoch ?? 0);
      const advanced = await client.query(`UPDATE tenant_browser_login_sessions SET sealed_copy_snapshot=$5,sealed_copy_versions=$6,sealed_copy_removal_epochs=$8
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND browser_generation=$4 AND operation_token=$7 RETURNING session_id`,
      [orgId, sessionId, principalId, generation, seal(JSON.stringify(snapshot)), seal(JSON.stringify(versions)), token, seal(JSON.stringify(removalEpochs))]);
      return advanced.rowCount === 1;
    });
  });
}

export type BrowserLoginStartupRefusal = "membership" | "revision" | "cancelling" | "stopping" | "session_intent" | "operation" | "phase"
  | "site_removal" | "saved_copy" | "site_held";

export async function beginPrivateBrowserStartup(orgId: string, sessionId: string, principalId: string, challenge: string, revision: number,
  reopening = false, snapshot?: Record<string, string>, versions?: Record<string, number>, site?: string, expectedLogin: string | null = null,
  expectedVersion = 0, ignoreSavedCopy = false, refusal?: { reason?: BrowserLoginStartupRefusal }): Promise<{ token: string; revision: number; intentVersion: number } | null> {
  const refuse = (reason: BrowserLoginStartupRefusal): null => {
    if (refusal) refusal.reason = reason;
    return null;
  };
  return withBrowserLoginStore(orgId, principalId, async () => {
    const token = randomUUID();
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (!await browserLoginMembershipActive(client, orgId, principalId)) return refuse("membership");
      if (revision === 0) await client.query(`INSERT INTO tenant_browser_login_sessions (org_id,session_id,principal_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [orgId, sessionId, principalId]);
      const sessions = await client.query<{ revision: string | number; phase: BrowserLoginPhase; operation_token: string | null; operation_expires_at: Date | null;
        cancellation_pending: boolean; site_intent_token: string | null; stopping_generation: string | number | null;
        sealed_copy_removal_epochs: string | null }>(`SELECT revision,phase,operation_token,operation_expires_at,cancellation_pending,site_intent_token,stopping_generation,sealed_copy_removal_epochs
        FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`, [orgId, sessionId, principalId]);
      const current = sessions.rows[0];
      if (!current || Number(current.revision) !== (revision || 1)) return refuse("revision");
      if (current.cancellation_pending) return refuse("cancelling");
      if (current.stopping_generation !== null) return refuse("stopping");
      if (reopening ? current.site_intent_token === null : current.site_intent_token !== null) return refuse("session_intent");
      if (current.operation_token !== null && current.operation_expires_at !== null && current.operation_expires_at > new Date()) return refuse("operation");
      if (reopening ? current.phase !== "private" : !["available", "ready", "not_saved", "cancelled", "account_required"].includes(current.phase)) return refuse("phase");
      let intentVersion = 0;
      const copyVersions = versions === undefined ? undefined : { ...versions };
      const copyRemovalEpochs: Record<string, number> = parseJson(current.sealed_copy_removal_epochs, {});
      if (site !== undefined) {
        await client.query(`INSERT INTO tenant_person_browser_logins (tenant_id,principal_id,kind,site,sealed_login)
          SELECT $1::text,$2,'site',$3,NULL WHERE ${browserLoginMembershipPredicate(1, 2)}
          ON CONFLICT (tenant_id,principal_id,kind,site) DO NOTHING`, [orgId, principalId, site]);
        const logins = await client.query<{ sealed_login: string | null; confirmed_version: string | number; intent_version: string | number;
          pending_intent_token: string | null; removal_epoch: string | number; removal_status: "pending" | "completed" | null }>(
          `SELECT sealed_login,confirmed_version,intent_version,pending_intent_token,removal_epoch,removal_status FROM tenant_person_browser_logins
            WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [orgId, principalId, site]);
        const login = logins.rows[0];
        // An empty row may be a deletion tombstone, whose version is deliberately
        // omitted by the public login readers. Adopt that version under this lock
        // only for a fresh sign-in, never for an old browser save. A cloud sign-in
        // keeps its login in the browser profile and restores no saved copy, so it
        // passes ignoreSavedCopy and an old copy never blocks it.
        if (!login || login.removal_status === "pending") return refuse("site_removal");
        if (expectedLogin === null ? !ignoreSavedCopy && login.sealed_login !== null
            : Number(login.confirmed_version) !== expectedVersion || login.sealed_login === null || open(login.sealed_login) !== expectedLogin) return refuse("saved_copy");
        if (login.pending_intent_token !== null) {
          const holder = await client.query(`SELECT 1 FROM tenant_browser_login_sessions
            WHERE org_id=$1 AND principal_id=$2 AND site_login_site=$3 AND site_intent_token=$4
              AND session_id=(SELECT pending_session_id FROM tenant_person_browser_logins
                WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3)`,
          [orgId, principalId, site, login.pending_intent_token]);
          if (holder.rowCount === 1) {
            const retired = await client.query(`UPDATE tenant_browser_login_sessions SET phase='not_saved',revision=revision+1,
                site_login_site=NULL,site_intent_token=NULL,site_intent_version=NULL
              WHERE org_id=$1 AND principal_id=$2 AND site_login_site=$3 AND site_intent_token=$4
                AND session_id=(SELECT pending_session_id FROM tenant_person_browser_logins
                  WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3)
                AND session_id<>$5 AND phase IN ('private','verifying','checking') AND NOT cancellation_pending
                AND browser_generation IS NULL AND startup_token IS NULL
                AND (operation_token IS NULL OR operation_expires_at<=now()) RETURNING session_id`,
            [orgId, principalId, site, login.pending_intent_token, sessionId]);
            if (retired.rowCount !== 1) return refuse("site_held");
          }
        }
        if (copyVersions) copyVersions[site] = Number(login.confirmed_version);
        copyRemovalEpochs[site] = Number(login.removal_epoch);
        intentVersion = Number(login.intent_version) + 1;
        await client.query(`UPDATE tenant_person_browser_logins SET intent_version=$4,pending_intent_token=$5,pending_session_id=$6,updated_at=now()
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3`, [orgId, principalId, site, intentVersion, token, sessionId]);
      }
      const rows = await client.query<{ revision: string }>(`UPDATE tenant_browser_login_sessions SET phase='private',sealed_challenge=$4,revision=revision+1,resume_revision=NULL,
        startup_token=$6,selected_target=NULL,browser_generation=NULL,sealed_copy_snapshot=COALESCE($7::text,sealed_copy_snapshot),
        sealed_copy_versions=COALESCE($8::text,sealed_copy_versions),sealed_copy_removal_epochs=$13,
        site_login_site=CASE WHEN $9::boolean THEN site_login_site ELSE $10 END,
        site_intent_token=CASE WHEN $9::boolean THEN site_intent_token ELSE $11 END,
        site_intent_version=CASE WHEN $9::boolean THEN site_intent_version ELSE $12 END
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND revision=$5 RETURNING revision`, [orgId, sessionId, principalId, seal(challenge),
        revision || 1, token, snapshot === undefined ? null : seal(JSON.stringify(snapshot)), copyVersions === undefined ? null : seal(JSON.stringify(copyVersions)),
        reopening, site ?? null, site === undefined ? null : token, site === undefined ? null : intentVersion, seal(JSON.stringify(copyRemovalEpochs))]);
      if (!rows.rows[0]) throw new Error("Browser login revision changed during the authority transaction.");
      return { token, revision: Number(rows.rows[0].revision), intentVersion };
    });
  });
}

export async function finishPrivateBrowserStartup(orgId: string, sessionId: string, principalId: string, token: string): Promise<void> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    await query(`UPDATE tenant_browser_login_sessions SET startup_token=NULL WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND startup_token=$4`, [orgId, sessionId, principalId, token]);
  });
}

export async function transitionBrowserLoginSession(
  orgId: string, sessionId: string, principalId: string, phase: BrowserLoginPhase, challenge: string | null, expectedRevision?: number, operationToken?: string
): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (phase !== "cancelled" && !await browserLoginMembershipActive(client, orgId, principalId)) return false;
      if (expectedRevision === undefined || expectedRevision === 0) {
        await client.query(`INSERT INTO tenant_browser_login_sessions (org_id,session_id,principal_id) SELECT $1,$2,$3 WHERE ${browserLoginMembershipPredicate(1, 3)} ON CONFLICT DO NOTHING`, [orgId, sessionId, principalId]);
      }
      const rows = await client.query(`UPDATE tenant_browser_login_sessions SET phase=$4,sealed_challenge=$5,revision=revision+1,
          resume_revision=CASE WHEN $4 IN ('private','cancelled') THEN NULL ELSE resume_revision END,
          cancellation_pending=($4='cancelled'),operation_token=CASE WHEN $4='cancelled' THEN NULL ELSE operation_token END,
          operation_expires_at=CASE WHEN $4='cancelled' THEN NULL ELSE operation_expires_at END
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ($6::bigint IS NULL OR revision=$6)
          AND ($4='cancelled' OR ${browserLoginMembershipPredicate(1, 3)})
          AND ($4='cancelled' OR ($7::text IS NOT NULL AND operation_token=$7 AND operation_expires_at>now())
            OR ($7::text IS NULL AND (operation_token IS NULL OR operation_expires_at<=now()))) RETURNING session_id`,
      [orgId, sessionId, principalId, phase, challenge === null ? null : seal(challenge), expectedRevision === 0 ? 1 : expectedRevision ?? null, operationToken ?? null]);
      return rows.rowCount === 1;
    });
  });
}

export async function fenceBrowserLoginCancellation(orgId: string, sessionId: string, principalId: string): Promise<number>;
export async function fenceBrowserLoginCancellation(orgId: string, sessionId: string, principalId: string,
  abandoned: { revision: number; intentToken: string; idleBefore: Date }): Promise<number | null>;
export async function fenceBrowserLoginCancellation(orgId: string, sessionId: string, principalId: string,
  abandoned?: { revision: number; intentToken: string; idleBefore: Date }): Promise<number | null> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      await client.query(`INSERT INTO tenant_browser_login_sessions (org_id,session_id,principal_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [orgId, sessionId, principalId]);
      const rows = await client.query<Row>(
        `SELECT *, (operation_token IS NOT NULL AND operation_expires_at>now()) AS operation_pending
          FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`,
        [orgId, sessionId, principalId]);
      const row = rows.rows[0];
      if (!row) throw new Error("Browser cancellation ownership changed.");
      if (abandoned) {
        if (Number(row.revision) !== abandoned.revision || row.site_intent_token !== abandoned.intentToken
            || !["private", "verifying"].includes(row.phase) || row.operation_pending || row.startup_token
            || row.cancellation_pending || row.stopping_generation !== null) return null;
        const held = await client.query(`SELECT 1 FROM tenant_person_browser_logins
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND pending_session_id=$4
            AND pending_intent_token=$5 AND updated_at<=$6 FOR UPDATE`,
        [orgId, principalId, row.site_login_site, sessionId, abandoned.intentToken, abandoned.idleBefore]);
        if (held.rowCount !== 1) return null;
      }
      await clearIntent(client, orgId, principalId, row.site_login_site, row.site_intent_token, sessionId);
      let sealedChallenge = row.sealed_challenge;
      if (sealedChallenge) {
        try {
          const challenge = JSON.parse(open(sealedChallenge));
          // Cancellation changes the revision, not the outcome of a press that
          // already finished. Retain an uncertain press until it is reconciled.
          if (challenge.submittedFormFingerprint && (challenge.confirmedSubmissionRevision === Number(row.revision)
            || challenge.confirmedSubmissionFingerprint === challenge.submittedFormFingerprint)) {
            delete challenge.submittedFormFingerprint; delete challenge.confirmedSubmissionRevision; delete challenge.confirmedSubmissionFingerprint;
            sealedChallenge = seal(JSON.stringify(challenge));
          }
        } catch { /* Unreadable outcome evidence must not prevent cancellation. */ }
      }
      const updated = await client.query<{ revision: string }>(`UPDATE tenant_browser_login_sessions SET phase='cancelled',revision=revision+1,
        cancellation_pending=true,operation_token=NULL,operation_expires_at=NULL,site_login_site=NULL,site_intent_token=NULL,site_intent_version=NULL,
        sealed_challenge=$4
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 RETURNING revision`, [orgId, sessionId, principalId, sealedChallenge]);
      if (!updated.rows[0]) throw new Error("Browser cancellation ownership changed.");
      return Number(updated.rows[0].revision);
    });
  });
}

export async function completeBrowserLoginCancellation(orgId: string, sessionId: string, principalId: string, revision: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const rows = await client.query<{ sealed_copy_removal_epochs: string | null }>(`SELECT sealed_copy_removal_epochs
        FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3
          AND phase='cancelled' AND revision=$4 AND startup_token IS NULL
          AND browser_generation IS NULL AND stopping_generation IS NULL FOR UPDATE`,
      [orgId, sessionId, principalId, revision]);
      if (!rows.rows[0]) return false;
      try {
        if (Object.hasOwn(parseJson(rows.rows[0].sealed_copy_removal_epochs, {}), "__unknown_scope__")) return false;
      } catch { return false; }
      return (await client.query(`UPDATE tenant_browser_login_sessions SET cancellation_pending=false
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND phase='cancelled' AND revision=$4 RETURNING session_id`,
      [orgId, sessionId, principalId, revision])).rowCount === 1;
    });
  });
}

export async function browserLoginOperationCurrent(orgId: string, sessionId: string, principalId: string, token: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`SELECT session_id FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
      AND operation_token=$4 AND operation_expires_at>now() AND phase IN ('available','verifying','ready','not_saved')`, [orgId, sessionId, principalId, token]);
    return rows.length === 1;
  });
}

/** A confirmed owner recovery can rebind private entry after a restart cleared its old target. It never authorizes credential submission. */
export async function privateBrowserRecoveryCurrent(orgId: string, sessionId: string, principalId: string, token: string, generation: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => (await query(`SELECT session_id FROM tenant_browser_login_sessions
    WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
      AND phase='private' AND operation_token=$4 AND operation_expires_at>now() AND browser_generation=$5
      AND startup_token IS NULL AND stopping_generation IS NULL AND NOT cancellation_pending`,
  [orgId, sessionId, principalId, token, generation])).length === 1);
}

export async function browserLoginGenerationCurrent(orgId: string, sessionId: string, principalId: string, generation: number, token: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`SELECT session_id FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
      AND browser_generation=$4 AND operation_token=$5 AND operation_expires_at>now() AND phase IN ('available','verifying','ready','not_saved')`,
    [orgId, sessionId, principalId, generation, token]);
    return rows.length === 1;
  });
}

export async function selectBrowserLoginTarget(orgId: string, sessionId: string, principalId: string, revision: number, generation: number, target: string, token?: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`UPDATE tenant_browser_login_sessions SET browser_generation=$5,selected_target=$6
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)} AND revision=$4
        AND stopping_generation IS NULL
        AND (($7::text IS NOT NULL AND operation_token=$7 AND operation_expires_at>now() AND phase IN ('available','verifying','ready','not_saved'))
          OR ($7::text IS NULL AND phase='private')) RETURNING session_id`, [orgId, sessionId, principalId, revision, generation, target, token ?? null]);
    return rows.length === 1;
  });
}

/** Runtime-only destination metadata, fenced to the form that was just observed. */
export async function rememberBrowserLoginRecovery(orgId: string, sessionId: string, principalId: string, revision: number,
  generation: number, target: string, challenge: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`UPDATE tenant_browser_login_sessions SET sealed_challenge=$7
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
        AND revision=$4 AND browser_generation=$5 AND selected_target=$6
        AND phase IN ('available','ready','not_saved') AND NOT cancellation_pending
        AND stopping_generation IS NULL AND startup_token IS NULL AND (operation_token IS NULL OR operation_expires_at<=now())
      RETURNING session_id`, [orgId, sessionId, principalId, revision, generation, target, seal(challenge)]);
    return rows.length === 1;
  });
}

export async function publishBrowserLoginGeneration(orgId: string, sessionId: string, principalId: string, generation: number, preserveTarget = false, stopRevision?: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`UPDATE tenant_browser_login_sessions SET browser_generation=$4,selected_target=CASE WHEN $5 THEN selected_target ELSE NULL END,
        stopping_generation=CASE WHEN $5 AND stopping_generation=$4 THEN NULL ELSE stopping_generation END
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)} AND phase<>'cancelled'
        AND (stopping_generation IS NULL OR ($5 AND stopping_generation=$4 AND revision=$6))
        AND (browser_generation IS NULL OR browser_generation<$4) RETURNING session_id`, [orgId, sessionId, principalId, generation, preserveTarget, stopRevision ?? null]);
    return rows.length === 1;
  });
}

export async function fenceBrowserLoginGeneration(orgId: string, sessionId: string, principalId: string, generation: number, closingToken?: string): Promise<number | null> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query<{ revision: string | number }>(`UPDATE tenant_browser_login_sessions SET browser_generation=NULL,stopping_generation=$4,
        revision=CASE WHEN phase='cancelled' THEN revision ELSE revision+1 END,
        operation_expires_at=CASE WHEN operation_token=$5 THEN operation_expires_at ELSE NULL END,
        operation_token=CASE WHEN operation_token=$5 THEN operation_token ELSE NULL END,
        phase=CASE WHEN phase IN ('available','not_saved') THEN 'not_saved' ELSE phase END
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND (browser_generation=$4 OR stopping_generation=$4) RETURNING revision`,
      [orgId, sessionId, principalId, generation, closingToken ?? null]);
    return rows[0] ? Number(rows[0].revision) : null;
  });
}

/** Clear the stop fence only after the matching provider browser is confirmed gone. */
export async function completeBrowserLoginGenerationStop(orgId: string, sessionId: string, principalId: string, generation: number): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`UPDATE tenant_browser_login_sessions SET stopping_generation=NULL
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND stopping_generation=$4 AND browser_generation IS NULL RETURNING session_id`,
    [orgId, sessionId, principalId, generation]);
    return rows.length === 1;
  });
}

export async function confirmBrowserLoginSession(
  orgId: string, sessionId: string, principalId: string, revision: number, generation: number, site: string,
  intentToken: string, intentVersion: number, login: string
): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (!await browserLoginMembershipActive(client, orgId, principalId)) return false;
      const sessions = await client.query<{ phase: BrowserLoginPhase; revision: string | number; browser_generation: string | number | null;
        site_login_site: string | null; site_intent_token: string | null; site_intent_version: string | number | null;
        sealed_copy_snapshot: string | null; sealed_copy_versions: string | null; sealed_copy_removal_epochs: string | null }>(`SELECT phase,revision,browser_generation,site_login_site,site_intent_token,site_intent_version,
        sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`,
      [orgId, sessionId, principalId]);
      const session = sessions.rows[0];
      if (!session || session.phase !== "checking" || Number(session.revision) !== revision || Number(session.browser_generation) !== generation
          || session.site_login_site !== site || session.site_intent_token !== intentToken || Number(session.site_intent_version) !== intentVersion) return false;
      const removalEpochs: Record<string, number> = parseJson(session.sealed_copy_removal_epochs, {});
      const logins = await client.query<{ confirmed_version: string | number; intent_version: string | number; pending_intent_token: string | null;
        pending_session_id: string | null; removal_epoch: string | number; removal_status: "pending" | "completed" | null }>(
        `SELECT confirmed_version,intent_version,pending_intent_token,pending_session_id,removal_epoch,removal_status FROM tenant_person_browser_logins
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [orgId, principalId, site]);
      const row = logins.rows[0];
      if (!row || row.removal_status === "pending" || Number(removalEpochs[site] ?? 0) !== Number(row.removal_epoch)
          || row.pending_intent_token !== intentToken || row.pending_session_id !== sessionId || Number(row.intent_version) !== intentVersion) return false;
      if (await loginGrantsRemovedSite(client, orgId, principalId, login, site)) return false;
      const nextVersion = Number(row.confirmed_version) + 1;
      const saved = await client.query(`UPDATE tenant_person_browser_logins SET sealed_login=$4,confirmed_version=$5,pending_intent_token=NULL,pending_session_id=NULL,updated_at=now(),
          reuse_unsupported_confirmed_version=NULL,reuse_unsupported_removal_epoch=NULL,reuse_unsupported_intent_version=NULL,fresh_confirmation_id=$8,fresh_verified_version=$5,fresh_verified_removal_epoch=removal_epoch
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND pending_intent_token=$6 AND intent_version=$7 RETURNING site`,
      [orgId, principalId, site, seal(login), nextVersion, intentToken, intentVersion, randomUUID()]);
      if (saved.rowCount !== 1) return false;
      const snapshot: Record<string, string> = parseJson(session.sealed_copy_snapshot, {});
      const versions: Record<string, number> = parseJson(session.sealed_copy_versions, {});
      removalEpochs[site] = Number(row.removal_epoch);
      snapshot[site] = login;
      versions[site] = nextVersion;
      const completed = await client.query(`UPDATE tenant_browser_login_sessions SET phase='ready',revision=revision+1,resume_revision=revision+1,site_login_site=NULL,site_intent_token=NULL,
        site_intent_version=NULL,sealed_copy_snapshot=$5,sealed_copy_versions=$6,sealed_copy_removal_epochs=$8
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND revision=$4 AND site_intent_token=$7 RETURNING session_id`,
      [orgId, sessionId, principalId, revision, seal(JSON.stringify(snapshot)), seal(JSON.stringify(versions)), intentToken, seal(JSON.stringify(removalEpochs))]);
      if (completed.rowCount !== 1) return false;
      // A verified fresh owner handoff resolves an expiry notice only when the
      // notice belongs to this same removal generation. A stale Done callback
      // cannot recover access after an owner removal.
      await client.query(`UPDATE tenant_person_browser_logins SET access_problem_resolved_at=now()
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND access_problem_id IS NOT NULL
          AND access_problem_resolved_at IS NULL AND access_problem_removal_epoch=$4 AND removal_epoch=$4
          AND removal_status IS DISTINCT FROM 'pending'`, [orgId, principalId, site, Number(row.removal_epoch)]);
      return true;
    });
  });
}

/**
 * Confirms the website account a sign-in checked on the live page. The browser
 * profile keeps the website's login, so no copy of it is stored: this clears the
 * sign-in's hold on the website and publishes the session as ready for the chat
 * to resume. The same fences apply as when a copy was saved. The phase, revision,
 * browser generation, website and intent must still be the ones the check saw.
 */
export async function confirmBrowserLoginAccount(
  orgId: string, sessionId: string, principalId: string, revision: number, generation: number, site: string,
  intentToken: string, intentVersion: number, accountPageUrl?: string
): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (!await browserLoginMembershipActive(client, orgId, principalId)) return false;
      const sessions = await client.query<{ phase: BrowserLoginPhase; revision: string | number; browser_generation: string | number | null;
        site_login_site: string | null; site_intent_token: string | null; site_intent_version: string | number | null;
        sealed_challenge: string | null }>(
        `SELECT phase,revision,browser_generation,site_login_site,site_intent_token,site_intent_version,sealed_challenge
          FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`, [orgId, sessionId, principalId]);
      const session = sessions.rows[0];
      if (!session || session.phase !== "checking" || Number(session.revision) !== revision || Number(session.browser_generation) !== generation
          || session.site_login_site !== site || session.site_intent_token !== intentToken || Number(session.site_intent_version) !== intentVersion) return false;
      const logins = await client.query<{ intent_version: string | number; pending_intent_token: string | null; pending_session_id: string | null;
        removal_status: "pending" | "completed" | null }>(
        `SELECT intent_version,pending_intent_token,pending_session_id,removal_status FROM tenant_person_browser_logins
          WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [orgId, principalId, site]);
      const row = logins.rows[0];
      if (!row || row.removal_status === "pending" || row.pending_intent_token !== intentToken
          || row.pending_session_id !== sessionId || Number(row.intent_version) !== intentVersion) return false;
      let challenge = session.sealed_challenge;
      if (accountPageUrl !== undefined) {
        const page = URL.canParse(accountPageUrl) ? new URL(accountPageUrl) : null;
        // Account inspection needs a document address, never an OAuth callback,
        // query token, credential-bearing URL or fragment from private entry.
        if (!page || page.protocol !== "https:" || page.username || page.password || page.search || page.hash || !challenge) return false;
        challenge = seal(JSON.stringify({ ...JSON.parse(open(challenge)), accountPageUrl: page.href }));
      }
      await clearIntent(client, orgId, principalId, site, intentToken, sessionId);
      const completed = await client.query(`UPDATE tenant_browser_login_sessions SET phase='ready',revision=revision+1,resume_revision=COALESCE(resume_revision,revision+1),
          site_login_site=NULL,site_intent_token=NULL,site_intent_version=NULL,sealed_challenge=$6
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND revision=$4 AND site_intent_token=$5 RETURNING session_id`,
      [orgId, sessionId, principalId, revision, intentToken, challenge]);
      return completed.rowCount === 1;
    });
  });
}

/** Credential entry ended. Resume the model to inspect the account; no login is confirmed here. */
export async function releasePrivateBrowserLogin(orgId: string, sessionId: string, principalId: string,
  revision: number, generation: number, target: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, () => browserLoginTransaction(async client => {
    await lockBrowserLoginOwner(client, orgId, principalId);
    if (!await browserLoginMembershipActive(client, orgId, principalId)) return false;
    const result = await client.query(`UPDATE tenant_browser_login_sessions SET phase='verifying',revision=revision+1,resume_revision=revision+1
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND phase='private' AND revision=$4
        AND browser_generation=$5 AND selected_target=$6 AND NOT cancellation_pending
        AND stopping_generation IS NULL AND startup_token IS NULL AND site_intent_token IS NOT NULL
        AND (operation_token IS NULL OR operation_expires_at<=now()) RETURNING session_id`,
    [orgId,sessionId,principalId,revision,generation,target]);
    return result.rowCount === 1;
  }));
}

/** Restart only account observation on a still-owned browser, never credential entry. */
export async function retryBrowserLoginVerification(orgId: string, sessionId: string, principalId: string,
  revision: number, generation: number, target: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, () => browserLoginTransaction(async client => {
    await lockBrowserLoginOwner(client, orgId, principalId);
    if (!await browserLoginMembershipActive(client, orgId, principalId)) return false;
    const sessions = await client.query<Row>(`SELECT *, (operation_token IS NOT NULL AND operation_expires_at>now()) AS operation_pending
      FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`, [orgId, sessionId, principalId]);
    const state = sessions.rows[0];
    if (!state || state.phase !== "not_saved" || Number(state.revision) !== revision || Number(state.browser_generation) !== generation
        || state.selected_target !== target || state.cancellation_pending || state.operation_pending || state.startup_token
        || state.stopping_generation !== null || state.site_intent_token !== null || !state.sealed_challenge) return false;
    const expected = JSON.parse(open(state.sealed_challenge));
    if (typeof expected.origin !== "string" || !URL.canParse(expected.origin) || new URL(expected.origin).protocol !== "https:"
        || typeof expected.account !== "string" || !expected.account.trim()) return false;
    const site = new URL(expected.origin).hostname;
    const logins = await client.query<{ intent_version: string | number; pending_intent_token: string | null;
      removal_epoch: string | number; removal_status: string | null }>(`SELECT intent_version,pending_intent_token,removal_epoch,removal_status
      FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [orgId, principalId, site]);
    const login = logins.rows[0];
    const epochs = parseJson(state.sealed_copy_removal_epochs, {} as Record<string, number>);
    if (!login || login.pending_intent_token !== null || login.removal_status === "pending"
        || Number(login.removal_epoch) !== Number(epochs[site] ?? 0)) return false;
    const token = randomUUID();
    const intentVersion = Number(login.intent_version) + 1;
    await client.query(`UPDATE tenant_person_browser_logins SET intent_version=$4,pending_intent_token=$5,pending_session_id=$6,updated_at=now()
      WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3`, [orgId, principalId, site, intentVersion, token, sessionId]);
    delete expected.modelManaged; delete expected.modelManagedCallId;
    await client.query(`UPDATE tenant_browser_login_sessions SET phase='verifying',revision=revision+1,resume_revision=revision+1,
      sealed_challenge=$4,site_login_site=$5,site_intent_token=$6,site_intent_version=$7
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`, [orgId, sessionId, principalId, seal(JSON.stringify(expected)), site, token, intentVersion]);
    return true;
  }));
}

export async function finishPrivateBrowserLoginIntent(orgId: string, sessionId: string, principalId: string, intentToken: string, phase: BrowserLoginPhase,
  expectedRevision?: number, discardPendingSaveForHost?: string): Promise<boolean> {
  if (discardPendingSaveForHost !== undefined && (expectedRevision === undefined || phase !== "available" || !principalId.startsWith("clerk:"))) return false;
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const sessions = await client.query<{ site_login_site: string | null }>(`SELECT site_login_site FROM tenant_browser_login_sessions
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND site_intent_token=$4 AND phase IN ('private','verifying','checking')
          AND ($5::bigint IS NULL OR (revision=$5 AND NOT cancellation_pending AND startup_token IS NULL
            AND stopping_generation IS NULL AND (operation_token IS NULL OR operation_expires_at<=now()))) FOR UPDATE`,
      [orgId, sessionId, principalId, intentToken, expectedRevision ?? null]);
      const session = sessions.rows[0];
      if (!session) return false;
      await clearIntent(client, orgId, principalId, session.site_login_site, intentToken, sessionId);
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET phase=$5,revision=revision+1,site_login_site=NULL,site_intent_token=NULL,site_intent_version=NULL
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND site_intent_token=$4 RETURNING session_id`,
      [orgId, sessionId, principalId, intentToken, phase]);
      if (updated.rowCount !== 1) return false;
      if (discardPendingSaveForHost !== undefined) {
        await client.query(`DELETE FROM pending_login_saves WHERE org_id=$1 AND session_id=$2 AND member_id=$3 AND host=$4`,
          [orgId, sessionId, principalId.slice("clerk:".length), discardPendingSaveForHost]);
      }
      return true;
    });
  });
}

/** `leaseSeconds` is how long the lease holds without a release. A script may run for minutes, so its caller asks for longer than the default. */
export async function claimBrowserLoginOperation(orgId: string, sessionId: string, principalId: string, closing = false, leaseSeconds = 120): Promise<string | null> {
  const lease = Math.min(Math.max(Math.floor(leaseSeconds), 1), 900);
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (!await browserLoginMembershipActive(client, orgId, principalId)) return null;
      // A terminated after-response restore cannot retain startup forever.
      // Drop its unverified snapshot before a new lease can trust this browser;
      // removal epochs remain available to pending credential cleanup.
      await client.query(`UPDATE tenant_browser_login_sessions SET startup_token=NULL,selected_target=NULL,
        sealed_copy_snapshot=NULL,sealed_copy_versions=NULL
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3
          AND phase IN ('available','verifying','ready','not_saved') AND NOT cancellation_pending AND stopping_generation IS NULL
          AND ((operation_expires_at<=now() AND startup_token='copy-restore:' || browser_generation::text || ':' || operation_token)
            OR ((operation_token IS NULL OR operation_expires_at<=now())
              AND startup_token LIKE ('copy-restore-failed:' || browser_generation::text || ':%')))`, [orgId, sessionId, principalId]);
      await client.query(`INSERT INTO tenant_browser_login_sessions (org_id,session_id,principal_id) SELECT $1,$2,$3 WHERE ${browserLoginMembershipPredicate(1, 3)} ON CONFLICT DO NOTHING`, [orgId, sessionId, principalId]);
      const token = randomUUID();
      const rows = await client.query(`UPDATE tenant_browser_login_sessions SET operation_token=$4,operation_expires_at=now()+($6::int * interval '1 second')
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)} AND phase IN ('available','verifying','ready','not_saved')
          AND startup_token IS NULL AND (stopping_generation IS NULL OR $5)
          AND (operation_token IS NULL OR operation_expires_at<=now()) RETURNING session_id`,
      [orgId, sessionId, principalId, token, closing, lease]);
      if (rows.rowCount === 1) await client.query(`UPDATE tenant_person_browser_logins SET updated_at=now()
        WHERE tenant_id=$1 AND principal_id=$2 AND pending_session_id=$3 AND pending_intent_token IS NOT NULL`, [orgId, principalId, sessionId]);
      return rows.rowCount === 1 ? token : null;
    });
  });
}

export async function completeBrowserLoginOperation(orgId: string, sessionId: string, principalId: string, token: string): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`UPDATE tenant_browser_login_sessions SET operation_token=NULL,operation_expires_at=NULL
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
        AND operation_token=$4 AND operation_expires_at>now() AND phase IN ('available','verifying','ready','not_saved') RETURNING session_id`,
    [orgId, sessionId, principalId, token]);
    return rows.length === 1;
  });
}

export async function releaseBrowserLoginOperation(orgId: string, sessionId: string, principalId: string, token: string): Promise<void> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    await query(`UPDATE tenant_browser_login_sessions SET operation_token=NULL,operation_expires_at=NULL
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND operation_token=$4`, [orgId, sessionId, principalId, token]);
  });
}

/** Inspect and clear one unchanged private form without consuming a submission revision. */
/** `target` is null only for a private sign-in whose tab a failed restart lost, so the claim can open a new one. */
export async function claimBrowserLoginFormInspection(orgId: string, sessionId: string, principalId: string,
  revision: number, generation: number, target: string | null, phase: "private" | "verifying", leaseSeconds = 30): Promise<string | null> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const token = randomUUID();
    const rows = await query(`UPDATE tenant_browser_login_sessions SET operation_token=$4,
        operation_expires_at=now()+($9::int * interval '1 second')
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
        AND revision=$5 AND browser_generation=$6 AND selected_target IS NOT DISTINCT FROM $7 AND phase=$8
        AND phase IN ('private','verifying') AND startup_token IS NULL AND stopping_generation IS NULL
        AND NOT cancellation_pending AND (operation_token IS NULL OR operation_expires_at<=now()) RETURNING session_id`,
    [orgId, sessionId, principalId, token, revision, generation, target, phase, Math.min(900, Math.max(30, Math.floor(leaseSeconds)))]);
    return rows.length === 1 ? token : null;
  });
}

/** Consume the card revision before dispatch. Store only a form fingerprint, never credentials. */
export async function claimPrivateBrowserLoginOperation(orgId: string, sessionId: string, principalId: string,
  revision: number, generation: number, target: string, submittedFormFingerprint: string, savedLoginRetryTurnId?: string): Promise<string | null> {
  if (savedLoginRetryTurnId !== undefined && !/^[A-Za-z0-9_.:-]{1,256}$/u.test(savedLoginRetryTurnId)) return null;
  return withBrowserLoginStore(orgId, principalId, async () => {
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      if (!await browserLoginMembershipActive(client, orgId, principalId)) return null;
      const previous = (await client.query<{ sealed_challenge: string | null }>(
        `SELECT sealed_challenge FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`,
        [orgId, sessionId, principalId])).rows[0];
      if (!previous?.sealed_challenge) return null;
      const challenge = JSON.parse(open(previous.sealed_challenge));
      if (savedLoginRetryTurnId !== undefined && challenge.savedLoginRetryTurnId === savedLoginRetryTurnId) return null;
      delete challenge.confirmedSubmissionFingerprint; delete challenge.confirmedSubmissionRevision;
      delete challenge.rejectedFormFingerprint;
      const token = randomUUID();
      const rows = await client.query(`UPDATE tenant_browser_login_sessions SET operation_token=$4,
          operation_expires_at=now()+interval '30 seconds',revision=revision+1,sealed_challenge=$8
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
          AND phase='private' AND revision=$5 AND browser_generation=$6 AND selected_target=$7
          AND startup_token IS NULL AND stopping_generation IS NULL AND NOT cancellation_pending
          AND (operation_token IS NULL OR operation_expires_at<=now()) RETURNING session_id`,
      [orgId, sessionId, principalId, token, revision, generation, target,
        seal(JSON.stringify({ ...challenge, submittedFormFingerprint,
          ...(savedLoginRetryTurnId === undefined ? {} : { savedLoginRetryTurnId }) }))]);
      return rows.rowCount === 1 ? token : null;
    });
  });
}

export async function privateBrowserLoginOperationCurrent(orgId: string, sessionId: string, principalId: string,
  token: string, revision: number, generation: number, target: string, phase: "private" | "verifying" = "private"): Promise<boolean> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await query(`SELECT session_id FROM tenant_browser_login_sessions
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND ${browserLoginMembershipPredicate(1, 3)}
        AND phase=$8 AND phase IN ('private','verifying') AND operation_token=$4 AND operation_expires_at>now() AND revision=$5
        AND browser_generation=$6 AND selected_target=$7 AND stopping_generation IS NULL AND NOT cancellation_pending`,
    [orgId, sessionId, principalId, token, revision, generation, target, phase]);
    return rows.length === 1;
  });
}

async function clearIntent(client: import("pg").PoolClient, orgId: string, principalId: string, site: string | null, token: string | null, sessionId: string): Promise<void> {
  if (!site || !token) return;
  await client.query(`UPDATE tenant_person_browser_logins SET pending_intent_token=NULL,pending_session_id=NULL,updated_at=now()
    WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND pending_intent_token=$4 AND pending_session_id=$5`,
  [orgId, principalId, site, token, sessionId]);
}

function sameVerifiedLoginLineage(baseline: string | null, candidate: string): boolean {
  if (baseline === null) return false;
  try {
    const initial: unknown = JSON.parse(baseline);
    const next: unknown = JSON.parse(candidate);
    if (initial === null || next === null || typeof initial !== "object" || typeof next !== "object"
        || Array.isArray(initial) || Array.isArray(next)) return false;
    const before = initial as Record<string, unknown>;
    const after = next as Record<string, unknown>;
    return before?.format === "private-saved-login-v1" && after?.format === before.format
      && typeof before.origin === "string" && after.origin === before.origin
      && typeof before.account === "string" && after.account === before.account
      && typeof before.confirmation === "string" && before.confirmation.length > 0 && after.confirmation === before.confirmation;
  } catch { return false; }
}
