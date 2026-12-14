import { randomUUID } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import { isValidAllowedHost, normalizeAllowedHost, type EnvVariableScope } from "./env-variable-contract.ts";
import { EnvVariableError, putEnvVariable, type EnvVariableActor } from "./org-env-variables.ts";
import type { SecretRequestField } from "./secret-request-display.ts";

/**
 * A secret Puffle asked a person for through the chat's secure card. The
 * request holds only what to ask for; the answer goes from the card to the
 * console's own route and straight into the environment variables, so the
 * value never reaches the model, the chat history or a checkpoint.
 *
 * A request belongs to the member whose turn asked for it, in that chat, and
 * only that member may answer it. It stays answerable for a day.
 */

const REQUEST_TTL = "1 day";

export interface SecretRequestInput {
  orgId: string;
  memberId: string;
  sessionId: string;
  callId: string;
  purpose: string;
  host: string;
  fields: SecretRequestField[];
}

export interface SecretRequestState {
  status: "pending" | "saved" | "expired";
  fields: string[];
  scope: EnvVariableScope | null;
}

interface RequestRow {
  id: string;
  member_id: string;
  purpose: string;
  host: string;
  fields: SecretRequestField[];
  status: "pending" | "saved";
  saved_scope: EnvVariableScope | null;
  expired: boolean;
}

/** Records one request per tool call, so a retried call shows the same card. */
export async function createSecretRequest(input: SecretRequestInput): Promise<string> {
  const host = normalizeAllowedHost(input.host);
  if (!isValidAllowedHost(host)) throw new EnvVariableError("invalid_host", 400, host);
  const [row] = await query<{ id: string }>(
    `INSERT INTO env_variable_secret_requests (id, org_id, member_id, session_id, call_id, purpose, host, fields)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT (org_id, session_id, call_id) DO UPDATE SET call_id = EXCLUDED.call_id
     RETURNING id`,
    [randomUUID(), input.orgId, input.memberId, input.sessionId, input.callId, input.purpose, host, JSON.stringify(input.fields)]
  );
  return row.id;
}

async function requestRow(orgId: string, id: string, lock: boolean): Promise<RequestRow | null> {
  const [row] = await query<RequestRow>(
    `SELECT id, member_id, purpose, host, fields, status, saved_scope, created_at < now() - $3::interval AS expired
       FROM env_variable_secret_requests WHERE org_id = $1 AND id = $2${lock ? " FOR UPDATE" : ""}`,
    [orgId, id, REQUEST_TTL]
  );
  return row ?? null;
}

/** Where a request stands, for the member who was asked. Anyone else sees nothing. */
export async function secretRequestState(orgId: string, memberId: string, id: string): Promise<SecretRequestState | null> {
  const row = await requestRow(orgId, id, false);
  if (row === null || row.member_id !== memberId) return null;
  return {
    status: row.status === "saved" ? "saved" : row.expired ? "expired" : "pending",
    fields: row.fields.map((field) => field.name),
    scope: row.saved_scope
  };
}

/**
 * Saves the person's answer: every requested field, in the list they chose,
 * bound to the host they confirmed. All fields are saved or none are.
 */
export async function fulfillSecretRequest(
  orgId: string,
  actor: EnvVariableActor,
  id: string,
  answer: { scope: EnvVariableScope; allowedHost: string; values: Record<string, string> }
): Promise<{ names: string[]; scope: EnvVariableScope }> {
  return transaction(async () => {
    const row = await requestRow(orgId, id, true);
    // Another member's request reads as missing, not as forbidden.
    if (row === null || row.member_id !== actor.userId) throw new EnvVariableError("not_found", 404);
    if (row.status === "saved") throw new EnvVariableError("request_answered", 409);
    if (row.expired) throw new EnvVariableError("request_expired", 410);
    const names = row.fields.map((field) => field.name);
    const given = Object.keys(answer.values);
    if (given.length !== names.length || given.some((name) => !names.includes(name))) {
      throw new EnvVariableError("fields_changed");
    }
    for (const field of row.fields) {
      await putEnvVariable(orgId, actor, {
        scope: answer.scope,
        name: field.name,
        value: answer.values[field.name],
        allowedHost: answer.allowedHost,
        note: row.purpose
      });
    }
    await query(
      `UPDATE env_variable_secret_requests SET status = 'saved', saved_scope = $3, saved_at = now() WHERE org_id = $1 AND id = $2`,
      [orgId, id, answer.scope]
    );
    return { names, scope: answer.scope };
  });
}
