/**
 * The secure secret card's contract: what Puffle's trusted workspace tool
 * returns when it asks a person for a secret, read strictly so the model can
 * never turn prose into a form. Only names, labels and what the secret is for
 * travel here; a value never does. Pure, so the console can import it.
 */

export const SECRET_REQUEST_FIELD_LIMIT = 3;
export const SECRET_REQUEST_PURPOSE_LIMIT = 240;

export interface SecretRequestField {
  /** The environment variable the value is saved as, e.g. GETLEADS_PASSWORD. */
  name: string;
  /** What the person types, e.g. "Password". */
  label: string;
  /** False for something that is not secret, such as an email address. */
  secret: boolean;
  /** True for a value that spans lines, such as a private key. */
  multiline: boolean;
}

export interface SecretRequest {
  request: string;
  purpose: string;
  /** The website or API host the secret is for, or "" when none was named. */
  host: string;
  fields: SecretRequestField[];
}

const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

function text(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > limit ? null : trimmed;
}

/** Accept only the structured needs_secret result of Puffle's trusted workspace tool. */
export function readSecretRequest(toolName: string | undefined, output: unknown): SecretRequest | null {
  if (toolName !== "workspace") return null;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return null;
  const record = output as Record<string, unknown>;
  if (record.ok !== true || record.status !== "needs_secret") return null;
  if (typeof record.request !== "string" || !REQUEST_ID.test(record.request)) return null;
  const purpose = text(record.purpose, SECRET_REQUEST_PURPOSE_LIMIT);
  if (purpose === null) return null;
  const host = typeof record.host === "string" && (record.host === "" || HOST.test(record.host)) ? record.host : null;
  if (host === null) return null;
  if (!Array.isArray(record.fields) || record.fields.length === 0 || record.fields.length > SECRET_REQUEST_FIELD_LIMIT) return null;
  const seen = new Set<string>();
  const fields: SecretRequestField[] = [];
  for (const candidate of record.fields) {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
    const field = candidate as Record<string, unknown>;
    if (typeof field.name !== "string" || !FIELD_NAME.test(field.name) || seen.has(field.name)) return null;
    const label = text(field.label, 60);
    if (label === null) return null;
    seen.add(field.name);
    fields.push({ name: field.name, label, secret: field.secret !== false, multiline: field.multiline === true });
  }
  return { request: record.request, purpose, host, fields };
}

/** Serialize just what is needed to redraw the card, never its tool prose. */
export function secretRequestDisplay(toolName: string | undefined, output: unknown): Record<string, unknown> | undefined {
  const request = readSecretRequest(toolName, output);
  return request === null ? undefined : { ok: true, status: "needs_secret", ...request };
}
