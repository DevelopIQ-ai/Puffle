import { createHash, randomBytes } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import type { ManagedOAuthClient } from "./executor-oauth-public.ts";

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const MAX_OAUTH_STATE_LENGTH = 4096;

/**
 * App credentials only. Customer access and refresh tokens stay in Executor.
 * Operators inject these from their secret store into the trusted runtime.
 * The credentials a registration's declared managed client resolves to, or
 * null when they are unset or the callback is not one an operator registered.
 * The callback allowlist is always explicit, since a token must never be sent
 * to a redirect nobody registered.
 */
export function managedOAuthClientCredentials(client: ManagedOAuthClient, callback: string | null, env: NodeJS.ProcessEnv = process.env) {
  const clientId = env[`PUFFLE_${client.env}_OAUTH_CLIENT_ID`]?.trim();
  const clientSecret = env[`PUFFLE_${client.env}_OAUTH_CLIENT_SECRET`]?.trim();
  const redirects = (env[`PUFFLE_${client.env}_OAUTH_REDIRECT_URIS`] ?? "").split(",").map(value => value.trim()).filter(Boolean);
  if (!clientId || !clientSecret || !callback || !redirects.includes(callback)) return null;
  return { clientId, clientSecret };
}

export interface ExecutorOAuthState {
  integration: string;
  executorState: string;
  connectionName: string;
  connectionOwner: "org" | "user";
  bindingId?: string;
}

function validState(state: string | null): state is string {
  return state !== null && state.length > 0 && state.length <= MAX_OAUTH_STATE_LENGTH;
}

function stateHash(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export { executorOAuthCallbackUrl, type ManagedOAuthClient } from "./executor-oauth-public.ts";

/** A stable client name reserved for this integration and Puffle deployment. */
export function executorOAuthClientSlug(integration: string, callbackUrl: string | null): string {
  const suffix = createHash("sha256")
    .update(`${integration}\u0000${callbackUrl ?? "unconfigured"}`)
    .digest("hex")
    .slice(0, 24);
  return `puffle-callback-${suffix}`;
}

/** A staged app revision that cannot become the default before activation. */
export function executorOAuthClientCandidateSlug(baseSlug: string, revision: number): string {
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > 9_999_999_999) {
    throw new Error("invalid OAuth client revision");
  }
  return `${baseSlug}-p${String(revision).padStart(10, "0")}-${randomBytes(4).toString("hex")}`;
}

function validClientSlug(baseSlug: string, clientSlug: string): boolean {
  return clientSlug === baseSlug
    || new RegExp(`^${baseSlug}-(?:v|p)\\d{10}-[a-f0-9]{8}$`, "u").test(clientSlug);
}

/** One database lock shared by OAuth app preparation, recovery and activation. */
export function executorOAuthClientLockKey(orgId: string, callbackClientSlug: string): string {
  return `executor-oauth-app:${orgId}:${callbackClientSlug}`;
}

/** The last OAuth app revision whose sign-in preparation completed. */
export async function activeExecutorOAuthClient(
  orgId: string,
  integration: string,
  callbackClientSlug: string
): Promise<string | null> {
  const rows = await query<{ active_client_slug: string }>(
    `SELECT active_client_slug
       FROM executor_oauth_app_clients
      WHERE org_id=$1 AND integration=$2 AND callback_client_slug=$3
      LIMIT 1`,
    [orgId, integration, callbackClientSlug]
  );
  const clientSlug = rows[0]?.active_client_slug;
  return clientSlug !== undefined && validClientSlug(callbackClientSlug, clientSlug) ? clientSlug : null;
}

/** Forget a selection only when it still names the client Executor could not find. */
export async function forgetActiveExecutorOAuthClient(
  orgId: string,
  integration: string,
  callbackClientSlug: string,
  activeClientSlug: string
): Promise<void> {
  await query(
    `DELETE FROM executor_oauth_app_clients
      WHERE org_id=$1 AND integration=$2 AND callback_client_slug=$3 AND active_client_slug=$4`,
    [orgId, integration, callbackClientSlug, activeClientSlug]
  );
}

/** Promote a prepared revision without letting an older concurrent save win later. */
export async function activateExecutorOAuthClient(
  orgId: string,
  integration: string,
  callbackClientSlug: string,
  clientSlug: string,
  revision: number
): Promise<void> {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/u.test(integration)
    || !validClientSlug(callbackClientSlug, clientSlug)
    || !Number.isSafeInteger(revision)
    || revision < 1
    || revision > 9_999_999_999
  ) throw new Error("invalid OAuth client activation");
  await transaction(async (database) => {
    await database.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      executorOAuthClientLockKey(orgId, callbackClientSlug)
    ]);
    await database.query(
      `INSERT INTO executor_oauth_app_clients
         (org_id, integration, callback_client_slug, active_client_slug, revision, updated_at)
       VALUES ($1,$2,$3,$4,$5,now())
       ON CONFLICT (org_id, integration, callback_client_slug) DO UPDATE SET
         active_client_slug=EXCLUDED.active_client_slug,
         revision=EXCLUDED.revision,
         updated_at=now()
       WHERE executor_oauth_app_clients.revision < EXCLUDED.revision`,
      [orgId, integration, callbackClientSlug, clientSlug, revision]
    );
  });
}

/**
 * Remember the executor's private completion state under the state visible to
 * the provider. The browser value is hashed and the row is short-lived.
 */
export async function rememberExecutorOAuthState(
  orgId: string,
  clerkUserId: string,
  integration: string,
  providerState: string,
  executorState: string,
  connectionName: string,
  connectionOwner: "org" | "user",
  bindingId?: string
): Promise<void> {
  if (
    !validState(providerState)
    || !validState(executorState)
    || !/^[A-Za-z0-9_-]{1,64}$/u.test(connectionName)
  ) throw new Error("invalid OAuth state");
  // Expired rows are evidence for recovery; an in-flight completion must also
  // remain distinguishable from a link that was never submitted.
  await query(
    `INSERT INTO executor_oauth_connection_states
       (org_id, provider_state_hash, clerk_user_id, integration, executor_state, connection_name, connection_owner, expires_at, binding_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8 / 1000.0),$9)
     ON CONFLICT (org_id, provider_state_hash) DO UPDATE SET
       integration=EXCLUDED.integration,
       executor_state=EXCLUDED.executor_state,
       connection_name=EXCLUDED.connection_name,
       connection_owner=EXCLUDED.connection_owner,
       binding_id=EXCLUDED.binding_id,
       expires_at=EXCLUDED.expires_at
     WHERE executor_oauth_connection_states.clerk_user_id=EXCLUDED.clerk_user_id`,
    [
      orgId,
      stateHash(providerState),
      clerkUserId,
      integration,
      executorState,
      connectionName,
      connectionOwner,
      Date.now() + OAUTH_STATE_TTL_MS,
      bindingId ?? null
    ]
  );
}

/** Read a fresh callback for the same verified workspace and user. */
export async function executorOAuthState(
  orgId: string,
  clerkUserId: string,
  providerState: string | null,
  claim = false
): Promise<ExecutorOAuthState | null> {
  if (!validState(providerState)) return null;
  const rows = await query<{
    integration: string;
    executor_state: string;
    connection_name: string;
    connection_owner: "org" | "user";
    binding_id: string | null;
  }>(
    claim ? `UPDATE executor_oauth_connection_states SET completion_started=TRUE,completion_in_progress=TRUE
      WHERE org_id=$1 AND provider_state_hash=$2 AND clerk_user_id=$3 AND expires_at > now() AND NOT completion_in_progress
      RETURNING integration, executor_state, connection_name, connection_owner, binding_id` :
    `SELECT integration, executor_state, connection_name, connection_owner, binding_id
       FROM executor_oauth_connection_states
      WHERE org_id=$1 AND provider_state_hash=$2 AND clerk_user_id=$3 AND expires_at > now()
      LIMIT 1`,
    [orgId, stateHash(providerState), clerkUserId]
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        integration: row.integration,
        executorState: row.executor_state,
        connectionName: row.connection_name,
        connectionOwner: row.connection_owner,
        ...(row.binding_id ? { bindingId: row.binding_id } : {})
      };
}

/** Whether any member of this org still holds a live sign-in for the service.
 * A pending callback binds a connection on the deployed app, so a redeploy
 * that replaces the app would strand the member's in-flight authorization. */
export async function pendingExecutorOAuthSignIn(
  orgId: string,
  integration: string,
  bindingPrefix: string
): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(integration)) return false;
  const rows = await query<{ provider_state_hash: string }>(
    `SELECT provider_state_hash FROM executor_oauth_connection_states
      WHERE org_id=$1 AND integration=$2 AND expires_at > now()
        AND (binding_id=$3 OR binding_id LIKE $4)
      LIMIT 1`,
    [orgId, integration, bindingPrefix, `${bindingPrefix}:%`]
  );
  return rows.length > 0;
}

/** Release the callback's concurrency lock, retaining the fact a write started.
 * Retrying the same OAuth state is different from creating another sign-in. */
export async function releaseExecutorOAuthCompletion(orgId: string, clerkUserId: string, providerState: string | null): Promise<void> {
  if (!validState(providerState)) return;
  await query(`UPDATE executor_oauth_connection_states SET completion_in_progress=FALSE
    WHERE org_id=$1 AND clerk_user_id=$2 AND provider_state_hash=$3`, [orgId, clerkUserId, stateHash(providerState)]);
}

/** Remove a callback only after it reached a terminal result. */
export async function forgetExecutorOAuthState(
  orgId: string,
  clerkUserId: string,
  providerState: string | null
): Promise<void> {
  if (!validState(providerState)) return;
  await query(
    `DELETE FROM executor_oauth_connection_states
      WHERE org_id=$1 AND provider_state_hash=$2 AND clerk_user_id=$3`,
    [orgId, stateHash(providerState), clerkUserId]
  );
}
