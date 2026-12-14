import { randomBytes } from "node:crypto";
import { withBrowserLoginStore, browserLoginQuery as query, browserLoginTransaction as transaction, browserLoginMembershipInScope, openBrowserLogin as open, sealBrowserLogin as seal } from "./browser-login-store";

/**
 * Values a person types into a private card for puffle to type into a website.
 * The value is sealed under the tenant's browser key. The model gets only the
 * `input_id` handle. Every read is bound to the person, the chat and the website
 * the card was raised for.
 */
export type PrivateInputKind = "text" | "secret";
export interface PrivateInputRequest {
  id: string;
  label: string;
  kind: PrivateInputKind;
  origin: string;
}

const TTL_MINUTES = 60;
const MAX_PENDING = 5;
const MAX_VALUE_LENGTH = 4_096;
const LABEL = /^[\p{L}\p{N} ._'(),:/+&?!@#%-]{1,80}$/u;

export interface PrivateInputState {
  pending: PrivateInputRequest | null;
  ended: { id: string; origin: string; reason: "expired" | "browser_closed" } | null;
}

const LIVE_BROWSER = `SELECT 1 FROM cloud_browsers b
  WHERE b.org_id=tenant_private_inputs.org_id AND b.session_id=tenant_private_inputs.session_id
    AND b.member_key=tenant_private_inputs.principal_id AND b.status='active'
    AND b.generation=tenant_private_inputs.browser_generation
    AND (b.provider_timeout_at IS NULL OR b.provider_timeout_at>now())`;

interface RequestRow { input_id: string; label: string; kind: PrivateInputKind; origin: string;
  fulfilled: boolean; expired: boolean; browser_active: boolean }

function requireMember(orgId: string, principalId: string): void {
  if (browserLoginMembershipInScope(orgId, principalId) === false) throw new Error("Private input access was withdrawn from this workspace.");
}

/** One request, still empty. A person fills it through the private card. */
export async function requestPrivateInput(orgId: string, sessionId: string, principalId: string,
  input: { label: string; kind: PrivateInputKind; origin: string; browserGeneration: number }): Promise<PrivateInputRequest> {
  return createPrivateInput(orgId, sessionId, principalId, input);
}

/**
 * A secret the runtime types into a website, sealed before entry without raising an empty user card: a generated
 * password, or an answer typed in the sign-in card. It is kept only to be masked, so any value a website form
 * accepts is kept, such as a password with a pasted tab.
 */
export async function retainPrivateInputSecret(orgId: string, sessionId: string, principalId: string,
  input: { label: string; origin: string; browserGeneration: number }, value: string): Promise<void> {
  if (!value.trim() || value.length > MAX_VALUE_LENGTH) throw new Error("Invalid private input.");
  await createPrivateInput(orgId, sessionId, principalId, { ...input, kind: "secret" }, value);
}

async function createPrivateInput(orgId: string, sessionId: string, principalId: string,
  input: { label: string; kind: PrivateInputKind; origin: string; browserGeneration: number }, value?: string): Promise<PrivateInputRequest> {
  const label = input.label.trim();
  if (!LABEL.test(label) || !["text", "secret"].includes(input.kind)) throw new Error("Invalid private input request.");
  let origin: string;
  try {
    const url = new URL(input.origin);
    if (url.protocol !== "https:" || url.username || url.password || url.origin.length > 200) throw new Error("origin");
    origin = url.origin;
  } catch { throw new Error("Invalid private input request."); }
  return withBrowserLoginStore(orgId, principalId, () => transaction(async () => {
    requireMember(orgId, principalId);
    const id = `pi_${randomBytes(5).toString("hex")}`;
    // Older empty requests are dropped so a stale card cannot be filled for a new one.
    await query(`DELETE FROM tenant_private_inputs WHERE org_id=$1 AND session_id=$2 AND principal_id=$3
      AND sealed_value IS NULL AND (expires_at<=now() OR input_id IN (
        SELECT input_id FROM tenant_private_inputs WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND sealed_value IS NULL
        ORDER BY created_at DESC OFFSET $4))`, [orgId, sessionId, principalId, MAX_PENDING - 1]);
    const inserted = await query(`INSERT INTO tenant_private_inputs (org_id,session_id,principal_id,input_id,label,kind,origin,expires_at,browser_generation,sealed_value)
      SELECT $1,$2,$3,$4,$5,$6,$7,now()+($8 || ' minutes')::interval,b.generation,$10 FROM cloud_browsers b
      WHERE b.org_id=$1 AND b.session_id=$2 AND b.member_key=$3 AND b.status='active' AND b.generation=$9
        AND (b.provider_timeout_at IS NULL OR b.provider_timeout_at>now()) RETURNING input_id`,
    [orgId, sessionId, principalId, id, label, input.kind, origin, String(TTL_MINUTES), input.browserGeneration, value === undefined ? null : seal(value)]);
    if (inserted.length !== 1) throw new Error("The browser closed. Start sign-in again to request a new private card.");
    return { id, label, kind: input.kind, origin };
  }));
}

export async function renewPrivateInput(orgId: string, sessionId: string, principalId: string, endedId: string,
  browserGeneration: number): Promise<PrivateInputRequest | null> {
  if (!/^pi_[0-9a-f]{10}$/u.test(endedId)) return null;
  return withBrowserLoginStore(orgId, principalId, () => transaction(async () => {
    requireMember(orgId, principalId);
    const latest = await query<{ input_id: string; label: string; kind: PrivateInputKind; origin: string; sealed_value: string | null }>(
      `SELECT input_id,label,kind,origin,sealed_value FROM tenant_private_inputs
        WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
    [orgId, sessionId, principalId]);
    const ended = latest[0];
    if (!ended || ended.input_id !== endedId || ended.sealed_value !== null) return null;
    const id = `pi_${randomBytes(5).toString("hex")}`;
    const inserted = await query(`INSERT INTO tenant_private_inputs (org_id,session_id,principal_id,input_id,label,kind,origin,expires_at,browser_generation)
      SELECT $1,$2,$3,$4,$5,$6,$7,now()+($8 || ' minutes')::interval,b.generation FROM cloud_browsers b
      WHERE b.org_id=$1 AND b.session_id=$2 AND b.member_key=$3 AND b.status='active' AND b.generation=$9
        AND (b.provider_timeout_at IS NULL OR b.provider_timeout_at>now()) RETURNING input_id`,
    [orgId, sessionId, principalId, id, ended.label, ended.kind, ended.origin, String(TTL_MINUTES), browserGeneration]);
    if (inserted.length !== 1) return null;
    await query(`DELETE FROM tenant_private_inputs WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND input_id=$4 AND sealed_value IS NULL`,
      [orgId, sessionId, principalId, endedId]);
    return { id, label: ended.label, kind: ended.kind, origin: ended.origin };
  }));
}

/** The latest card or its durable restart notice. Neither carries a value. */
export async function privateInputState(orgId: string, sessionId: string, principalId: string): Promise<PrivateInputState> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (browserLoginMembershipInScope(orgId, principalId) === false) return { pending: null, ended: null };
    const rows = await query<RequestRow>(`SELECT input_id,label,kind,origin,sealed_value IS NOT NULL AS fulfilled,
        expires_at<=now() AS expired,EXISTS (${LIVE_BROWSER}) AS browser_active FROM tenant_private_inputs
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3
      ORDER BY created_at DESC LIMIT 1`, [orgId, sessionId, principalId]);
    const row = rows[0];
    if (!row || row.fulfilled) return { pending: null, ended: null };
    if (row.expired || !row.browser_active) return { pending: null,
      ended: { id: row.input_id, origin: row.origin, reason: row.expired ? "expired" : "browser_closed" } };
    return { pending: { id: row.input_id, label: row.label, kind: row.kind, origin: row.origin }, ended: null };
  });
}

/** Seals the value for one empty request. False when it is missing, expired, or already filled. */
export async function fulfillPrivateInput(orgId: string, sessionId: string, principalId: string, id: string, value: string): Promise<boolean> {
  if (!/^pi_[0-9a-f]{10}$/u.test(id) || typeof value !== "string") return false;
  if (!value.trim() || value.length > MAX_VALUE_LENGTH || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) return false;
  return withBrowserLoginStore(orgId, principalId, async () => {
    requireMember(orgId, principalId);
    const asked = await query<{ kind: string }>(`SELECT kind FROM tenant_private_inputs
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND input_id=$4 AND sealed_value IS NULL AND expires_at>now()
        AND EXISTS (${LIVE_BROWSER})`,
    [orgId, sessionId, principalId, id]);
    if (asked.length !== 1) return false;
    // A password may start or end with a space. Only a plain text value, such as a phone number or email, loses stray spaces from a paste.
    const stored = asked[0]!.kind === "secret" ? value : value.trim();
    const rows = await query(`UPDATE tenant_private_inputs SET sealed_value=$5,fulfilled_at=now()
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND input_id=$4 AND sealed_value IS NULL AND expires_at>now()
        AND EXISTS (${LIVE_BROWSER} FOR SHARE)
        AND input_id=(SELECT input_id FROM tenant_private_inputs WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 ORDER BY created_at DESC LIMIT 1)
      RETURNING input_id`, [orgId, sessionId, principalId, id, seal(stored)]);
    return rows.length === 1;
  });
}

/** The typed value, only for the website the request was raised for. Null otherwise. */
export async function privateInputValue(orgId: string, sessionId: string, principalId: string, id: string, origin: string): Promise<string | null> {
  if (!/^pi_[0-9a-f]{10}$/u.test(id)) return null;
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (browserLoginMembershipInScope(orgId, principalId) === false) return null;
    const rows = await query<{ sealed_value: string }>(`SELECT sealed_value FROM tenant_private_inputs
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND input_id=$4 AND origin=$5
        AND sealed_value IS NOT NULL AND expires_at>now() AND EXISTS (${LIVE_BROWSER})`, [orgId, sessionId, principalId, id, origin]);
    return rows[0] ? open(rows[0].sealed_value) : null;
  });
}

/**
 * Every value of this chat, so the runtime can mask them wherever the model reads.
 * The expiry only limits when a value may be filled or read for typing. A browser
 * can stay open longer than that, and a page may still show the value, so masking
 * continues until `clearPrivateInputs` removes it.
 */
export async function privateInputSecrets(orgId: string, sessionId: string, principalId: string,
  filter?: { label: string; origin: string }): Promise<string[]> {
  return withBrowserLoginStore(orgId, principalId, async () => {
    if (browserLoginMembershipInScope(orgId, principalId) === false) return [];
    const rows = await query<{ sealed_value: string }>(`SELECT sealed_value FROM tenant_private_inputs
      WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 AND sealed_value IS NOT NULL
        AND ($4::text IS NULL OR label=$4) AND ($5::text IS NULL OR origin=$5)`,
    [orgId, sessionId, principalId, filter?.label ?? null, filter?.origin ?? null]);
    return rows.map(row => open(row.sealed_value));
  });
}

/** Removes every request and value of this chat. */
export async function clearPrivateInputs(orgId: string, sessionId: string, principalId: string): Promise<void> {
  await withBrowserLoginStore(orgId, principalId, async () => {
    await query(`DELETE FROM tenant_private_inputs WHERE org_id=$1 AND session_id=$2 AND principal_id=$3`, [orgId, sessionId, principalId]);
  });
}
