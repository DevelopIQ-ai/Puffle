/**
 * Transaction identity and bounded lock-wait diagnostics.
 *
 * Scope: an invocation-scoped verified context (`withDatabaseDiagnostics`),
 * an opaque ID per owned transaction, a start record emitted before work so a
 * stalled process can still be correlated, a finish record with an honest
 * outcome, and one bounded blocker snapshot taken through a separate observer
 * connection before the lock deadline fires.
 *
 * Nothing here may change database behavior: sinks emit synchronously and
 * best-effort, observer failures surface as `db_diagnostic_unavailable`, and
 * no raw SQL, parameters, URLs, credentials, or exception text ever leaves
 * this module.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

export const SLOW_WAIT_TRIGGER_MS = 500;
export const OBSERVER_ATTEMPT_INTERVAL_MS = 5_000;
export const OBSERVER_BUDGET_MS = 250;
export const MAX_BLOCKER_ROWS = 8;

export type DatabaseStoreKind = "tenant" | "control";

/**
 * Verified database binding for diagnostics. `connectionString` is the
 * pool-ready string the caller already uses for the database; it is a binding
 * input only and is never emitted.
 */
export interface DatabaseDiagnosticsContext {
  readonly store: DatabaseStoreKind;
  readonly connectionString: string;
  readonly orgId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly deploymentId?: string | undefined;
}

export interface DiagnosticSink {
  /** synchronous and best-effort; throws are absorbed by the caller */
  emit(event: DatabaseDiagnosticEvent): void;
}

export interface BlockerIdentity {
  readonly pid: number;
  readonly backendStart: string | null;
  readonly xactStart: string | null;
  readonly xactAgeMs: number | null;
  readonly state: string | null;
  readonly waitEventType: string | null;
  readonly waitEvent: string | null;
  readonly lockType: string | null;
  readonly lockMode: string | null;
}

export interface DatabaseDiagnosticEvent {
  readonly version: 1;
  readonly event:
    | "db_transaction_started"
    | "db_transaction_finished"
    | "db_lock_wait"
    | "db_diagnostic_unavailable";
  readonly store: DatabaseStoreKind;
  readonly operation: string;
  readonly transactionId: string;
  readonly orgId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly deploymentId?: string | undefined;
  readonly backendPid?: number | undefined;
  readonly backendStart?: string | undefined;
  readonly xactStart?: string | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly lockTimeoutMs?: number | undefined;
  readonly elapsedMs?: number | undefined;
  readonly outcome?: "committed" | "rolled_back" | "cleanup_failed" | "failed" | undefined;
  readonly sqlstate?: string | undefined;
  readonly phase?: string | undefined;
  readonly reason?: string | undefined;
  readonly status?: "blocked" | "no_current_blocker" | "unavailable" | undefined;
  readonly blockers?: readonly BlockerIdentity[] | undefined;
}

interface DiagnosticsScope {
  readonly context: DatabaseDiagnosticsContext;
  readonly sink: DiagnosticSink;
}

const diagnosticsScope = new AsyncLocalStorage<DiagnosticsScope>();

/** Establishes the verified context for trusted work; nested scopes replace, never inherit. */
export function withDatabaseDiagnostics<T>(
  context: DatabaseDiagnosticsContext,
  sink: DiagnosticSink,
  work: () => Promise<T>
): Promise<T> {
  if (typeof context?.connectionString !== "string" || context.connectionString.length === 0) {
    // Missing or conflicting binding must not change the work's behavior.
    return work();
  }
  return diagnosticsScope.run({ context, sink }, work);
}

/** @internal reads the ambient diagnostics scope, if any. */
export function currentDatabaseDiagnostics(): DiagnosticsScope | undefined {
  return diagnosticsScope.getStore();
}

function emitSafely(sink: DiagnosticSink | undefined, event: DatabaseDiagnosticEvent): void {
  if (!sink) return;
  try {
    sink.emit(event);
  } catch {
    // A broken sink must never change database behavior.
  }
}

/** Parses postgres timeout text ("30000", "30s", "5min") into milliseconds. */
export function timeoutSettingToMs(value: string | null | undefined): number | undefined {
  if (value == null) return undefined;
  const match = /^(\d+(?:\.\d+)?)(ms|s|min|h)?$/.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  const factor = unit === "h" ? 3_600_000 : unit === "min" ? 60_000 : unit === "s" ? 1_000 : 1;
  return Math.round(amount * factor);
}

export interface TransactionIdentity {
  readonly transactionId: string;
  readonly backendPid?: number | undefined;
  readonly backendStart?: string | undefined;
  readonly xactStart?: string | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly lockTimeoutMs?: number | undefined;
}

interface BackendIdentityRow {
  pid: number;
  backend_start: Date | null;
  xact_start: Date | null;
  idle_timeout: string | null;
  lock_timeout: string | null;
}

/**
 * Captures the transaction's backend identity and effective local settings
 * once, then emits `db_transaction_started`. Called inside BEGIN after
 * transaction-local settings are applied and before any work.
 */
export async function beginObservedTransaction(
  client: { query(text: string, values?: unknown[]): Promise<{ rows: BackendIdentityRow[] }> },
  scope: DiagnosticsScope,
  operation: string
): Promise<TransactionIdentity> {
  const transactionId = randomUUID();
  const identity: TransactionIdentity = { transactionId };
  try {
    const result = await client.query(
      `SELECT a.pid,
              a.backend_start,
              a.xact_start,
              current_setting('idle_in_transaction_session_timeout', true) AS idle_timeout,
              current_setting('lock_timeout', true) AS lock_timeout
         FROM pg_stat_activity a
        WHERE a.pid = pg_backend_pid()`
    );
    const row = result.rows[0];
    if (row) {
      (identity as { backendPid?: number | undefined }).backendPid = row.pid;
      (identity as { backendStart?: string | undefined }).backendStart = row.backend_start?.toISOString();
      (identity as { xactStart?: string | undefined }).xactStart = row.xact_start?.toISOString();
      (identity as { idleTimeoutMs?: number | undefined }).idleTimeoutMs = timeoutSettingToMs(row.idle_timeout);
      (identity as { lockTimeoutMs?: number | undefined }).lockTimeoutMs = timeoutSettingToMs(row.lock_timeout);
    }
  } catch {
    emitSafely(scope.sink, eventFor(scope, operation, transactionId, {
      event: "db_diagnostic_unavailable",
      phase: "transaction_start",
      reason: "identity_capture_failed"
    }));
  }
  emitSafely(scope.sink, eventFor(scope, operation, transactionId, {
    event: "db_transaction_started",
    ...identity
  }));
  return identity;
}

function eventFor(
  scope: DiagnosticsScope,
  operation: string,
  transactionId: string,
  fields: Partial<DatabaseDiagnosticEvent> & { event: DatabaseDiagnosticEvent["event"] }
): DatabaseDiagnosticEvent {
  const { context } = scope;
  const event: Record<string, unknown> = {
    version: 1,
    store: context.store,
    operation,
    transactionId,
    orgId: context.orgId,
    sessionId: context.sessionId,
    requestId: context.requestId,
    deploymentId: context.deploymentId,
    ...fields
  };
  // A missing identifier stays absent rather than carrying undefined.
  for (const key of Object.keys(event)) if (event[key] === undefined) delete event[key];
  return event as unknown as DatabaseDiagnosticEvent;
}

export function finishObservedTransaction(
  scope: DiagnosticsScope,
  operation: string,
  identity: TransactionIdentity,
  outcome: DatabaseDiagnosticEvent["outcome"],
  elapsedMs: number,
  sqlstate?: string
): void {
  emitSafely(scope.sink, eventFor(scope, operation, identity.transactionId, {
    event: "db_transaction_finished",
    backendPid: identity.backendPid,
    backendStart: identity.backendStart,
    xactStart: identity.xactStart,
    idleTimeoutMs: identity.idleTimeoutMs,
    lockTimeoutMs: identity.lockTimeoutMs,
    outcome,
    elapsedMs,
    sqlstate
  }));
}

/* ---------------- bounded blocker observer ---------------- */

interface ObserverState {
  inFlight: boolean;
  lastAttempt: number;
  pool: Pool | undefined;
}

const observers = new Map<string, ObserverState>();

/** Retires observer state when its tenant pool lifecycle ends. @internal */
export function retireDatabaseObserver(connectionString: string): void {
  const state = observers.get(connectionString);
  observers.delete(connectionString);
  if (state?.pool) void state.pool.end().catch(() => {});
}

interface BlockerRow {
  waiter_pid: number;
  blocker_pid: number;
  blocker_backend_start: Date | null;
  blocker_xact_start: Date | null;
  blocker_xact_age_ms: number | null;
  blocker_state: string | null;
  blocker_wait_type: string | null;
  blocker_wait_event: string | null;
  blocker_locktype: string | null;
  blocker_mode: string | null;
}

export interface LockWaitInput {
  readonly context: DatabaseDiagnosticsContext;
  /** pool-ready connection string for the verified database (never emitted) */
  readonly connectionString: string;
  readonly sink: DiagnosticSink;
  readonly operation: string;
  readonly identity: TransactionIdentity;
}

/**
 * Inspects a waiter's current lock state through a separate bounded connection
 * to the same verified database. At most one snapshot per transaction, one
 * in-flight collector per database, one attempt per database per 5 seconds,
 * and never reads pg_stat_activity.query.
 */
export async function captureLockWaitSnapshot(input: LockWaitInput): Promise<void> {
  const { context, sink, operation, identity } = input;
  const unavailable = (phase: string, reason: string) =>
    emitSafely(sink, eventFor({ context, sink }, operation, identity.transactionId, {
      event: "db_diagnostic_unavailable", phase, reason
    }));

  if (identity.backendPid === undefined) return unavailable("observer", "no_waiter_identity");

  const key = input.connectionString;
  const state = observers.get(key) ?? { inFlight: false, lastAttempt: 0, pool: undefined };
  if (!observers.has(key)) observers.set(key, state);
  const now = Date.now();
  if (state.inFlight || now - state.lastAttempt < OBSERVER_ATTEMPT_INTERVAL_MS) {
    return unavailable("observer", "rate_limited");
  }
  state.inFlight = true;
  state.lastAttempt = now;
  try {
    let pool = state.pool;
    if (!pool) {
      pool = new Pool({
        connectionString: key,
        max: 1,
        connectionTimeoutMillis: OBSERVER_BUDGET_MS,
        query_timeout: OBSERVER_BUDGET_MS,
        idleTimeoutMillis: 1_000
      });
      pool.on("error", () => unavailable("observer", "observer_error"));
      state.pool = pool;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('idle_in_transaction_session_timeout', '1000', true)");
      await client.query("SELECT set_config('statement_timeout', '250', true)");
      const result = await client.query<BlockerRow>(
        `SELECT w.pid AS waiter_pid,
                b.pid AS blocker_pid,
                ba.backend_start AS blocker_backend_start,
                ba.xact_start AS blocker_xact_start,
                EXTRACT(EPOCH FROM clock_timestamp() - ba.xact_start) * 1000 AS blocker_xact_age_ms,
                ba.state AS blocker_state,
                ba.wait_event_type AS blocker_wait_type,
                ba.wait_event AS blocker_wait_event,
                b.locktype AS blocker_locktype,
                b.mode AS blocker_mode
           FROM pg_locks w
           JOIN pg_stat_activity wa
             ON wa.pid = w.pid
            AND wa.datname = current_database()
            AND date_trunc('milliseconds', wa.backend_start) = $2::timestamptz
            AND date_trunc('milliseconds', wa.xact_start) = $3::timestamptz
           JOIN pg_locks b
             ON b.pid <> w.pid AND b.granted
            AND b.locktype IS NOT DISTINCT FROM w.locktype
            AND b.database IS NOT DISTINCT FROM w.database
            AND b.relation IS NOT DISTINCT FROM w.relation
            AND b.page IS NOT DISTINCT FROM w.page
            AND b.tuple IS NOT DISTINCT FROM w.tuple
            AND b.virtualxid IS NOT DISTINCT FROM w.virtualxid
            AND b.transactionid IS NOT DISTINCT FROM w.transactionid
            AND b.classid IS NOT DISTINCT FROM w.classid
            AND b.objid IS NOT DISTINCT FROM w.objid
            AND b.objsubid IS NOT DISTINCT FROM w.objsubid
           JOIN pg_stat_activity ba ON ba.pid = b.pid
          WHERE w.pid = $1 AND NOT w.granted
          LIMIT ${MAX_BLOCKER_ROWS}`,
        [identity.backendPid, identity.backendStart, identity.xactStart]
      );
      const blockers: BlockerIdentity[] = result.rows.map((row) => ({
        pid: row.blocker_pid,
        backendStart: row.blocker_backend_start?.toISOString() ?? null,
        xactStart: row.blocker_xact_start?.toISOString() ?? null,
        xactAgeMs: row.blocker_xact_age_ms === null ? null : Math.round(row.blocker_xact_age_ms),
        state: row.blocker_state,
        waitEventType: row.blocker_wait_type,
        waitEvent: row.blocker_wait_event,
        lockType: row.blocker_locktype,
        lockMode: row.blocker_mode
      }));
      emitSafely(sink, eventFor({ context, sink }, operation, identity.transactionId, {
        event: "db_lock_wait",
        backendPid: identity.backendPid,
        backendStart: identity.backendStart,
        xactStart: identity.xactStart,
        status: blockers.length === 0 ? "no_current_blocker" : "blocked",
        blockers
      }));
      await client.query("ROLLBACK").catch(() => {});
    } finally {
      client.release();
    }
  } catch (cause) {
    const code = (cause as { code?: string }).code;
    unavailable("observer", code === "42501" ? "insufficient_privilege" : "observer_error");
    // A timed-out or failed observer client may be desynchronized; retire it.
    const state = observers.get(key);
    if (state?.pool) void state.pool.end().catch(() => {});
    if (state) state.pool = undefined;
  } finally {
    const state = observers.get(key);
    if (state) state.inFlight = false;
  }
}

/**
 * Arms the transaction's one-shot slow-wait watcher around a query. Returns a
 * disarm callback; the watcher fires once per transaction.
 */
export function armLockWaitWatcher(
  input: LockWaitInput,
  armed: { fired: boolean }
): () => void {
  if (armed.fired) return () => {};
  const timer = setTimeout(() => {
    if (armed.fired) return;
    armed.fired = true;
    void captureLockWaitSnapshot(input);
  }, SLOW_WAIT_TRIGGER_MS);
  return () => clearTimeout(timer);
}

/**
 * Wraps a transaction client so every query it issues — including direct
 * calls that bypass timedQuery — arms the one-shot watcher. Returns the same
 * client untouched when there is no backend identity to correlate.
 */
export function wrapObservedClient<T extends { query(...args: never[]): unknown }>(
  client: T,
  input: LockWaitInput,
  armed: { fired: boolean }
): T {
  if (input.identity.backendPid === undefined) return client;
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "query") {
        return (text: string, values?: unknown[]) => {
          const disarm = armLockWaitWatcher(input, armed);
          const run = target.query.bind(target) as (t: string, v?: unknown[]) => Promise<unknown>;
          return run(text, values).finally(disarm);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}
