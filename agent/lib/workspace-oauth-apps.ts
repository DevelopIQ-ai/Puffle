import { createHash } from "node:crypto";
import { open, query, seal, transaction } from "@puffle/memory";

/**
 * A provider OAuth app one member supplied that every member of the workspace
 * may sign in through, for registrations that declare `workspaceClient`.
 * Each person still authorizes their own account; only the app is shared.
 *
 * A pasted client is staged against its sign-in attempt and becomes the
 * workspace's app only once a sign-in with it completes, so a mistyped secret
 * never becomes the default. A shared app the provider later rejects as an
 * invalid client is retired, and the next Connect asks for one again.
 *
 * The secret is sealed under the deployment config key, opened only in the
 * runtime process, and handed only to the Executor sign-in of the reviewed
 * provider definition. It never reaches the browser, the model or memory.
 */
export interface WorkspaceOAuthApp {
  readonly clientId: string;
  readonly clientSecret: string;
}

const ATTEMPT_TTL = "1 day";
/** One entry per issued authorization, keyed by its provider state, so a
 * later attempt on the same connection can never be credited to an earlier one. */
const attemptEntry = (providerState: string) => `attempt:${createHash("sha256").update(providerState).digest("hex")}`;

function opened(sealed: string): string | null {
  try { return open(sealed); } catch { return null; }
}

/** The workspace's proven app for this integration, if one is saved. */
export async function workspaceOAuthApp(orgId: string, integration: string): Promise<WorkspaceOAuthApp | null> {
  const rows = await query<{ client_id: string; sealed_client_secret: string }>(
    `SELECT client_id, sealed_client_secret FROM executor_workspace_oauth_apps
      WHERE org_id=$1 AND integration=$2 AND entry='active'`,
    [orgId, integration]
  );
  const row = rows[0];
  if (row === undefined) return null;
  // A row sealed under another key cannot be used; ask for the app again.
  const clientSecret = opened(row.sealed_client_secret);
  return clientSecret === null ? null : { clientId: row.client_id, clientSecret };
}

/** Records which client an issued authorization uses, keyed by its provider state. */
export async function stageWorkspaceOAuthApp(
  orgId: string,
  integration: string,
  providerState: string,
  app: WorkspaceOAuthApp,
  savedBy: string
): Promise<void> {
  await query(
    `DELETE FROM executor_workspace_oauth_apps
      WHERE org_id=$1 AND integration=$2 AND entry LIKE 'attempt:%' AND created_at < now() - interval '${ATTEMPT_TTL}'`,
    [orgId, integration]
  );
  await query(
    `INSERT INTO executor_workspace_oauth_apps (org_id, integration, entry, client_id, sealed_client_secret, saved_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (org_id, integration, entry) DO UPDATE
       SET client_id=EXCLUDED.client_id, sealed_client_secret=EXCLUDED.sealed_client_secret,
           saved_by=EXCLUDED.saved_by, created_at=now()`,
    [orgId, integration, attemptEntry(providerState), app.clientId, seal(app.clientSecret), savedBy]
  );
}

/**
 * A completed sign-in proves its client: it becomes the workspace's app,
 * unless a client staged later has already been proven. The active row keeps
 * the staging time of the attempt that proved it, so a retried callback of an
 * older attempt can never restore an app someone has since repaired.
 */
export async function promoteWorkspaceOAuthApp(orgId: string, integration: string, providerState: string): Promise<void> {
  await transaction(async client => {
    const staged = await client.query<{ client_id: string; sealed_client_secret: string; saved_by: string; created_at: Date }>(
      `DELETE FROM executor_workspace_oauth_apps WHERE org_id=$1 AND integration=$2 AND entry=$3
       RETURNING client_id, sealed_client_secret, saved_by, created_at`,
      [orgId, integration, attemptEntry(providerState)]
    );
    const row = staged.rows[0];
    if (row === undefined) return;
    await client.query(
      `INSERT INTO executor_workspace_oauth_apps (org_id, integration, entry, client_id, sealed_client_secret, saved_by, created_at)
       VALUES ($1, $2, 'active', $3, $4, $5, $6)
       ON CONFLICT (org_id, integration, entry) DO UPDATE
         SET client_id=EXCLUDED.client_id, sealed_client_secret=EXCLUDED.sealed_client_secret,
             saved_by=EXCLUDED.saved_by, created_at=EXCLUDED.created_at
         WHERE executor_workspace_oauth_apps.created_at <= EXCLUDED.created_at`,
      [orgId, integration, row.client_id, row.sealed_client_secret, row.saved_by, row.created_at]
    );
  });
}

/**
 * A failed sign-in drops its staged client. When the provider rejected the
 * client itself and it is still exactly the workspace's app, same ID and same
 * secret, that app is retired too, so the next Connect asks for a working one
 * instead of failing the same way, and other open attempts with that same
 * client are dropped. A late failure of an attempt made with an older secret
 * never retires an app someone has since repaired.
 */
export async function settleFailedWorkspaceOAuthApp(
  orgId: string,
  integration: string,
  providerState: string,
  clientRejected: boolean
): Promise<void> {
  await transaction(async client => {
    const staged = await client.query<{ client_id: string; sealed_client_secret: string }>(
      `DELETE FROM executor_workspace_oauth_apps WHERE org_id=$1 AND integration=$2 AND entry=$3
       RETURNING client_id, sealed_client_secret`,
      [orgId, integration, attemptEntry(providerState)]
    );
    const row = staged.rows[0];
    if (row === undefined || !clientRejected) return;
    const active = await client.query<{ client_id: string; sealed_client_secret: string }>(
      `SELECT client_id, sealed_client_secret FROM executor_workspace_oauth_apps
        WHERE org_id=$1 AND integration=$2 AND entry='active' FOR UPDATE`,
      [orgId, integration]
    );
    const current = active.rows[0];
    if (current === undefined || current.client_id !== row.client_id) return;
    const rejected = opened(row.sealed_client_secret);
    if (rejected === null || rejected !== opened(current.sealed_client_secret)) return;
    await client.query(
      `DELETE FROM executor_workspace_oauth_apps WHERE org_id=$1 AND integration=$2 AND entry='active'`,
      [orgId, integration]
    );
    // Other attempts still open with the same rejected client must not
    // restore it if their callback is retried later.
    const pending = await client.query<{ entry: string; sealed_client_secret: string }>(
      `SELECT entry, sealed_client_secret FROM executor_workspace_oauth_apps
        WHERE org_id=$1 AND integration=$2 AND entry LIKE 'attempt:%' AND client_id=$3 FOR UPDATE`,
      [orgId, integration, row.client_id]
    );
    const sameClient = pending.rows.filter(attempt => opened(attempt.sealed_client_secret) === rejected).map(attempt => attempt.entry);
    if (sameClient.length > 0) {
      await client.query(
        `DELETE FROM executor_workspace_oauth_apps WHERE org_id=$1 AND integration=$2 AND entry = ANY($3::text[])`,
        [orgId, integration, sameClient]
      );
    }
  });
}
