import { createHash, randomUUID } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
  type InteractiveAuthorizationDefinition
} from "eve/connections";
import { eveInternalHost } from "./eve-internal-connection.ts";

/**
 * A connect call that needs the person (provider sign-in, a secure key, an
 * OAuth app) parks inside its own turn on eve's native sign-in wait instead of
 * ending the turn. eve holds the call durably and re-runs that same call when
 * its callback arrives, so the work continues where it stopped: no injected
 * "continue" message, no second lookup that can miss the chat.
 *
 * This module owns the three things eve does not:
 *
 * - The outcome. eve's callback route is unauthenticated and its URL reaches
 *   the browser, so the callback only wakes the call. Whether the connection
 *   happened is read from this row, which only verified server code completes
 *   (the console routes that saved the account in Executor).
 * - The deadline. eve gives a tool-hosted sign-in no timeout; the sweep
 *   expires a wait and wakes its call, which then fails with a clear message.
 * - The card. A parked call has no tool output, so the console reads the card
 *   the call would have returned from this row.
 *
 * Rows are keyed by the call, matched to completions by (member, service):
 * the card's own Connect button starts a fresh attempt, so any verified
 * completion for that member and service finishes the wait.
 */

export const CONNECTION_WAIT_MINUTES = 30;
/**
 * A wake-up keeps retrying for about a day (backoff capped at five minutes),
 * so a deploy or an outage delays a parked call rather than stranding it.
 */
const MAX_DISPATCH_ATTEMPTS = 300;
/**
 * eve answers 404 both for a call nobody waits on any more (the person sent a
 * new message, or stopped the turn) and for a call that has not finished
 * parking yet. Only a run of consecutive 404s, spread over several seconds,
 * means the first; any other answer in between starts the run again.
 */
const NOT_PENDING_ATTEMPTS = 15;
/** The first 404s come seconds apart (a call finishing parking), later ones a minute apart (a slow one). */
const NOT_PENDING_QUICK_ATTEMPTS = 5;
const NOT_PENDING_QUICK_RETRY_MS = 3_000;
const NOT_PENDING_SLOW_RETRY_MS = 60_000;
/** A wait's row is kept this long, then pruned: by then it has long finished, expired or stopped retrying. */
const WAIT_RETENTION_DAYS = 7;
const DISPATCH_TIMEOUT_MS = 5_000;
/** Keeps a concurrent worker off a row while its post runs; longer than the post timeout. */
const DISPATCH_LEASE_MS = 10_000;
const DISPATCH_BATCH = 25;

/** When a failed wake-up is tried again; `notPending` counts consecutive 404s. */
function retryDelayMs(attempts: number, notPending: number): number {
  if (notPending > 0) return notPending < NOT_PENDING_QUICK_ATTEMPTS ? NOT_PENDING_QUICK_RETRY_MS : NOT_PENDING_SLOW_RETRY_MS;
  return Math.min(300_000, 5_000 * 2 ** (attempts - 1));
}

type Environment = Readonly<Record<string, string | undefined>>;

export type ConnectionWaitStatus = "waiting" | "completed" | "expired" | "resolved";

export interface ConnectionWait {
  readonly waitId: string;
  readonly memberId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly service: string;
  readonly card: Record<string, unknown>;
  readonly hookPath: string | null;
  readonly status: ConnectionWaitStatus;
  readonly account: string | null;
  /** The saved account's id (owner.name), when the completion named it. */
  readonly accountId: string | null;
  readonly result: Record<string, unknown> | null;
}

interface WaitRow {
  wait_id: string;
  member_id: string;
  session_id: string;
  call_id: string;
  service: string;
  card: Record<string, unknown>;
  hook_path: string | null;
  status: ConnectionWaitStatus;
  account: string | null;
  account_id: string | null;
  result: Record<string, unknown> | null;
}

const WAIT_COLUMNS = "wait_id, member_id, session_id, call_id, service, card, hook_path, status, account, account_id, result";

function wait(row: WaitRow): ConnectionWait {
  return {
    waitId: row.wait_id,
    memberId: row.member_id,
    sessionId: row.session_id,
    callId: row.call_id,
    service: row.service,
    card: row.card,
    hookPath: row.hook_path,
    status: row.status,
    account: row.account,
    accountId: row.account_id,
    result: row.result
  };
}

/**
 * eve's auth-flow key for one call. Distinct per call, so a later connect in
 * the same turn never reuses an earlier call's cached completion, and stable
 * across the re-run, so the woken call consumes its own callback.
 */
export function connectionWaitAuthKey(callId: string): string {
  return `connect-${createHash("sha256").update(callId).digest("hex").slice(0, 24)}`;
}

/** Records the card for a call about to park. Idempotent per call. */
export async function openConnectionWait(input: {
  orgId: string;
  memberId: string;
  sessionId: string;
  callId: string;
  service: string;
  card: Record<string, unknown>;
}): Promise<ConnectionWait> {
  await query(
    `INSERT INTO executor_connection_waits
      (org_id, wait_id, member_id, session_id, call_id, service, card, status, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'waiting', clock_timestamp() + ($8 || ' minutes')::interval)
      ON CONFLICT (org_id, session_id, call_id) DO NOTHING`,
    [input.orgId, randomUUID(), input.memberId, input.sessionId, input.callId, input.service,
      JSON.stringify(input.card), String(CONNECTION_WAIT_MINUTES)]
  );
  const row = await readConnectionWait(input.orgId, input.sessionId, input.callId);
  if (row === null) throw new Error("connection wait was not recorded");
  return row;
}

export async function readConnectionWait(orgId: string, sessionId: string, callId: string): Promise<ConnectionWait | null> {
  const rows = await query<WaitRow>(
    `SELECT ${WAIT_COLUMNS} FROM executor_connection_waits WHERE org_id=$1 AND session_id=$2 AND call_id=$3`,
    [orgId, sessionId, callId]
  );
  return rows[0] ? wait(rows[0]) : null;
}

/** Binds the eve callback that wakes this call. A finished wait is delivered at once. */
export async function attachConnectionWaitHook(orgId: string, waitId: string, hookPath: string): Promise<void> {
  await query(
    `UPDATE executor_connection_waits SET hook_path=$3, delivered=FALSE, dispatch_attempts=0, not_pending_attempts=0,
      next_dispatch_at=clock_timestamp(), updated_at=now()
      WHERE org_id=$1 AND wait_id=$2 AND status <> 'resolved'`,
    [orgId, waitId, hookPath]
  );
}

/**
 * Called only by verified server code after Executor saved the account:
 * finishes every open wait this member has on the service, in any chat. When
 * the caller knows whose account it saved, a card for the other scope (a
 * workspace card when a personal account was saved) keeps waiting.
 */
export async function completeConnectionWaits(
  orgId: string,
  memberId: string,
  service: string,
  account?: string | null,
  scope?: "workspace" | "personal",
  accountId?: string
): Promise<readonly string[]> {
  const rows = await query<{ wait_id: string }>(
    `UPDATE executor_connection_waits SET status='completed', account=COALESCE($4, account), account_id=COALESCE($6, account_id),
      delivered=FALSE, dispatch_attempts=0, not_pending_attempts=0, next_dispatch_at=clock_timestamp(), updated_at=now()
      WHERE org_id=$1 AND member_id=$2 AND service=$3 AND status='waiting' AND expires_at > clock_timestamp()
        AND ($5::text IS NULL OR NOT (card ? 'scope') OR card->>'scope' = $5)
      RETURNING wait_id`,
    [orgId, memberId, service, account ?? null, scope ?? null, accountId ?? null]
  );
  return rows.map(row => row.wait_id);
}

/** Recover a missed completion from durable, verified account-save receipts. */
export async function reconcileConnectionWaits(orgId: string): Promise<number> {
  const rows = await query<{ wait_id: string }>(
    `WITH saves AS (
      SELECT member_id, service, scope, account_id, NULL::text AS account, saved_at
      FROM executor_connection_saves WHERE org_id=$1
      UNION ALL
      SELECT clerk_user_id, integration,
        CASE connection_owner WHEN 'org' THEN 'workspace' ELSE 'personal' END,
        connection_owner || '.' || connection_name, account_label, updated_at
      FROM executor_key_connection_attempts WHERE org_id=$1 AND status='connected'
        AND connection_owner IS NOT NULL AND connection_name IS NOT NULL
      UNION ALL
      SELECT member_id, service,
        CASE account_owner WHEN 'org' THEN 'workspace' WHEN 'user' THEN 'personal' END,
        NULL::text, NULL::text, finished_at
      FROM executor_connection_steps WHERE org_id=$1 AND operation='connect'
        AND auth_attempt_kind='oauth' AND outcome='account_saved'
    ), matches AS (
      SELECT DISTINCT ON (w.wait_id) w.wait_id, s.account_id, s.account
      FROM executor_connection_waits w JOIN saves s ON s.member_id=w.member_id AND s.service=w.service
        AND s.saved_at >= w.created_at AND s.saved_at <= w.expires_at
        AND (NOT (w.card ? 'scope') OR w.card->>'scope'=s.scope)
      WHERE w.org_id=$1 AND w.status='waiting'
      ORDER BY w.wait_id, s.saved_at DESC, s.account_id NULLS LAST
    )
    UPDATE executor_connection_waits w SET status='completed', account=m.account, account_id=m.account_id,
      delivered=FALSE, dispatch_attempts=0, not_pending_attempts=0, next_dispatch_at=clock_timestamp(), updated_at=now()
    FROM matches m WHERE w.org_id=$1 AND w.wait_id=m.wait_id AND w.status='waiting' RETURNING w.wait_id`,
    [orgId]
  );
  return rows.length;
}

/** The woken call records what it returned, so a step retry replays it. */
export async function resolveConnectionWait(orgId: string, waitId: string, result: Record<string, unknown>): Promise<void> {
  await query(
    `UPDATE executor_connection_waits SET status='resolved', result=$3::jsonb, delivered=TRUE, updated_at=now()
      WHERE org_id=$1 AND wait_id=$2 AND status IN ('completed','resolved')`,
    [orgId, waitId, JSON.stringify(result)]
  );
}

/**
 * Cards for this member's calls still parked, or just finished, in one chat,
 * newest first, so old waits a chat left behind never hide a new card.
 */
export async function connectionWaitCards(orgId: string, memberId: string, sessionId: string): Promise<readonly {
  callId: string; service: string; status: ConnectionWaitStatus; card: Record<string, unknown>; expiresAt: string;
  result?: Record<string, unknown>;
}[]> {
  // A resolved wait carries the result its call returned, so a chat whose
  // stream has not caught up yet still draws the connected card.
  const rows = await query<{ call_id: string; service: string; status: ConnectionWaitStatus; card: Record<string, unknown>;
    expires_at: Date; result: Record<string, unknown> | null }>(
    `SELECT call_id, service, status, card, expires_at, result FROM executor_connection_waits
      WHERE org_id=$1 AND member_id=$2 AND session_id=$3
      ORDER BY created_at DESC LIMIT 50`,
    [orgId, memberId, sessionId]
  );
  return rows.map(row => ({
    callId: row.call_id, service: row.service, status: row.status, card: row.card,
    expiresAt: new Date(row.expires_at).toISOString(),
    ...(row.status === "resolved" && row.result !== null ? { result: row.result } : {})
  }));
}

/** Drops waits older than the retention window, a batch at a time. */
export async function pruneConnectionWaits(orgId: string): Promise<number> {
  await query(
    `DELETE FROM executor_connection_saves WHERE org_id=$1 AND save_id IN (
      SELECT save_id FROM executor_connection_saves
       WHERE org_id=$1 AND saved_at < now() - ($2 || ' days')::interval LIMIT 500)`,
    [orgId, String(WAIT_RETENTION_DAYS)]
  );
  const rows = await query<{ wait_id: string }>(
    `DELETE FROM executor_connection_waits WHERE org_id=$1 AND wait_id IN (
      SELECT wait_id FROM executor_connection_waits
       WHERE org_id=$1 AND created_at < now() - ($2 || ' days')::interval LIMIT 500)
      RETURNING wait_id`,
    [orgId, String(WAIT_RETENTION_DAYS)]
  );
  return rows.length;
}

/** Waits nobody finished in time end, and their calls wake to say so. */
export async function expireConnectionWaits(orgId: string): Promise<number> {
  const rows = await query<{ wait_id: string }>(
    `UPDATE executor_connection_waits SET status='expired', delivered=FALSE, dispatch_attempts=0, not_pending_attempts=0,
      next_dispatch_at=clock_timestamp(), updated_at=now()
      WHERE org_id=$1 AND status='waiting' AND expires_at <= clock_timestamp()
      RETURNING wait_id`,
    [orgId]
  );
  return rows.length;
}

/**
 * Wakes parked calls whose wait finished or expired. The callback is posted
 * server to server on the platform's own host, so neither a public base URL
 * nor a browser is involved. One pass claims a batch and posts it in
 * parallel, so it fits inside a bounded sweep. A failed post is retried with
 * backoff; a 404 is retried briefly, then taken to mean eve no longer holds
 * the call.
 */
export async function deliverConnectionWaits(
  orgId: string,
  options: { env?: Environment; fetch?: typeof globalThis.fetch; waitIds?: readonly string[] } = {}
): Promise<void> {
  const environment = options.env ?? process.env;
  const host = eveInternalHost(environment);
  if (host === null) return;
  // A protected Preview deployment admits the platform's own automation.
  const bypass = environment.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
  const fetcher = options.fetch ?? globalThis.fetch;
  const claimed = await transaction(async client => {
    const rows = (await client.query<{ wait_id: string; hook_path: string; status: ConnectionWaitStatus; dispatch_attempts: number; not_pending_attempts: number }>(
      `SELECT wait_id, hook_path, status, dispatch_attempts, not_pending_attempts FROM executor_connection_waits
        WHERE org_id=$1 AND status IN ('completed','expired') AND NOT delivered AND hook_path IS NOT NULL
          AND next_dispatch_at <= clock_timestamp() AND dispatch_attempts < $2
          AND ($4::text[] IS NULL OR wait_id = ANY($4::text[]))
        ORDER BY next_dispatch_at, wait_id LIMIT $3 FOR UPDATE SKIP LOCKED`,
      [orgId, MAX_DISPATCH_ATTEMPTS, DISPATCH_BATCH, options.waitIds === undefined ? null : [...options.waitIds]]
    )).rows;
    if (rows.length === 0) return rows;
    await client.query(
      `UPDATE executor_connection_waits SET dispatch_attempts=dispatch_attempts+1,
        next_dispatch_at=clock_timestamp() + ($3 || ' milliseconds')::interval, updated_at=now()
        WHERE org_id=$1 AND wait_id = ANY($2::text[])`,
      [orgId, rows.map(row => row.wait_id), String(DISPATCH_LEASE_MS)]
    );
    return rows;
  });
  await Promise.all(claimed.map(async row => {
    const attempts = row.dispatch_attempts + 1;
    let status: number | null = null;
    try {
      const url = new URL(row.hook_path, host);
      if (url.origin !== new URL(host).origin) throw new Error("connection wait callback left the platform host");
      const response = await fetcher(url, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(bypass ? { "x-vercel-protection-bypass": bypass } : {})
        },
        body: new URLSearchParams({ outcome: row.status }).toString()
      });
      status = response.status;
    } catch {
      status = null;
    }
    const notPending = status === 404 ? row.not_pending_attempts + 1 : 0;
    const delivered = status !== null && (status >= 200 && status < 300 || notPending >= NOT_PENDING_ATTEMPTS);
    if (delivered) {
      await query(
        `UPDATE executor_connection_waits SET delivered=TRUE, updated_at=now() WHERE org_id=$1 AND wait_id=$2`,
        [orgId, row.wait_id]
      );
      return;
    }
    await query(
      `UPDATE executor_connection_waits SET next_dispatch_at=clock_timestamp() + ($3 || ' milliseconds')::interval,
        not_pending_attempts=$4, updated_at=now()
        WHERE org_id=$1 AND wait_id=$2 AND NOT delivered`,
      [orgId, row.wait_id, String(retryDelayMs(attempts, notPending)), notPending]
    );
    console.info(JSON.stringify({ event: "connection_wait_delivery_failed", orgId, attempt: attempts, status }));
  }));
}

/**
 * Whether every one of these finished waits has woken its call. A finished
 * wait whose call has not attached its callback yet counts as not woken, so a
 * caller keeps trying while the call finishes parking.
 */
export async function connectionWaitsDelivered(orgId: string, waitIds: readonly string[]): Promise<boolean> {
  if (waitIds.length === 0) return true;
  const rows = await query<{ open: string }>(
    `SELECT count(*)::text AS open FROM executor_connection_waits
      WHERE org_id=$1 AND wait_id = ANY($2::text[]) AND status IN ('completed','expired') AND NOT delivered`,
    [orgId, [...waitIds]]
  );
  return Number(rows[0]?.open ?? "0") === 0;
}

/** The minute sweep: end overdue waits, then wake every finished one. */
export async function sweepConnectionWaits(
  orgId: string,
  options: { env?: Environment; fetch?: typeof globalThis.fetch } = {}
): Promise<void> {
  await reconcileConnectionWaits(orgId);
  await expireConnectionWaits(orgId);
  await deliverConnectionWaits(orgId, options);
  await pruneConnectionWaits(orgId);
}

/**
 * eve's interactive authorization for one parked connect call. Every method
 * reads only this call's row through `scoped`, which reopens the verified
 * tenant scope: eve runs startAuthorization outside the tool body.
 *
 * The returned token is an opaque marker, never a credential: the account's
 * credential stays in Executor, and eve keeps this marker only in memory.
 */
export function connectionWaitAuthorization(input: {
  waitId: string;
  service: string;
  displayName: string;
  challengeUrl?: string;
  scoped: <T>(work: (orgId: string) => Promise<T>) => Promise<T>;
  read: () => Promise<ConnectionWait | null>;
}): InteractiveAuthorizationDefinition<never> {
  const marker = { token: `connection-wait:${input.waitId}` };
  const finished = (row: ConnectionWait | null) => row !== null && (row.status === "completed" || row.status === "resolved");
  return defineInteractiveAuthorization({
    async getToken() {
      if (finished(await input.read())) return marker;
      throw new ConnectionAuthorizationRequiredError(input.service);
    },
    async startAuthorization({ callbackUrl }) {
      const callback = new URL(callbackUrl);
      await input.scoped(orgId => attachConnectionWaitHook(orgId, input.waitId, `${callback.pathname}${callback.search}`));
      return {
        challenge: {
          ...(input.challengeUrl ? { url: input.challengeUrl } : {}),
          displayName: input.displayName,
          instructions: `Finish connecting ${input.displayName} on the connection card in this chat.`
        }
      };
    },
    async completeAuthorization() {
      const row = await input.read();
      if (finished(row)) return marker;
      if (row?.status === "expired") {
        throw new ConnectionAuthorizationFailedError(input.service, {
          message: `The ${input.displayName} connection was not finished within ${CONNECTION_WAIT_MINUTES} minutes, so this request stopped waiting. Nothing was connected by this call. Tell the person, and call connection_connect again only if they still want to connect.`,
          reason: "sign_in_expired",
          retryable: true
        });
      }
      throw new ConnectionAuthorizationFailedError(input.service, {
        message: `The ${input.displayName} connection could not be confirmed, so this request stopped waiting. Check the saved accounts with connection_connect before claiming it is connected.`,
        reason: "sign_in_unconfirmed",
        retryable: true
      });
    }
  });
}
