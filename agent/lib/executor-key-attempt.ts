import { createHash, randomUUID } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import type { KeyField } from "./executor.ts";

const ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;
const WRITE_LEASE_MS = 2 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const CONNECTION_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;

type StoredAttemptStatus = "pending" | "preparing" | "saving" | "connected" | "uncertain" | "superseded";
export type ExecutorKeyAttemptStatus = StoredAttemptStatus | "expired" | "missing";

export interface ExecutorKeyAttemptView {
  status: ExecutorKeyAttemptStatus;
  integration: string | null;
  displayName: string | null;
  account: string | null;
  connectionOwner: "org" | "user" | null;
  connectionName: string | null;
  connectionIdentity?: string;
  leaseExpired: boolean;
  /** Live readiness when reading a previously completed secure card. */
  invocationEnabled?: boolean;
}

interface AttemptRow {
  attempt_id: string;
  clerk_user_id: string;
  integration: string;
  display_name: string;
  field_names: unknown;
  status: StoredAttemptStatus;
  account_label: string | null;
  connection_owner: "org" | "user" | null;
  connection_name: string | null;
  connection_identity: string | null;
  lease_token: string | null;
  lease_until: Date | null;
  expires_at: Date;
}

export interface ClaimedExecutorKeyAttempt {
  status: "claimed";
  integration: string;
  connectionOwner: "org" | "user";
  connectionName: string;
  connectionIdentity?: string;
  leaseToken: string;
}

export interface PreparedExecutorKeyAttempt {
  attemptId: string;
  /** False when another in-flight card owns a different credential shape. */
  fieldsMatch: boolean;
}

export type ExecutorKeyAttemptClaim =
  | ClaimedExecutorKeyAttempt
  | { status: Exclude<ExecutorKeyAttemptStatus, "pending">; account: string | null;
      integration?: string; connectionOwner?: "org" | "user"; connectionName?: string; connectionIdentity?: string };

function callHash(callId: string): string {
  return createHash("sha256").update(callId).digest("hex");
}

function fieldNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) return null;
  const names = value.filter((item): item is string => typeof item === "string");
  if (names.length !== value.length || new Set(names).size !== names.length) return null;
  return names.every((name) => /^[A-Za-z0-9_.-]{1,64}$/u.test(name)) ? names : null;
}

function sameFields(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name) => right.includes(name));
}

function safeDisplayName(name: string, integration: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  return clean.length > 0 && clean.length <= 120 ? clean : integration;
}

function safeAccountLabel(account: string | null | undefined): string | null {
  if (account === null || account === undefined) return null;
  const clean = account.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  return clean.length <= 256 ? clean : clean.slice(0, 256);
}

function view(row: AttemptRow | undefined): ExecutorKeyAttemptView {
  if (row === undefined) {
    return {
      status: "missing",
      integration: null,
      displayName: null,
      account: null,
      connectionOwner: null,
      connectionName: null,
      leaseExpired: false
    };
  }
  const now = Date.now();
  const expired = row.expires_at.getTime() <= now;
  return {
    status: expired && row.status !== "connected" ? "expired" : row.status,
    integration: row.integration,
    displayName: row.display_name,
    account: row.account_label,
    connectionOwner: row.connection_owner,
    connectionName: row.connection_name,
    ...(row.connection_identity == null ? {} : { connectionIdentity: row.connection_identity }),
    leaseExpired: row.lease_until !== null && row.lease_until.getTime() <= now
  };
}

const SELECT_ATTEMPT = `SELECT attempt_id, clerk_user_id, integration, display_name, field_names, status,
                               account_label, connection_owner, connection_name, connection_identity, lease_token, lease_until, expires_at
                          FROM executor_key_connection_attempts`;

/**
 * Creates or reuses the one active card for this member and connector.
 *
 * The tool call hash still makes Eve replay idempotent. The active lookup is
 * the stronger guarantee: if the model asks a second time before the first
 * connection finishes, both transcript cards point to the same attempt.
 */
export async function prepareExecutorKeyAttempt(input: {
  orgId: string;
  clerkUserId: string;
  callId: string;
  integration: string;
  displayName: string;
  fields: readonly KeyField[];
  target?: { owner: "org" | "user"; name: string; identity: string };
}): Promise<PreparedExecutorKeyAttempt> {
  if (input.callId.length === 0 || input.callId.length > 512) throw new Error("invalid connection call");
  const names = fieldNames(input.fields.map((field) => field.name));
  if (names === null) throw new Error("invalid connection fields");
  if (input.target !== undefined && (!CONNECTION_NAME.test(input.target.name)
    || !input.target.identity || input.target.identity.length > 512)) throw new Error("invalid connection target");
  const hash = callHash(input.callId);
  return transaction(async (client) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`executor-key-attempt:${input.orgId}:${input.clerkUserId}:${input.integration}`]
    );
    const replay = (await client.query<AttemptRow>(
      `${SELECT_ATTEMPT}
        WHERE org_id=$1 AND clerk_user_id=$2 AND call_id_hash=$3
        LIMIT 1`,
      [input.orgId, input.clerkUserId, hash]
    )).rows[0];
    if (replay !== undefined) {
      const replayFields = fieldNames(replay.field_names);
      return { attemptId: replay.attempt_id, fieldsMatch: replayFields !== null && sameFields(replayFields, names)
        && (replay.connection_identity ?? null) === (input.target?.identity ?? null)
        && (input.target === undefined || replay.connection_owner === input.target.owner && replay.connection_name === input.target.name) };
    }

    await client.query(
      `UPDATE executor_key_connection_attempts
          SET status='superseded', lease_token=NULL, lease_until=NULL, updated_at=now()
        WHERE org_id=$1 AND clerk_user_id=$2 AND integration=$3
          AND status='pending'
          AND expires_at <= now()`,
      [input.orgId, input.clerkUserId, input.integration]
    );
    const active = (await client.query<AttemptRow>(
      `${SELECT_ATTEMPT}
        WHERE org_id=$1 AND clerk_user_id=$2 AND integration=$3
          AND status IN ('pending', 'preparing', 'saving', 'uncertain')
        ORDER BY updated_at DESC
        LIMIT 1
        FOR UPDATE`,
      [input.orgId, input.clerkUserId, input.integration]
    )).rows[0];
    if (active !== undefined) {
      const existingFields = fieldNames(active.field_names);
      const targetMatches = (active.connection_identity ?? null) === (input.target?.identity ?? null)
        && (input.target === undefined || active.connection_owner === input.target.owner && active.connection_name === input.target.name);
      if (active.status !== "pending" || (existingFields !== null && sameFields(existingFields, names) && targetMatches)) {
        return {
          attemptId: active.attempt_id,
          fieldsMatch: existingFields !== null && sameFields(existingFields, names) && targetMatches
        };
      }
      await client.query(
        `UPDATE executor_key_connection_attempts
            SET status='superseded', updated_at=now()
          WHERE org_id=$1 AND attempt_id=$2`,
        [input.orgId, active.attempt_id]
      );
    }

    const attemptId = randomUUID();
    const rows = await client.query<{ attempt_id: string }>(
      `INSERT INTO executor_key_connection_attempts
         (org_id, attempt_id, call_id_hash, clerk_user_id, integration, display_name, field_names, status, expires_at,
          connection_owner, connection_name, connection_identity)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending',to_timestamp($8 / 1000.0),$9,$10,$11)
       RETURNING attempt_id`,
      [
        input.orgId,
        attemptId,
        hash,
        input.clerkUserId,
        input.integration,
        safeDisplayName(input.displayName, input.integration),
        JSON.stringify(names),
        Date.now() + ATTEMPT_TTL_MS,
        input.target?.owner ?? null,
        input.target?.name ?? null,
        input.target?.identity ?? null
      ]
    );
    const id = rows.rows[0]?.attempt_id;
    if (id === undefined) throw new Error("connection attempt was not prepared");
    return { attemptId: id, fieldsMatch: true };
  });
}

/** Reads only the attempt owned by this verified workspace member. */
export async function executorKeyAttempt(
  orgId: string,
  clerkUserId: string,
  attemptId: string
): Promise<ExecutorKeyAttemptView> {
  if (!UUID.test(attemptId)) return view(undefined);
  return transaction(async (client) => {
    let row = (await client.query<AttemptRow>(
      `${SELECT_ATTEMPT}
        WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3
        FOR UPDATE`,
      [orgId, attemptId, clerkUserId]
    )).rows[0];
    if (row?.status === "preparing" && row.lease_until !== null && row.lease_until.getTime() <= Date.now()) {
      row = (await client.query<AttemptRow>(
        `UPDATE executor_key_connection_attempts
            SET status='pending', lease_token=NULL, lease_until=NULL, updated_at=now()
          WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3
          RETURNING attempt_id, clerk_user_id, integration, display_name, field_names, status,
                    account_label, connection_owner, connection_name, connection_identity, lease_token, lease_until, expires_at`,
        [orgId, attemptId, clerkUserId]
      )).rows[0];
    }
    return view(row);
  });
}

/** Whether any member of this org still holds a live key-setup card for the
 * service: a form is open or a credential write is still settling. Cleanup of
 * the connector must not run underneath an attempt it cannot see. */
export async function pendingExecutorKeyAttempt(orgId: string, integration: string): Promise<boolean> {
  if (!orgId || !integration || orgId.length > 512 || integration.length > 64) return false;
  const rows = await query<{ attempt_id: string }>(
    `SELECT attempt_id FROM executor_key_connection_attempts
      WHERE org_id=$1 AND integration=$2
        AND status IN ('pending','preparing','saving','uncertain')
        AND expires_at > now()
      LIMIT 1`,
    [orgId, integration]
  );
  return rows.length > 0;
}

/** Atomically reserves a pending card while its safe connector plan is read. */
export async function claimExecutorKeyAttempt(input: {
  orgId: string;
  clerkUserId: string;
  attemptId: string;
  fields: readonly string[];
  connectionOwner: "org" | "user";
  connectionName: string;
}): Promise<ExecutorKeyAttemptClaim> {
  if (!UUID.test(input.attemptId)) return { status: "missing", account: null };
  if (!CONNECTION_NAME.test(input.connectionName)) return { status: "missing", account: null };
  return transaction(async (client) => {
    let row = (await client.query<AttemptRow>(
      `${SELECT_ATTEMPT}
        WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3
        FOR UPDATE`,
      [input.orgId, input.attemptId, input.clerkUserId]
    )).rows[0];
    if (row?.status === "preparing" && row.lease_until !== null && row.lease_until.getTime() <= Date.now()) {
      row = (await client.query<AttemptRow>(
        `UPDATE executor_key_connection_attempts
            SET status='pending', lease_token=NULL, lease_until=NULL, updated_at=now()
          WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3
          RETURNING attempt_id, clerk_user_id, integration, display_name, field_names, status,
                    account_label, connection_owner, connection_name, connection_identity, lease_token, lease_until, expires_at`,
        [input.orgId, input.attemptId, input.clerkUserId]
      )).rows[0];
    }
    const current = view(row);
    if (current.status !== "pending" || row === undefined) {
      if (current.status === "connected" && row?.connection_identity != null
        && row.connection_owner !== null && row.connection_name !== null) {
        return { status: "connected", account: current.account, integration: row.integration,
          connectionOwner: row.connection_owner, connectionName: row.connection_name,
          connectionIdentity: row.connection_identity };
      }
      return { status: current.status as Exclude<ExecutorKeyAttemptStatus, "pending">, account: current.account };
    }
    const expected = fieldNames(row.field_names);
    const supplied = fieldNames([...input.fields]);
    if (expected === null || supplied === null || !sameFields(expected, supplied)) {
      return { status: "missing", account: null };
    }
    const hasStoredOwner = row.connection_owner !== null;
    const hasStoredName = row.connection_name !== null;
    if (hasStoredOwner !== hasStoredName) return { status: "missing", account: null };
    const connectionOwner = row.connection_owner ?? input.connectionOwner;
    const connectionName = row.connection_name ?? input.connectionName;
    const leaseToken = randomUUID();
    await client.query(
      `UPDATE executor_key_connection_attempts
          SET status='preparing', connection_owner=$4, connection_name=$5,
              lease_token=$6, lease_until=to_timestamp($7 / 1000.0), updated_at=now()
        WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3`,
      [
        input.orgId,
        input.attemptId,
        input.clerkUserId,
        connectionOwner,
        connectionName,
        leaseToken,
        Date.now() + WRITE_LEASE_MS
      ]
    );
    return {
      status: "claimed",
      integration: row.integration,
      connectionOwner,
      connectionName,
      ...(row.connection_identity == null ? {} : { connectionIdentity: row.connection_identity }),
      leaseToken
    };
  });
}

/** Marks the exact point after which an Executor connection may be created. */
export async function markExecutorKeyAttemptSaving(input: {
  orgId: string;
  clerkUserId: string;
  attemptId: string;
  leaseToken: string;
}): Promise<void> {
  const rows = await query<{ attempt_id: string }>(
    `UPDATE executor_key_connection_attempts
        SET status='saving', lease_until=to_timestamp($5 / 1000.0), updated_at=now()
      WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3
        AND status='preparing' AND lease_token=$4 AND lease_until > now()
      RETURNING attempt_id`,
    [input.orgId, input.attemptId, input.clerkUserId, input.leaseToken, Date.now() + WRITE_LEASE_MS]
  );
  if (rows.length !== 1) throw new Error("connection attempt is no longer preparing");
}

/** Records success, a safe retry, or a result whose external outcome is unknown. */
export async function settleExecutorKeyAttempt(input: {
  orgId: string;
  clerkUserId: string;
  attemptId: string;
  leaseToken: string;
  outcome: "connected" | "retry" | "uncertain";
  account?: string | null;
}): Promise<void> {
  if (!UUID.test(input.attemptId)) return;
  const status = input.outcome === "retry" ? "pending" : input.outcome;
  const allowed = input.outcome === "connected"
    ? ["preparing", "saving", "uncertain"]
    : input.outcome === "retry"
      ? ["preparing", "saving", "uncertain"]
      : ["saving"];
  await query(
    `UPDATE executor_key_connection_attempts
        SET status=$4, account_label=$5,
            lease_token=NULL,
            lease_until=CASE WHEN $4='uncertain' THEN to_timestamp($6 / 1000.0) ELSE NULL END,
            updated_at=now()
      WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3
        AND lease_token=$7 AND status=ANY($8::text[])`,
    [
      input.orgId,
      input.attemptId,
      input.clerkUserId,
      status,
      input.outcome === "connected" ? safeAccountLabel(input.account) : null,
      Date.now() + WRITE_LEASE_MS,
      input.leaseToken,
      allowed
    ]
  );
}

/** Resolves an expired ambiguous write only after checking its exact Executor identity. */
export async function reconcileExpiredExecutorKeyAttempt(input: {
  orgId: string;
  clerkUserId: string;
  attemptId: string;
  connectionOwner: "org" | "user";
  connectionName: string;
  outcome: "connected" | "retry";
  account?: string | null;
}): Promise<void> {
  if (!UUID.test(input.attemptId) || !CONNECTION_NAME.test(input.connectionName)) return;
  await query(
    `UPDATE executor_key_connection_attempts
        SET status=$6, account_label=$7, lease_token=NULL, lease_until=NULL, updated_at=now()
      WHERE org_id=$1 AND attempt_id=$2 AND clerk_user_id=$3
        AND connection_owner=$4 AND connection_name=$5
        AND status IN ('saving','uncertain') AND lease_until <= now()`,
    [
      input.orgId,
      input.attemptId,
      input.clerkUserId,
      input.connectionOwner,
      input.connectionName,
      input.outcome === "connected" ? "connected" : "pending",
      input.outcome === "connected" ? safeAccountLabel(input.account) : null
    ]
  );
}
