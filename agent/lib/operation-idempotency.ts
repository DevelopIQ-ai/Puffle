import { createHash } from "node:crypto";

/**
 * Optional provider retry keys. Saved permissions also allow operations with
 * no usable key; those writes use the shared durable dispatch claim instead.
 * A supported key stays stable across retries of the same run's operation.
 */

/** Parameter names, lower-cased with punctuation removed, that providers use for a client-chosen request key. */
const KEY_PARAMETER_NAMES = new Set(["idempotencykey", "xidempotencykey", "idempotencytoken", "clientrequestid", "clientmessageid"]);
/** Deep enough for `input.headers.Idempotency-Key` on an OpenAPI operation. */
const MAX_DEPTH = 4;

export interface IdempotencyParameter {
  /** Where the key goes in the operation's arguments. */
  path: readonly string[];
  format: "uuid" | "text";
  maxLength: number | null;
  minLength?: number;
  pattern?: string;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const normalized = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/gu, "");

function textKeyShape(pattern: string | undefined) {
  const match = pattern === undefined ? null
    : /^\^([A-Za-z0-9_-]*)\[(a-z0-9|0-9a-z|0-9a-f|a-f0-9|a-z|A-Z|A-Z0-9|0-9)\](?:\{(\d+)(?:,(\d*))?\}|([+*]))\$$/u.exec(pattern);
  return {
    prefix: match?.[1] ?? "",
    alphabet: match?.[2],
    minimum: match?.[3] === undefined ? 1 : Number(match[3]),
    maximum: match?.[3] === undefined || match[4] === "" ? Infinity : Number(match[4] ?? match[3])
  };
}

/**
 * The key parameter the operation's input schema declares, or null. Only a
 * declared string parameter counts, because a key sent to an operation that does
 * not know it is rejected or silently ignored, and an ignored key proves nothing.
 * Two candidates at the same depth are ambiguous and count as none.
 */
function declaredParameter(schema: unknown): IdempotencyParameter | null {
  let level: { path: string[]; schema: Record<string, unknown> }[] = [];
  const root = record(schema);
  if (root !== null) level = [{ path: [], schema: root }];
  for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth += 1) {
    const found: IdempotencyParameter[] = [];
    const next: typeof level = [];
    for (const { path, schema: current } of level) {
      for (const [name, value] of Object.entries(record(current.properties) ?? {})) {
        const property = record(value);
        if (property === null) continue;
        if (KEY_PARAMETER_NAMES.has(normalized(name)) && (property.type === undefined || property.type === "string")) {
          found.push({ path: [...path, name], format: property.format === "uuid" ? "uuid" : "text",
            maxLength: typeof property.maxLength === "number" && Number.isInteger(property.maxLength) ? property.maxLength : null,
            ...(typeof property.minLength === "number" ? { minLength: property.minLength } : {}),
            ...(typeof property.pattern === "string" ? { pattern: property.pattern } : {}) });
        } else if (record(property.properties) !== null) next.push({ path: [...path, name], schema: property });
      }
    }
    if (found.length === 1) {
      const parameter = found[0]!;
      const shape = textKeyShape(parameter.pattern);
      if (parameter.maxLength !== null && parameter.maxLength - shape.prefix.length < 16
        || shape.maximum < 16 || parameter.format === "uuid" && parameter.maxLength !== null && parameter.maxLength < 36) return null;
      return parameter;
    }
    if (found.length > 1) return null;
    level = next;
  }
  return null;
}

/** A schema that offers alternatives, as an operation does per connected account, is read as each alternative in turn. */
function alternatives(schema: unknown): unknown[] {
  const node = record(schema);
  const options = node === null ? null : Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
  return options === null ? [schema] : options.flatMap(alternatives);
}

/**
 * The key parameter an operation declares, or null. Every alternative of its schema must declare
 * the same one, so the key goes to the same place whichever account the call is bound to.
 */
export function idempotencyParameter(schema: unknown): IdempotencyParameter | null {
  const found = alternatives(schema).map(declaredParameter);
  const [first] = found;
  if (first === null || first === undefined) return null;
  return found.every(item => item !== null && item.path.join("\0") === first.path.join("\0")
    && item.format === first.format && item.maxLength === first.maxLength
    && item.minLength === first.minLength && item.pattern === first.pattern) ? first : null;
}

/** The same run and operation always produce the same key, so every retry of one write shares it. */
export function operationIdempotencyKey(runId: string, operationFingerprint: string,
  parameter: Pick<IdempotencyParameter, "format" | "maxLength" | "minLength" | "pattern">): string {
  const digest = createHash("sha256").update(`puffle-idempotency\0${runId}\0${operationFingerprint}`).digest();
  if (parameter.format === "uuid") {
    const bytes = Buffer.from(digest.subarray(0, 16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x50;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  // Common declared request-key shapes have a literal prefix and one bounded
  // alphabet. Other constraints are still checked against the final arguments
  // by the dispatch boundary, so an unsupported shape never leaves the process.
  const { prefix, alphabet, minimum, maximum } = textKeyShape(parameter.pattern);
  const length = Math.min(parameter.maxLength ?? Infinity, prefix.length + maximum,
    Math.max(48, parameter.minLength ?? 0, prefix.length + minimum));
  // Provider schemas are untrusted; bound the generated input even when they
  // ask for an impractical length. Final validation refuses that contract.
  const count = Math.max(0, Math.min(2048, length) - prefix.length);
  const hex = digest.toString("hex");
  const content = alphabet === "0-9" ? BigInt(`0x${hex}`).toString(10)
    : alphabet === "a-z" || alphabet === "A-Z"
      ? [...hex].map(char => String.fromCharCode((alphabet === "a-z" ? 97 : 65) + parseInt(char, 16))).join("")
      : alphabet === "A-Z0-9" ? hex.toUpperCase() : hex;
  return prefix + content.repeat(Math.ceil(count / content.length)).slice(0, count);
}

/** The arguments with the key set at its declared place, replacing any value the model supplied. */
export function withIdempotencyKey(args: Record<string, unknown>, parameter: IdempotencyParameter, key: string): Record<string, unknown> {
  const set = (target: Record<string, unknown>, path: readonly string[]): Record<string, unknown> => {
    const [head, ...rest] = path;
    if (head === undefined) return target;
    if (rest.length === 0) return { ...target, [head]: key };
    return { ...target, [head]: set(record(target[head]) ?? {}, rest) };
  };
  return set(args, parameter.path);
}
