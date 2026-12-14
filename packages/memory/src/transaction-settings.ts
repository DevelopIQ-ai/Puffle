import { testLoweredLimitMs } from "./test-database-boundary";

/**
 * Transaction-local timeouts, applied immediately after an owned BEGIN.
 *
 * A serverless invocation can freeze between statements, and a frozen
 * invocation inside BEGIN holds every row it touched until its socket dies.
 * The bound therefore has to live inside the transaction: `SET LOCAL` survives
 * a transaction-mode pooler (PgBouncer, Neon -pooler) because the setting is
 * scoped to the transaction the pooler forwards, not to the backend session
 * the pooler may reassign between statements.
 */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;
export const LOCK_TIMEOUT_MS = 8_000;
export const SCHEMA_LOCK_TIMEOUT_MS = 1_000;

export interface TransactionSettings {
  /** positive integer; set via idle_in_transaction_session_timeout */
  idleTimeoutMs: number;
  /** optional positive integer; set via lock_timeout */
  lockTimeoutMs?: number;
}

export const DEFAULT_TRANSACTION_SETTINGS: TransactionSettings = {
  idleTimeoutMs: IDLE_IN_TRANSACTION_TIMEOUT_MS,
  lockTimeoutMs: LOCK_TIMEOUT_MS
};

export const SCHEMA_TRANSACTION_SETTINGS: TransactionSettings = {
  idleTimeoutMs: IDLE_IN_TRANSACTION_TIMEOUT_MS,
  lockTimeoutMs: SCHEMA_LOCK_TIMEOUT_MS
};

/**
 * Operator workspace moves (copyWorkspaceRows, moveWorkspace) read from a
 * second database inside their transaction, so their idle bound is derived
 * from the slowest expected cross-database step rather than the request-path
 * 30 seconds. It stays finite so a frozen operator session still unwinds.
 */
export const OPERATOR_TRANSACTION_SETTINGS: TransactionSettings = {
  idleTimeoutMs: 300_000,
  lockTimeoutMs: LOCK_TIMEOUT_MS
};

/** Minimal shape shared by PoolClient and Client. */
interface TransactionClient {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

function settingEntries(settings: TransactionSettings): Array<readonly [string, number]> {
  const entries: Array<readonly [string, number]> = [
    ["idle_in_transaction_session_timeout", testLoweredLimitMs(settings.idleTimeoutMs, "PUFFLE_TEST_IDLE_IN_TRANSACTION_MS")]
  ];
  if (settings.lockTimeoutMs !== undefined) entries.push(["lock_timeout", testLoweredLimitMs(settings.lockTimeoutMs, "PUFFLE_TEST_LOCK_TIMEOUT_MS")]);
  for (const [name, value] of entries) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer number of milliseconds`);
    }
  }
  return entries;
}

/**
 * Applies transaction-local settings on a client already inside BEGIN.
 * `set_config(name, value, true)` is equivalent to `SET LOCAL`.
 */
export async function applyTransactionSettings(
  client: TransactionClient,
  settings: TransactionSettings
): Promise<void> {
  const entries = settingEntries(settings);
  const calls = entries.map((_entry, index) => `set_config($${index * 2 + 1}, $${index * 2 + 2}, true)`);
  await client.query(`SELECT ${calls.join(", ")}`, entries.flatMap(([name, value]) => [name, String(value)]));
}

/**
 * Opens a transaction with its settings in one round trip. Without
 * parameters the driver sends a simple-protocol query, so `BEGIN` and the
 * `SET LOCAL`s run as one message and the settings still apply before any
 * work. The values are validated integers, never caller text.
 */
export async function beginTransaction(
  client: TransactionClient,
  settings: TransactionSettings
): Promise<void> {
  const entries = settingEntries(settings);
  await client.query(["BEGIN", ...entries.map(([name, value]) => `SET LOCAL ${name} = ${value}`)].join("; "));
}
