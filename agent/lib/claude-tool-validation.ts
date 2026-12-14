import { createHash } from "node:crypto";

/**
 * Which schema rule a rejected Claude tool call broke, reduced to facts that
 * are safe to export: a fixed issue class, a path made only of names the tool
 * schema itself declares, and type names. Argument values, model-supplied
 * keys, enum options and zod messages never leave this module.
 */
export type ClaudeToolValidationIssue =
  | "missing_required_field" | "wrong_type" | "unexpected_fields" | "invalid_value"
  | "no_matching_variant" | "out_of_range" | "invalid_format" | "other";

export interface ClaudeToolValidationDetail {
  readonly issue: ClaudeToolValidationIssue;
  /** `input.filePath`, `input.items[].n`; `*` stands for a key the schema did not name. */
  readonly schemaPath: string;
  readonly expected?: string;
  readonly received?: string;
  readonly issueCount: number;
  /** Sorted distinct issue classes across every reported issue, comma separated. */
  readonly issueKinds: string;
}

type JsonSchema = Record<string, unknown>;
type Issue = { code?: unknown; path?: unknown; expected?: unknown; format?: unknown; origin?: unknown; errors?: unknown };

const typeNames = new Set(["string", "number", "int", "integer", "boolean", "object", "array", "null", "undefined", "bigint", "date", "nan", "never", "unknown", "any", "symbol", "tuple", "record", "map", "set"]);
const formatNames = /^[a-z0-9_]{1,32}$/u;
const MAX_PATH_SEGMENTS = 12;

/** Short stable id of the schema Claude was validated against, so drift between deploys is visible. */
export function schemaFingerprint(schema: unknown): string {
  return createHash("sha256").update(stableJson(schema)).digest("hex").slice(0, 12);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as JsonSchema)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The JSON type of a value, never the value. */
export function receivedType(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function asSchema(value: unknown): JsonSchema | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonSchema : undefined;
}

function resolveRef(root: JsonSchema, schema: JsonSchema): JsonSchema {
  const ref = schema.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return schema;
  let target: unknown = root;
  for (const part of ref.slice(2).split("/")) target = asSchema(target)?.[part.replace(/~1/gu, "/").replace(/~0/gu, "~")];
  return asSchema(target) ?? schema;
}

/** Every alternative a value at this point may be checked against. */
function branches(root: JsonSchema, schema: JsonSchema, depth = 0): JsonSchema[] {
  const resolved = resolveRef(root, schema);
  if (depth > 8) return [resolved];
  const nested = ["anyOf", "oneOf", "allOf"].flatMap(key => Array.isArray(resolved[key]) ? resolved[key] as unknown[] : [])
    .flatMap(entry => { const sub = asSchema(entry); return sub ? branches(root, sub, depth + 1) : []; });
  return [resolved, ...nested];
}

function childSchemas(root: JsonSchema, schemas: JsonSchema[], segment: string | number): { label: string; next: JsonSchema[] } | undefined {
  const options = schemas.flatMap(schema => branches(root, schema));
  if (typeof segment === "number") {
    const next = options.flatMap(schema => {
      if (Array.isArray(schema.prefixItems)) { const item = asSchema(schema.prefixItems[segment]); if (item) return [item]; }
      const items = asSchema(schema.items);
      return items ? [items] : [];
    });
    return next.length ? { label: "[]", next } : undefined;
  }
  const declared = options.flatMap(schema => { const child = asSchema(asSchema(schema.properties)?.[segment]); return child ? [child] : []; });
  if (declared.length) return { label: `.${segment}`, next: declared };
  const open = options.flatMap(schema => { const child = asSchema(schema.additionalProperties); return child ? [child] : []; });
  return open.length ? { label: ".*", next: open } : undefined;
}

/** The schema nodes a path reaches, or undefined once it leaves what the schema declares. */
function schemasAt(root: JsonSchema, path: readonly unknown[]): JsonSchema[] | undefined {
  if (path[0] !== "input") return undefined;
  let schemas: JsonSchema[] = [root];
  for (const segment of path.slice(1, MAX_PATH_SEGMENTS + 1)) {
    if (typeof segment !== "string" && typeof segment !== "number") return undefined;
    const child = childSchemas(root, schemas, segment);
    if (!child) return undefined;
    schemas = child.next;
  }
  return path.length > MAX_PATH_SEGMENTS + 1 ? undefined : schemas;
}

/**
 * Renders an issue path using only names the schema declares. The first
 * segment is the bridge's own `input` wrapper. Anything the schema cannot
 * vouch for ends the path with `*`, so a model-invented key is never logged.
 */
function schemaPath(toolSchema: JsonSchema, path: readonly unknown[]): string {
  if (path.length === 0) return "$";
  if (path[0] !== "input") return "*";
  let rendered = "input";
  let schemas: JsonSchema[] = [toolSchema];
  for (const segment of path.slice(1, MAX_PATH_SEGMENTS + 1)) {
    if (typeof segment !== "string" && typeof segment !== "number") return `${rendered}.*`;
    const child = childSchemas(toolSchema, schemas, segment);
    if (!child) return `${rendered}${typeof segment === "number" ? "[]" : ".*"}`;
    rendered += child.label;
    schemas = child.next;
  }
  return path.length > MAX_PATH_SEGMENTS + 1 ? `${rendered}.*` : rendered;
}

function valueAt(root: unknown, path: readonly unknown[]): unknown {
  let value = root;
  for (const segment of path) {
    if (typeof value !== "object" || value === null || (typeof segment !== "string" && typeof segment !== "number")) return undefined;
    if (!Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string | number, unknown>)[segment];
  }
  return value;
}

function safeType(value: unknown): string | undefined {
  return typeof value === "string" && typeNames.has(value) ? value : undefined;
}

function issuePath(issue: Issue): unknown[] {
  return Array.isArray(issue.path) ? issue.path as unknown[] : [];
}

/** A branch's fixed value for a discriminator key: `const`, or a one-value `enum`. */
function fixedValue(root: JsonSchema, branch: JsonSchema, key: string): unknown {
  const property = asSchema(asSchema(resolveRef(root, branch).properties)?.[key]);
  if (!property) return undefined;
  const resolved = resolveRef(root, property);
  if ("const" in resolved) return resolved.const;
  return Array.isArray(resolved.enum) && resolved.enum.length === 1 ? resolved.enum[0] : undefined;
}

/** A union's alternatives, in the order zod reports their errors. */
function unionBranches(root: JsonSchema, schemas: readonly JsonSchema[], count: number): JsonSchema[] | undefined {
  for (const schema of schemas) {
    const resolved = resolveRef(root, schema);
    for (const key of ["oneOf", "anyOf"]) {
      const list = resolved[key];
      if (Array.isArray(list) && list.length === count && list.every(entry => asSchema(entry))) return list as JsonSchema[];
    }
  }
  return undefined;
}

type Resolved = { issue: Issue; path: unknown[] };

/**
 * A union that failed on an object naming its variant (todo's `action`) is
 * explained by that variant's own errors, so the reported path reaches the
 * field that actually broke instead of stopping at the union.
 */
function resolveUnion(root: JsonSchema, args: unknown, issue: Issue, path: unknown[], depth: number): Resolved[] {
  const errors = issue.errors;
  const value = valueAt(args, path);
  if (depth > 6 || !Array.isArray(errors) || typeof value !== "object" || value === null || Array.isArray(value)) return [{ issue, path }];
  const schemas = schemasAt(root, path);
  const branches = schemas && unionBranches(root, schemas, errors.length);
  if (!branches) return [{ issue, path }];
  const candidates = Object.keys(asSchema(resolveRef(root, branches[0]!).properties) ?? {})
    .filter(key => branches.every(branch => fixedValue(root, branch, key) !== undefined));
  for (const key of candidates) {
    const own = (value as Record<string, unknown>)[key];
    const index = branches.findIndex(branch => fixedValue(root, branch, key) === own);
    if (index < 0) {
      // No variant has this discriminator: the discriminator itself is the broken field.
      const expected = typeof fixedValue(root, branches[0]!, key);
      return [{ issue: { code: Object.hasOwn(value, key) ? "invalid_value" : "invalid_type", expected }, path: [...path, key] }];
    }
    const chosen = errors[index];
    if (!Array.isArray(chosen) || chosen.length === 0) return [{ issue, path }];
    // Every error of the chosen variant counts, so a renamed field there is missing plus unexpected.
    return (chosen as Issue[]).flatMap(inner => resolveIssue(root, args, inner, [...path, ...issuePath(inner)], depth + 1));
  }
  return [{ issue, path }];
}

function resolveIssue(root: JsonSchema, args: unknown, issue: Issue, path: unknown[], depth = 0): Resolved[] {
  return issue.code === "invalid_union" ? resolveUnion(root, args, issue, path, depth) : [{ issue, path }];
}

/** Expected types named by a union's branches, when each branch failed on the value itself. */
function unionExpected(errors: unknown): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  const types = new Set<string>();
  for (const branch of errors) {
    if (!Array.isArray(branch)) return undefined;
    const own = branch.find(issue => issuePath(issue as Issue).length === 0) as Issue | undefined;
    const type = own?.code === "invalid_type" ? safeType(own.expected) : undefined;
    if (!type) return undefined;
    types.add(type);
  }
  return types.size ? [...types].sort().join("|") : undefined;
}

type Classified = Omit<ClaudeToolValidationDetail, "schemaPath" | "issueCount" | "issueKinds">;

function classify(issue: Issue, value: unknown): Classified {
  const received = receivedType(value);
  switch (issue.code) {
    case "invalid_type":
      return { issue: received === "missing" ? "missing_required_field" : "wrong_type",
        ...(safeType(issue.expected) ? { expected: safeType(issue.expected) } : {}), received };
    // Only how many: the keys themselves are model-supplied.
    case "unrecognized_keys": return { issue: "unexpected_fields", received: `${Array.isArray((issue as { keys?: unknown }).keys) ? ((issue as { keys: unknown[] }).keys).length : 0}_keys` };
    case "invalid_value": return { issue: "invalid_value", expected: "allowed_value", received };
    case "invalid_union": {
      // Every alternative rejected the value's own type, as with a JSON string where an object belongs.
      const expected = unionExpected(issue.errors);
      return expected ? { issue: "wrong_type", expected, received } : { issue: "no_matching_variant", received };
    }
    case "too_small":
    case "too_big": return { issue: "out_of_range", expected: issue.code === "too_small" ? "minimum" : "maximum", received };
    case "invalid_format": return { issue: "invalid_format",
      ...(typeof issue.format === "string" && formatNames.test(issue.format) ? { expected: issue.format } : {}), received };
    default: return { issue: "other", received };
  }
}

/** First failed rule of a rejected call. Returns undefined when the error is not a recognisable zod error. */
export function describeValidationFailure(toolSchema: unknown, args: unknown, error: unknown): ClaudeToolValidationDetail | undefined {
  const issues = (error as { issues?: unknown } | undefined)?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return undefined;
  const root = asSchema(toolSchema) ?? {};
  const resolved = (issues as Issue[]).flatMap(issue => resolveIssue(root, args, issue, issuePath(issue)))
    .map(({ issue: found, path }) => ({ path, ...classify(found, valueAt(args, path)) }));
  const first = resolved[0]!;
  // Every distinct class, so a renamed field (missing plus unexpected) differs from a forgotten one.
  const issueKinds = [...new Set(resolved.map(entry => entry.issue))].sort().join(",");
  const { path, ...detail } = first;
  return { ...detail, schemaPath: schemaPath(root, path), issueCount: resolved.length, issueKinds };
}
