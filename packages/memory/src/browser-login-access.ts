import { withBrowserLoginStore, browserLoginQuery, browserLoginTransaction } from "./browser-login-store";
import { randomUUID } from "node:crypto";

import { lockBrowserLoginOwner } from "./browser-login-authority";

export interface BrowserLoginAccessProblem {
  problemId: string;
  origin: string;
  firstFailureToken: string;
  confirmedVersion: number;
  removalEpoch: number;
  createdAt: Date;
  resolvedAt: Date | null;
  currentConfirmedVersion: number;
  currentRemovalEpoch: number;
  removalStatus: "pending" | "completed" | null;
  hasSavedCopy: boolean;
}

interface ProblemRow {
  reuse_unsupported?: boolean;
  pending_intent_token?: string | null;
  access_problem_id: string | null;
  access_problem_origin: string | null;
  access_problem_first_failure_token: string | null;
  access_problem_confirmed_version: string | number | null;
  access_problem_removal_epoch: string | number | null;
  access_problem_created_at: Date | null;
  access_problem_resolved_at: Date | null;
  confirmed_version: string | number;
  removal_epoch: string | number;
  removal_status: "pending" | "completed" | null;
  sealed_login: string | null;
};

function siteForOrigin(value: string): { origin: string; site: string } {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.origin !== value || value.length > 300) {
    throw new Error("invalid browser login origin");
  }
  return { origin: url.origin, site: url.hostname.toLowerCase() };
}

function identity(value: string, name: string): string {
  if (!value.trim() || value.length > 200 || /[\u0000-\u001f]/u.test(value)) throw new Error(`invalid ${name}`);
  return value;
}

function problemFromRow(row: ProblemRow): BrowserLoginAccessProblem | null {
  if (!row.access_problem_id || !row.access_problem_origin || !row.access_problem_first_failure_token
      || row.access_problem_confirmed_version === null || row.access_problem_removal_epoch === null
      || row.access_problem_created_at === null) return null;
  return {
    problemId: row.access_problem_id,
    origin: row.access_problem_origin,
    firstFailureToken: row.access_problem_first_failure_token,
    confirmedVersion: Number(row.access_problem_confirmed_version),
    removalEpoch: Number(row.access_problem_removal_epoch),
    createdAt: row.access_problem_created_at,
    resolvedAt: row.access_problem_resolved_at,
    currentConfirmedVersion: Number(row.confirmed_version),
    currentRemovalEpoch: Number(row.removal_epoch),
    removalStatus: row.removal_status,
    hasSavedCopy: row.sealed_login !== null
  };
}

async function readProblemRow(orgId: string, principalId: string, site: string, lock = false): Promise<ProblemRow | null> {
  const rows = await browserLoginQuery<ProblemRow>(`SELECT access_problem_id,access_problem_origin,
      access_problem_first_failure_token,access_problem_confirmed_version,access_problem_removal_epoch,
      access_problem_created_at,access_problem_resolved_at,confirmed_version,removal_epoch,removal_status,sealed_login
    FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3${lock ? " FOR UPDATE" : ""}`,
  [identity(orgId, "org id"), identity(principalId, "principal id"), site]);
  return rows[0] ?? null;
}

/**
 * Record the first failure for the exact confirmed website copy used by a
 * browser. A retry from a stale browser cannot reopen a problem after Done or
 * removal has advanced the saved-copy version or removal epoch.
 */
export async function raiseBrowserLoginAccessProblem(input: {
  orgId: string;
  principalId: string;
  origin: string;
  failureToken: string;
  expectedConfirmedVersion: number;
  expectedRemovalEpoch: number;
}): Promise<{ problemId: string; created: boolean; confirmedVersion: number; removalEpoch: number } | null> {
  return withBrowserLoginStore(input.orgId, input.principalId, async () => {
    const { origin, site } = siteForOrigin(input.origin);
    const orgId = identity(input.orgId, "org id");
    const principalId = identity(input.principalId, "principal id");
    const failureToken = identity(input.failureToken, "failure token");
    if (!Number.isSafeInteger(input.expectedConfirmedVersion) || input.expectedConfirmedVersion < 1
        || !Number.isSafeInteger(input.expectedRemovalEpoch) || input.expectedRemovalEpoch < 0) return null;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, orgId, principalId);
      const rows = await client.query<ProblemRow>(`SELECT access_problem_id,access_problem_origin,
          access_problem_first_failure_token,access_problem_confirmed_version,access_problem_removal_epoch,
          access_problem_created_at,access_problem_resolved_at,confirmed_version,removal_epoch,removal_status,sealed_login,pending_intent_token,
          (reuse_unsupported_confirmed_version=confirmed_version
            AND reuse_unsupported_removal_epoch=removal_epoch
            AND reuse_unsupported_intent_version=intent_version) IS TRUE AS reuse_unsupported
        FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
      [orgId, principalId, site]);
      const row = rows.rows[0];
      if (!row || row.sealed_login === null || row.removal_status === "pending" || row.reuse_unsupported || row.pending_intent_token
          || Number(row.confirmed_version) !== input.expectedConfirmedVersion
          || Number(row.removal_epoch) !== input.expectedRemovalEpoch) return null;
      if (row.access_problem_id && row.access_problem_origin === origin && row.access_problem_resolved_at === null
          && Number(row.access_problem_removal_epoch) === input.expectedRemovalEpoch) {
        return { problemId: row.access_problem_id, created: false,
          confirmedVersion: input.expectedConfirmedVersion, removalEpoch: input.expectedRemovalEpoch };
      }
      const problemId = randomUUID();
      const written = await client.query(`UPDATE tenant_person_browser_logins SET access_problem_id=$4,access_problem_origin=$5,
          access_problem_first_failure_token=$6,access_problem_confirmed_version=$7,access_problem_removal_epoch=$8,
          access_problem_created_at=now(),access_problem_resolved_at=NULL,updated_at=now()
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 AND confirmed_version=$7
          AND removal_epoch=$8 AND removal_status IS DISTINCT FROM 'pending' AND sealed_login IS NOT NULL
        RETURNING access_problem_id`,
      [orgId, principalId, site, problemId, origin, failureToken, input.expectedConfirmedVersion, input.expectedRemovalEpoch]);
      return written.rowCount === 1 ? { problemId, created: true,
        confirmedVersion: input.expectedConfirmedVersion, removalEpoch: input.expectedRemovalEpoch } : null;
    });
  });
}

/** Current owner-scoped site problem and the authority versions it is bound to. */
export async function browserLoginAccessProblem(orgId: string, principalId: string, origin: string): Promise<BrowserLoginAccessProblem | null> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const { site } = siteForOrigin(origin);
    const row = await readProblemRow(identity(orgId, "org id"), identity(principalId, "principal id"), site);
    return row ? problemFromRow(row) : null;
  });
}

/** Confirm that the owner-only Done transaction resolved this exact problem. */
export async function resolveBrowserLoginAccessProblem(input: {
  orgId: string;
  principalId: string;
  origin: string;
  problemId: string;
  expectedRemovalEpoch: number;
}): Promise<boolean> {
  return withBrowserLoginStore(input.orgId, input.principalId, async () => {
    const { origin, site } = siteForOrigin(input.origin);
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, identity(input.orgId, "org id"), identity(input.principalId, "principal id"));
      const rows = await client.query<ProblemRow>(`SELECT access_problem_id,access_problem_origin,
          access_problem_first_failure_token,access_problem_confirmed_version,access_problem_removal_epoch,
          access_problem_created_at,access_problem_resolved_at,confirmed_version,removal_epoch,removal_status,sealed_login
        FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
      [identity(input.orgId, "org id"), identity(input.principalId, "principal id"), site]);
      const row = rows.rows[0];
      if (!row || row.access_problem_id !== identity(input.problemId, "problem id") || row.access_problem_origin !== origin
          || Number(row.access_problem_removal_epoch) !== input.expectedRemovalEpoch
          || Number(row.removal_epoch) !== input.expectedRemovalEpoch || row.removal_status === "pending"
          || row.sealed_login === null || row.access_problem_resolved_at === null
          || Number(row.confirmed_version) <= Number(row.access_problem_confirmed_version)) return false;
      return true;
    });
  });
}
