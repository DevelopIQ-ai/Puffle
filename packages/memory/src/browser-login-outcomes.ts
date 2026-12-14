import { withBrowserLoginStore, browserLoginQuery, browserLoginTransaction, openBrowserLogin as open } from "./browser-login-store";
import type { BrowserLoginPhase } from "./browser-login-sessions";

import { lockBrowserLoginOwner, browserLoginMembershipActive } from "./browser-login-authority";

export interface BrowserLoginOutcomeBlocker {
  callId: string;
  origin: string;
}

interface SessionRow {
  phase: BrowserLoginPhase;
  browser_generation: string | number | null;
  stopping_generation: string | number | null;
  operation_token: string | null;
  operation_expires_at: Date | null;
  cancellation_pending: boolean;
  sealed_copy_snapshot: string | null;
  sealed_copy_versions: string | null;
  sealed_copy_removal_epochs: string | null;
  outcome_unknown_call_id: string | null;
  outcome_unknown_origin: string | null;
}

interface Copy {
  format?: unknown;
  origin?: unknown;
  account?: unknown;
}

function normalizedOrigin(value: string): { origin: string; site: string } | null {
  try {
    const url = new URL(value);
    if (!(url.protocol === "https:" || url.protocol === "http:") || url.origin !== value || url.username || url.password) return null;
    return { origin: url.origin, site: url.hostname.toLowerCase() };
  } catch { return null; }
}

function openedMap<T>(value: string | null): Record<string, T> {
  if (value === null) return {};
  try {
    const parsed: unknown = JSON.parse(open(value));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, T> : {};
  } catch { return {}; }
}

function checkedCopy(value: string | undefined, origin: string): Copy | null {
  if (value === undefined) return null;
  try {
    const copy = JSON.parse(value) as Copy;
    return copy.format === "private-saved-login-v1" && copy.origin === origin && typeof copy.account === "string" ? copy : null;
  } catch { return null; }
}

async function currentLease(client: import("pg").PoolClient, input: {
  orgId: string; sessionId: string; principalId: string; generation: number; operationToken: string;
}): Promise<SessionRow | null> {
  if (!await browserLoginMembershipActive(client, input.orgId, input.principalId)) return null;
  const rows = await client.query<SessionRow>(`SELECT phase,browser_generation,stopping_generation,operation_token,operation_expires_at,
      cancellation_pending,sealed_copy_snapshot,sealed_copy_versions,sealed_copy_removal_epochs,
      outcome_unknown_call_id,outcome_unknown_origin
    FROM tenant_browser_login_sessions WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE`,
  [input.orgId, input.sessionId, input.principalId]);
  const row = rows.rows[0];
  if (!row || row.cancellation_pending || row.stopping_generation !== null || Number(row.browser_generation) !== input.generation
      || row.operation_token !== input.operationToken || !row.operation_expires_at || row.operation_expires_at <= new Date()
      || !["available", "ready", "not_saved"].includes(row.phase)) return null;
  if (row.outcome_unknown_origin !== null && !normalizedOrigin(row.outcome_unknown_origin)) return null;
  return row;
}

async function siteStillAuthorized(client: import("pg").PoolClient, input: {
  orgId: string; principalId: string; site: string; origin: string; row: SessionRow; requireAccount?: boolean;
}): Promise<boolean> {
  const snapshot = openedMap<string>(input.row.sealed_copy_snapshot);
  const versions = openedMap<number>(input.row.sealed_copy_versions);
  const epochs = openedMap<number>(input.row.sealed_copy_removal_epochs);
  const copy = checkedCopy(snapshot[input.site], input.origin);
  const epoch = Number(epochs[input.site] ?? 0);
  if (!Number.isSafeInteger(epoch) || epoch < 0) return false;
  const rows = await client.query<{ sealed_login: string | null; confirmed_version: string | number; removal_epoch: string | number;
    removal_status: "pending" | "completed" | null }>(`SELECT sealed_login,confirmed_version,removal_epoch,removal_status
      FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
  [input.orgId, input.principalId, input.site]);
  const saved = rows.rows[0];
  if (saved?.removal_status === "pending" || Number(saved?.removal_epoch ?? 0) !== epoch
      || (saved?.removal_status === "completed" && saved.sealed_login === null)) return false;
  if (saved?.sealed_login === null || saved?.sealed_login === undefined) return snapshot[input.site] === undefined;
  const current = checkedCopy(open(saved.sealed_login), input.origin);
  if (!current) return false;
  // Version changes from an ordinary same-account save must not lose the
  // pre-attempt uncertainty fence. A fresh confirmation for another account
  // does invalidate the browser copy's authority.
  return copy === null ? !input.requireAccount && snapshot[input.site] === undefined : current.account === copy.account;
}

/** Read the owner-private blocker. The model cannot call this API directly. */
export async function browserLoginOutcomeBlocker(orgId: string, sessionId: string, principalId: string): Promise<BrowserLoginOutcomeBlocker | null> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    const rows = await browserLoginQuery<{ outcome_unknown_call_id: string | null; outcome_unknown_origin: string | null }>(
      `SELECT outcome_unknown_call_id,outcome_unknown_origin FROM tenant_browser_login_sessions
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`, [orgId, sessionId, principalId]);
    const row = rows[0];
    if (!row?.outcome_unknown_call_id || !row.outcome_unknown_origin || !normalizedOrigin(row.outcome_unknown_origin)) return null;
    return { callId: row.outcome_unknown_call_id, origin: row.outcome_unknown_origin };
  });
}

/** Persist uncertainty from one failed browser mutation while its exact lease is live. */
export async function markBrowserLoginOutcomeUnknown(input: {
  orgId: string; sessionId: string; principalId: string; generation: number; operationToken: string; callId: string; origin: string;
}): Promise<boolean> {
  return withBrowserLoginStore(input.orgId, input.principalId, async () => {
    const value = normalizedOrigin(input.origin);
    if (!value || !input.callId || input.callId.length > 200 || /[\u0000-\u001f]/u.test(input.callId)) return false;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, input.orgId, input.principalId);
      const current = await currentLease(client, input);
      if (!current || !await siteStillAuthorized(client, { ...input, ...value, row: current })) return false;
      if (current.outcome_unknown_call_id !== null) {
        return current.outcome_unknown_call_id === input.callId && current.outcome_unknown_origin === value.origin;
      }
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET outcome_unknown_call_id=$5,outcome_unknown_origin=$6
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND browser_generation=$4
          AND operation_token=$7 AND operation_expires_at>now() AND cancellation_pending=false
          AND outcome_unknown_call_id IS NULL RETURNING session_id`,
      [input.orgId, input.sessionId, input.principalId, input.generation, input.callId, value.origin, input.operationToken]);
      return updated.rowCount === 1;
    });
  });
}

/** A distinct, account-verified observation clears only the exact old call's marker. */
export async function clearBrowserLoginOutcomeUnknown(input: {
  orgId: string; sessionId: string; principalId: string; generation: number; operationToken: string;
  failedCallId: string; observationCallId: string; observedOrigin: string;
}): Promise<boolean> {
  return withBrowserLoginStore(input.orgId, input.principalId, async () => {
    const observed = normalizedOrigin(input.observedOrigin);
    if (!observed || !input.observationCallId || input.observationCallId === input.failedCallId) return false;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, input.orgId, input.principalId);
      const current = await currentLease(client, input);
      if (!current || current.outcome_unknown_call_id !== input.failedCallId || current.outcome_unknown_origin !== observed.origin
          || !await siteStillAuthorized(client, { ...input, ...observed, row: current, requireAccount: true })) return false;
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET outcome_unknown_call_id=NULL,outcome_unknown_origin=NULL
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND browser_generation=$4 AND operation_token=$5
          AND operation_expires_at>now() AND cancellation_pending=false AND outcome_unknown_call_id=$6
          AND outcome_unknown_origin=$7 RETURNING session_id`,
      [input.orgId, input.sessionId, input.principalId, input.generation, input.operationToken,
        input.failedCallId, observed.origin]);
      return updated.rowCount === 1;
    });
  });
}

/** Clear a pre-dispatch marker only after the entire same call is known to have succeeded. */
export async function clearKnownBrowserLoginOutcome(input: {
  orgId: string; sessionId: string; principalId: string; generation: number; operationToken: string; callId: string; origin: string;
}): Promise<boolean> {
  return withBrowserLoginStore(input.orgId, input.principalId, async () => {
    const value = normalizedOrigin(input.origin);
    if (!value || !input.callId) return false;
    return browserLoginTransaction(async client => {
      await lockBrowserLoginOwner(client, input.orgId, input.principalId);
      const current = await currentLease(client, input);
      if (!current || current.outcome_unknown_call_id !== input.callId || current.outcome_unknown_origin !== value.origin
          || !await siteStillAuthorized(client, { ...input, ...value, row: current })) return false;
      const updated = await client.query(`UPDATE tenant_browser_login_sessions SET outcome_unknown_call_id=NULL,outcome_unknown_origin=NULL
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND browser_generation=$4 AND operation_token=$5
          AND operation_expires_at>now() AND cancellation_pending=false AND outcome_unknown_call_id=$6
          AND outcome_unknown_origin=$7 RETURNING session_id`,
      [input.orgId, input.sessionId, input.principalId, input.generation, input.operationToken, input.callId, value.origin]);
      return updated.rowCount === 1;
    });
  });
}
