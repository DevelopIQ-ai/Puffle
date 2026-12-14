import { createHash } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { applyTransactionSettings, beginTransaction, DEFAULT_TRANSACTION_SETTINGS, SCHEMA_TRANSACTION_SETTINGS } from "./transaction-settings";
import {
  beginObservedTransaction,
  currentDatabaseDiagnostics,
  finishObservedTransaction,
  wrapObservedClient,
  type TransactionIdentity
} from "./database-diagnostics";

const UNDEFINED_TABLE = "42P01";
const UNDEFINED_COLUMN = "42703";
const SCHEMA_ADVISORY_LOCK = "puffle:schema";
const SCHEMA_APPLY_OPERATION = "schema.apply";

interface SchemaVersionRow extends QueryResultRow {
  found: number;
}

export interface SchemaDefinition {
  scope: string;
  schema: string;
  validate?: (client: PoolClient) => Promise<void>;
}

/**
 * Applies one schema fingerprint once per database, rather than once per
 * process. The version record is shared by every serverless worker, and the
 * advisory transaction lock lets only one of them change the schema.
 */
export async function ensureSchema(
  pool: Pool,
  definition: SchemaDefinition,
  binding?: { connectionString?: string }
): Promise<void> {
  const fingerprint = createHash("sha256").update(definition.schema).digest("hex");
  if (await hasSchemaFingerprint(pool, definition.scope, fingerprint)) return;

  const client = await pool.connect();
  let failure: Error | undefined;
  const scope = binding?.connectionString ? currentDatabaseDiagnostics() : undefined;
  let identity: TransactionIdentity | undefined;
  const started = performance.now();
  const armed = { fired: false };
  try {
    // Other workers may be applying a healthy schema. Bound that coordination
    // wait separately from DDL, which must still shed conflicting table locks.
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    if (scope) {
      identity = await beginObservedTransaction(client, scope, SCHEMA_APPLY_OPERATION).catch(() => undefined);
    }
    const txn = scope && identity && binding?.connectionString
      ? wrapObservedClient(client, {
        context: scope.context,
        connectionString: binding.connectionString,
        sink: scope.sink,
        operation: SCHEMA_APPLY_OPERATION,
        identity
      }, armed)
      : client;
    await txn.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [SCHEMA_ADVISORY_LOCK]);
    await applyTransactionSettings(txn, SCHEMA_TRANSACTION_SETTINGS);
    await txn.query(`CREATE TABLE IF NOT EXISTS puffle_schema_versions (
      scope TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      validated BOOLEAN NOT NULL DEFAULT FALSE,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (scope, fingerprint)
    )`);
    await txn.query(
      "ALTER TABLE puffle_schema_versions ADD COLUMN IF NOT EXISTS validated BOOLEAN NOT NULL DEFAULT FALSE"
    );

    if (!(await hasSchemaFingerprint(txn, definition.scope, fingerprint))) {
      await txn.query(definition.schema);
      await definition.validate?.(txn);
      await txn.query(
        `INSERT INTO puffle_schema_versions (scope, fingerprint, validated, applied_at)
         VALUES ($1, $2, TRUE, now())
         ON CONFLICT (scope, fingerprint) DO UPDATE
           SET validated = TRUE, applied_at = now()`,
        [definition.scope, fingerprint]
      );
    }

    await client.query("COMMIT");
    if (scope && identity) {
      finishObservedTransaction(scope, SCHEMA_APPLY_OPERATION, identity, "committed",
        Math.max(0, performance.now() - started));
    }
  } catch (cause) {
    failure = cause instanceof Error ? cause : new Error(String(cause));
    let outcome: "rolled_back" | "cleanup_failed" = "rolled_back";
    try {
      await client.query("ROLLBACK");
    } catch {
      outcome = "cleanup_failed";
    }
    if (scope && identity) {
      finishObservedTransaction(scope, SCHEMA_APPLY_OPERATION, identity, outcome,
        Math.max(0, performance.now() - started), (cause as { code?: string })?.code);
    }
    throw cause;
  } finally {
    // A query whose client-side timeout already fired can still answer on the
    // wire, so a failed apply destroys the client rather than lending out a
    // possibly desynced connection.
    client.release(failure);
  }
}

async function hasSchemaFingerprint(
  database: Pool | PoolClient,
  scope: string,
  fingerprint: string
): Promise<boolean> {
  try {
    const result = await database.query<SchemaVersionRow>(
      "SELECT 1 AS found FROM puffle_schema_versions WHERE scope = $1 AND fingerprint = $2 AND validated = TRUE",
      [scope, fingerprint]
    );
    return result.rows[0]?.found === 1;
  } catch (cause) {
    if ([UNDEFINED_TABLE, UNDEFINED_COLUMN].includes(postgresErrorCode(cause) ?? "")) return false;
    throw cause;
  }
}

function postgresErrorCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return undefined;
  return typeof cause.code === "string" ? cause.code : undefined;
}
