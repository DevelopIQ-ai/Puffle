import { query, transaction } from "./db";

export interface SiteSharing {
  readonly members: readonly string[];
  readonly orgWide: boolean;
}

/** A website a member published from a chat. Private to its owner until shared. */
export interface Site {
  readonly orgId: string;
  readonly environment: string;
  readonly siteId: string;
  readonly slug: string;
  readonly title: string;
  readonly ownerMemberId: string;
  readonly sourceSessionId: string;
  readonly sharing: SiteSharing;
  readonly vercelProjectId: string | null;
  readonly liveVersion: number | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SiteVersion {
  readonly orgId: string;
  readonly environment: string;
  readonly siteId: string;
  readonly version: number;
  readonly sourceSessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly digest: string;
  readonly files: number;
  readonly bytes: number;
  readonly deploymentId: string | null;
  readonly state: "pending" | "ready" | "failed";
  readonly createdAt: Date;
}

const SITE_COLUMNS = `org_id AS "orgId", environment, site_id AS "siteId", slug, title,
  owner_member_id AS "ownerMemberId", source_session_id AS "sourceSessionId", shared_with AS "sharing",
  vercel_project_id AS "vercelProjectId", live_version AS "liveVersion",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

const VERSION_COLUMNS = `org_id AS "orgId", environment, site_id AS "siteId", version,
  source_session_id AS "sourceSessionId", turn_id AS "turnId", call_id AS "callId", digest, files, bytes,
  deployment_id AS "deploymentId", state, created_at AS "createdAt"`;

function scope(orgId: string, environment: string): [string, string] {
  if (orgId.length === 0 || orgId.length > 256 || environment.length === 0 || environment.length > 64) {
    throw new Error("invalid site scope");
  }
  return [orgId, environment];
}

function normalizeSharing(sharing: SiteSharing): SiteSharing {
  const members = [...new Set(sharing.members.filter((member) => member.length > 0 && member.length <= 200))].slice(0, 200);
  return { members, orgWide: sharing.orgWide === true };
}

export async function getSite(orgId: string, environment: string, siteId: string): Promise<Site | null> {
  const rows = await query<Site>(
    `SELECT ${SITE_COLUMNS} FROM sites WHERE org_id = $1 AND environment = $2 AND site_id = $3`,
    [...scope(orgId, environment), siteId]
  );
  return rows[0] ?? null;
}

/** Sites the member owns or can open, newest first. */
export async function listVisibleSites(orgId: string, environment: string, memberId: string, limit = 100): Promise<Site[]> {
  return query<Site>(
    `SELECT ${SITE_COLUMNS} FROM sites
      WHERE org_id = $1 AND environment = $2
        AND (owner_member_id = $3 OR (shared_with->>'orgWide')::boolean OR shared_with->'members' ? $3)
      ORDER BY updated_at DESC LIMIT $4`,
    [...scope(orgId, environment), memberId, Math.min(Math.max(limit, 1), 500)]
  );
}

export async function listSessionSites(orgId: string, environment: string, sourceSessionId: string): Promise<Site[]> {
  return query<Site>(
    `SELECT ${SITE_COLUMNS} FROM sites WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 ORDER BY created_at`,
    [...scope(orgId, environment), sourceSessionId]
  );
}

/** Creating the same site id twice returns the first row rather than replacing it. */
export async function createSite(input: {
  orgId: string; environment: string; siteId: string; slug: string; title: string; ownerMemberId: string; sourceSessionId: string;
}): Promise<Site> {
  if (input.title.length === 0 || input.title.length > 120 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(input.slug)) {
    throw new Error("invalid site metadata");
  }
  const rows = await query<Site>(
    `INSERT INTO sites (org_id, environment, site_id, slug, title, owner_member_id, source_session_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (org_id, environment, site_id) DO UPDATE SET site_id = sites.site_id
       WHERE sites.owner_member_id = EXCLUDED.owner_member_id
     RETURNING ${SITE_COLUMNS}`,
    [...scope(input.orgId, input.environment), input.siteId, input.slug, input.title, input.ownerMemberId, input.sourceSessionId]
  );
  const site = rows[0];
  if (site === undefined) throw new Error("conflicting site");
  return site;
}

export async function setSiteProject(orgId: string, environment: string, siteId: string, vercelProjectId: string): Promise<void> {
  const rows = await query(
    `UPDATE sites SET vercel_project_id = $4, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND site_id = $3 AND (vercel_project_id IS NULL OR vercel_project_id = $4)
      RETURNING site_id`,
    [...scope(orgId, environment), siteId, vercelProjectId]
  );
  if (rows.length === 0) throw new Error("site project conflict");
}

/** Only the owner replaces who a site is shared with. */
export async function shareOwnSite(orgId: string, environment: string, ownerMemberId: string, siteId: string, sharing: SiteSharing): Promise<SiteSharing | null> {
  const rows = await query<{ sharing: SiteSharing }>(
    `UPDATE sites SET shared_with = $5::jsonb, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND site_id = $3 AND owner_member_id = $4
      RETURNING shared_with AS "sharing"`,
    [...scope(orgId, environment), siteId, ownerMemberId, JSON.stringify(normalizeSharing(sharing))]
  );
  return rows[0]?.sharing ?? null;
}

export function siteVisibleTo(site: Pick<Site, "ownerMemberId" | "sharing">, memberId: string): boolean {
  return site.ownerMemberId === memberId || site.sharing.orgWide === true || site.sharing.members.includes(memberId);
}

/**
 * Reserves the next version for one tool call. A retry of the same call gets
 * its earlier reservation back instead of a second version.
 */
export async function reserveSiteVersion(input: {
  orgId: string; environment: string; siteId: string; sourceSessionId: string; turnId: string; callId: string;
  digest: string; files: number; bytes: number;
}, attempt = 0): Promise<SiteVersion> {
  const [orgId, environment] = scope(input.orgId, input.environment);
  const existing = await query<SiteVersion>(
    `SELECT ${VERSION_COLUMNS} FROM site_versions
      WHERE org_id = $1 AND environment = $2 AND source_session_id = $3 AND turn_id = $4 AND call_id = $5`,
    [orgId, environment, input.sourceSessionId, input.turnId, input.callId]
  );
  if (existing[0] !== undefined) {
    if (existing[0].siteId !== input.siteId || existing[0].digest !== input.digest) throw new Error("conflicting site version");
    return existing[0];
  }
  let rows: SiteVersion[];
  try {
    rows = await query<SiteVersion>(
    `INSERT INTO site_versions (org_id, environment, site_id, version, source_session_id, turn_id, call_id, digest, files, bytes)
     SELECT $1, $2, $3, COALESCE(MAX(version), 0) + 1, $4, $5, $6, $7, $8, $9
       FROM site_versions WHERE org_id = $1 AND environment = $2 AND site_id = $3
     ON CONFLICT (org_id, environment, source_session_id, turn_id, call_id) DO NOTHING
     RETURNING ${VERSION_COLUMNS}`,
    [orgId, environment, input.siteId, input.sourceSessionId, input.turnId, input.callId, input.digest, input.files, input.bytes]
    );
  } catch (cause) {
    // Another call took the same next version number at the same moment.
    if ((cause as { code?: unknown }).code !== "23505" || attempt >= 5) throw cause;
    return reserveSiteVersion(input, attempt + 1);
  }
  if (rows[0] !== undefined) return rows[0];
  return reserveSiteVersion(input, attempt + 1);
}

/** Saves the deployment as soon as it exists, so a retry waits on it instead of deploying again. */
export async function recordSiteDeployment(orgId: string, environment: string, siteId: string, version: number, deploymentId: string): Promise<void> {
  const rows = await query(
    `UPDATE site_versions SET deployment_id = $5
      WHERE org_id = $1 AND environment = $2 AND site_id = $3 AND version = $4 AND (deployment_id IS NULL OR deployment_id = $5)
      RETURNING version`,
    [...scope(orgId, environment), siteId, version, deploymentId]
  );
  if (rows.length === 0) throw new Error("site deployment conflict");
}

export async function getSiteVersion(orgId: string, environment: string, siteId: string, version: number): Promise<SiteVersion | null> {
  const rows = await query<SiteVersion>(
    `SELECT ${VERSION_COLUMNS} FROM site_versions WHERE org_id = $1 AND environment = $2 AND site_id = $3 AND version = $4`,
    [...scope(orgId, environment), siteId, version]
  );
  return rows[0] ?? null;
}

/** Records how a version's deployment ended. Going live is separate: see `withSiteLiveLock`. */
export async function finishSiteVersion(input: {
  orgId: string; environment: string; siteId: string; version: number; deploymentId: string | null; state: "ready" | "failed";
}): Promise<void> {
  const [orgId, environment] = scope(input.orgId, input.environment);
  await query(
    `UPDATE site_versions SET deployment_id = COALESCE($5, deployment_id), state = $6
      WHERE org_id = $1 AND environment = $2 AND site_id = $3 AND version = $4`,
    [orgId, environment, input.siteId, input.version, input.deploymentId, input.state]
  );
}

/**
 * Runs `work` holding the site's live-version lock, with the live version read
 * under it. Publish and restore both promote and record inside this, so the
 * saved live version always matches the last deployment the host promoted.
 */
export async function withSiteLiveLock<T>(
  orgId: string,
  environment: string,
  siteId: string,
  work: (liveVersion: number | null) => Promise<T>
): Promise<T> {
  const [o, e] = scope(orgId, environment);
  return transaction(async () => {
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`site-live:${o}:${e}:${siteId}`]);
    const rows = await query<{ live_version: number | null }>(
      "SELECT live_version FROM sites WHERE org_id = $1 AND environment = $2 AND site_id = $3",
      [o, e, siteId]
    );
    return work(rows[0]?.live_version ?? null);
  });
}

/**
 * Makes a published version live at most once, and only when no newer version
 * already is. A retried publish therefore never undoes a later restore.
 */
export async function publishSiteVersionLive(
  orgId: string,
  environment: string,
  siteId: string,
  version: number,
  promote: () => Promise<void>
): Promise<void> {
  const [o, e] = scope(orgId, environment);
  await withSiteLiveLock(o, e, siteId, async (live) => {
    const rows = await query<{ state: string; live_settled: boolean }>(
      "SELECT state, live_settled FROM site_versions WHERE org_id = $1 AND environment = $2 AND site_id = $3 AND version = $4",
      [o, e, siteId, version]
    );
    if (rows[0]?.state !== "ready" || rows[0].live_settled) return;
    if (live === null || live < version) {
      await promote();
      await setLiveSiteVersion(o, e, siteId, version);
    }
    await query(
      "UPDATE site_versions SET live_settled = true WHERE org_id = $1 AND environment = $2 AND site_id = $3 AND version = $4",
      [o, e, siteId, version]
    );
  });
}

export async function listSiteVersions(orgId: string, environment: string, siteId: string): Promise<SiteVersion[]> {
  return query<SiteVersion>(
    `SELECT ${VERSION_COLUMNS} FROM site_versions WHERE org_id = $1 AND environment = $2 AND site_id = $3 ORDER BY version DESC LIMIT 50`,
    [...scope(orgId, environment), siteId]
  );
}

/** Points the live version at an earlier ready version, for restore. */
export async function setLiveSiteVersion(orgId: string, environment: string, siteId: string, version: number): Promise<void> {
  const rows = await query(
    `UPDATE sites SET live_version = $4, updated_at = now()
      WHERE org_id = $1 AND environment = $2 AND site_id = $3
        AND EXISTS (SELECT 1 FROM site_versions v WHERE v.org_id = $1 AND v.environment = $2 AND v.site_id = $3 AND v.version = $4 AND v.state = 'ready')
      RETURNING site_id`,
    [...scope(orgId, environment), siteId, version]
  );
  if (rows.length === 0) throw new Error("site version is not ready");
}
