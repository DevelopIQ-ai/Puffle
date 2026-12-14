import { browserLoginMembershipActive } from "./browser-login-authority";
import { withBrowserLoginStore, browserLoginTransaction, openBrowserLogin as open } from "./browser-login-store";

export interface BrowserLoginContinuationIdentity {
  orgId: string;
  sessionId: string;
  principalId: string;
  revision: number;
  deliveryId: string;
}
export interface BrowserLoginContinuationClaim {
  status: "invalid" | "claimed" | "pending" | "accepted";
  deliveryId: string;
  createdAt: Date;
}

/** A revision owns one dispatch attempt. Pending claims never expire: Eve's
 * ordinary messages do not deduplicate delivery IDs, so a lease retry could
 * execute the paused task twice after an ambiguous transport failure. */
export async function claimBrowserLoginContinuation(input: BrowserLoginContinuationIdentity): Promise<BrowserLoginContinuationClaim> {
  return withBrowserLoginStore(input.orgId, input.principalId, () => browserLoginTransaction(async client => {
    const invalid: BrowserLoginContinuationClaim = { status: "invalid", deliveryId: input.deliveryId, createdAt: new Date() };
    if (!Number.isSafeInteger(input.revision) || input.revision < 1 || !await browserLoginMembershipActive(client, input.orgId, input.principalId)) return invalid;
    const session = await client.query<{ phase: string; revision: string | number; resume_revision: string | number | null; sealed_challenge: string | null }>(`SELECT phase,revision,resume_revision,sealed_challenge FROM tenant_browser_login_sessions
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3
        AND phase NOT IN ('cancelled','private','checking') AND cancellation_pending=false FOR UPDATE`,
    [input.orgId,input.sessionId,input.principalId]);
    if (session.rowCount !== 1) return invalid;
    const current = session.rows[0]!;
    if (current.resume_revision !== null && Number(current.resume_revision) !== input.revision) return invalid;
    const parameters = [input.orgId,input.sessionId,input.principalId,input.revision];
    const previous = await client.query<{ status: "pending" | "accepted"; delivery_id: string; created_at: Date }>(
      `SELECT status,delivery_id,created_at FROM tenant_browser_login_continuations
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND revision=$4`, parameters);
    // The resumed task can advance browser state before its HTTP response is
    // recovered. That never creates another dispatch or invalidates its receipt.
    if (previous.rows[0]) {
      const row = previous.rows[0];
      return { status: row.status, deliveryId: row.delivery_id, createdAt: row.created_at };
    }
    // Preserve existing receipts, including legacy ones. A saved login already
    // handled by its model turn must not create a new console continuation.
    try { if (current.sealed_challenge && JSON.parse(open(current.sealed_challenge)).modelManaged === true) return invalid; }
    catch { return invalid; }
    if (!(["verifying", "ready"].includes(current.phase)) || Number(current.resume_revision ?? current.revision) !== input.revision) return invalid;
    const inserted = await client.query<{ status: "pending"; delivery_id: string; created_at: Date }>(`INSERT INTO tenant_browser_login_continuations
      (org_id,session_id,principal_id,revision,delivery_id) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (org_id,session_id,principal_id,revision) DO NOTHING RETURNING status,delivery_id,created_at`,
    [input.orgId,input.sessionId,input.principalId,input.revision,input.deliveryId]);
    if (inserted.rows[0]) {
      const row = inserted.rows[0];
      return { status: "claimed", deliveryId: row.delivery_id, createdAt: row.created_at };
    }
    const receipt = await client.query<{ status: "pending" | "accepted"; delivery_id: string; created_at: Date }>(
      `SELECT status,delivery_id,created_at FROM tenant_browser_login_continuations
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND revision=$4`,
    [input.orgId,input.sessionId,input.principalId,input.revision]);
    const row = receipt.rows[0]!;
    return { status: row.status, deliveryId: row.delivery_id, createdAt: row.created_at };
  }));
}

export async function finishBrowserLoginContinuation(input: BrowserLoginContinuationIdentity): Promise<boolean> {
  return withBrowserLoginStore(input.orgId, input.principalId, () => browserLoginTransaction(async client => {
    const result = await client.query(`UPDATE tenant_browser_login_continuations SET status='accepted'
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND revision=$4 AND delivery_id=$5`,
    [input.orgId,input.sessionId,input.principalId,input.revision,input.deliveryId]);
    return result.rowCount === 1;
  }));
}

/** Queued HTTP acceptance does not authorize work after a later cancellation.
 * Read the receipt and current authority together before every resumed model call. */
export async function browserLoginContinuationCurrent(input: BrowserLoginContinuationIdentity): Promise<boolean> {
  return withBrowserLoginStore(input.orgId,input.principalId,() => browserLoginTransaction(async client => {
    if (!await browserLoginMembershipActive(client,input.orgId,input.principalId)) return false;
    const result = await client.query(`SELECT 1 FROM tenant_browser_login_sessions AS session
      JOIN tenant_browser_login_continuations AS receipt ON receipt.org_id=session.org_id
        AND receipt.session_id=session.session_id AND receipt.principal_id=session.principal_id
      WHERE session.org_id=$1 AND session.session_id=$2 AND session.principal_id=$3
        AND session.phase NOT IN ('cancelled','private','checking') AND session.cancellation_pending=false
        AND (session.resume_revision IS NULL OR session.resume_revision=$4)
        AND receipt.revision=$4 AND receipt.delivery_id=$5`,
    [input.orgId,input.sessionId,input.principalId,input.revision,input.deliveryId]);
    return result.rowCount === 1;
  }));
}

/** Only a definitive preacceptance refusal may release the exact pending claim. */
export async function releaseBrowserLoginContinuation(input: BrowserLoginContinuationIdentity): Promise<boolean> {
  return withBrowserLoginStore(input.orgId, input.principalId, () => browserLoginTransaction(async client => {
    const result = await client.query(`DELETE FROM tenant_browser_login_continuations
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND revision=$4 AND delivery_id=$5 AND status='pending'`,
    [input.orgId,input.sessionId,input.principalId,input.revision,input.deliveryId]);
    return result.rowCount === 1;
  }));
}
