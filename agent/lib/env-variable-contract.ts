/**
 * What an environment variable may look like, shared by the console form and
 * the store that checks it again. Pure, so the browser can import it.
 */

export type EnvVariableScope = "organization" | "personal";

export const ENV_VARIABLE_NAME_LIMIT = 128;
export const ENV_VARIABLE_VALUE_LIMIT = 32_768;
export const ENV_VARIABLE_NOTE_LIMIT = 240;
/**
 * The shortest value Puffle may send or put on its computer. A very short
 * value cannot be told apart from ordinary text in an answer, so it could not
 * be reliably scrubbed.
 */
export const ENV_VARIABLE_SENDABLE_MIN = 8;
/** How many one bulk add may carry. */
export const ENV_VARIABLE_BATCH_LIMIT = 100;
/** How many one scope may hold: an org's list, or one member's own. */
export const ENV_VARIABLES_PER_SCOPE = 300;

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A name a shell would accept as a variable: a letter or underscore, then letters, digits and underscores. */
export function isValidEnvVariableName(name: string): boolean {
  return name.length <= ENV_VARIABLE_NAME_LIMIT && NAME_PATTERN.test(name);
}

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * Reduces what a person typed for an allowed host to a bare lowercase host:
 * a pasted `https://api.example.com/v1/` becomes `api.example.com`. Blank
 * stays blank, which means the variable is stored but never sent anywhere.
 */
export function normalizeAllowedHost(input: string): string {
  let host = input.trim().toLowerCase();
  host = host.replace(/^https:\/\//, "");
  const end = host.search(/[/?#]/);
  if (end !== -1) host = host.slice(0, end);
  return host.replace(/\.$/, "");
}

/**
 * A public DNS host name with at least two labels and no port, scheme or
 * path. An IP address is refused: a key is only ever sent to a named service.
 */
export function isValidAllowedHost(host: string): boolean {
  if (host === "") return true;
  if (host.length > 253 || /^[0-9.]+$/.test(host)) return false;
  const labels = host.split(".");
  return labels.length >= 2 && labels.every((label) => HOST_LABEL.test(label)) && /[a-z]/.test(labels[labels.length - 1]);
}

/**
 * An email reduced to what a person needs to recognize their own account:
 * `dana@gmail.com` becomes `d***@gmail.com`.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** The metadata every member allowed to see a variable may read. Never the value. */
export interface EnvVariableView {
  id: string;
  scope: EnvVariableScope;
  name: string;
  /** The only host Puffle may send the value to, or "" when it may not use it. */
  allowedHost: string;
  /** What the person said it is for, such as "Password for acme.com". "" when none. */
  note: string;
  /** Whether commands on Puffle's computer get this variable in their environment. */
  onComputer: boolean;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface EnvVariableDraft {
  name: string;
  value: string;
}

export interface ParsedEnvFile {
  entries: EnvVariableDraft[];
  /** One-based line numbers that are neither blank, a comment, nor `NAME=value`. */
  invalidLines: number[];
}

/**
 * Reads `.env` text: one `NAME=value` per line, an optional `export ` before
 * the name, blank lines and `#` comments skipped. A value wrapped in matching
 * single or double quotes loses them. Later lines win over earlier ones with
 * the same name, as they would in a shell.
 */
export function parseEnvFile(text: string): ParsedEnvFile {
  const byName = new Map<string, string>();
  const invalidLines: number[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const match = /^(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(line);
    if (match === null || !isValidEnvVariableName(match[1])) {
      invalidLines.push(index + 1);
      return;
    }
    let value = match[2].trim();
    if (value.length >= 2 && (value[0] === "\"" || value[0] === "'") && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    byName.delete(match[1]);
    byName.set(match[1], value);
  });
  return { entries: [...byName].map(([name, value]) => ({ name, value })), invalidLines };
}
