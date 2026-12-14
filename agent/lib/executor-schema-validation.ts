import Ajv, { type AnySchema, type Options } from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

// JSON Schema lint restrictions reject some valid provider schemas. Keep schema
// and keyword validation strict, while allowing the full legal data contracts.
const options: Options = {
  strict: true,
  strictTypes: false,
  strictTuples: false,
  strictRequired: false,
  allowMatchingProperties: true,
  allowUnionTypes: true,
  ownProperties: true,
  allErrors: false,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  addUsedSchema: false,
};

const validators = {
  "draft-07": new Ajv(options),
  "2019-09": new Ajv2019(options),
  "2020-12": new Ajv2020(options),
};
for (const validator of Object.values(validators)) addFormats(validator);

// Gate checks stop at the first error; diagnostics need every failing path.
const diagnosticValidators = {
  "draft-07": new Ajv({ ...options, allErrors: true }),
  "2019-09": new Ajv2019({ ...options, allErrors: true }),
  "2020-12": new Ajv2020({ ...options, allErrors: true }),
};
for (const validator of Object.values(diagnosticValidators)) addFormats(validator);

// OpenAPI annotations that schemas converted from an OpenAPI document carry
// (Vercel's MCP tools mark every field with `example`). They describe a field
// and never constrain it, but strict mode rejects them as unknown keywords and
// would refuse every call to such a tool.
const OPENAPI_ANNOTATIONS = ["example", "externalDocs", "xml"] as const;
for (const validator of [...Object.values(validators), ...Object.values(diagnosticValidators)]) {
  for (const keyword of OPENAPI_ANNOTATIONS) validator.addKeyword({ keyword });
}

const dialects = {
  "draft-07": "http://json-schema.org/draft-07/schema#",
  "2019-09": "https://json-schema.org/draft/2019-09/schema",
  "2020-12": "https://json-schema.org/draft/2020-12/schema",
} as const;

function dialectFor(schema: Record<string, unknown>): keyof typeof validators | null {
  if (schema.$schema === undefined) return "draft-07";
  if (typeof schema.$schema !== "string") return null;
  const match = /^https?:\/\/json-schema\.org\/(draft-07|draft\/(2019-09|2020-12))\/schema#?$/u.exec(schema.$schema);
  if (match === null) return null;
  return match[1] === "draft-07" ? "draft-07" : match[2] as "2019-09" | "2020-12";
}

// `x-` keywords are vendor annotations (the GitHub MCP server marks owner and
// repo with x-mcp-header), never constraints. Strict mode rejects them as
// unknown, which would refuse every call to such a tool, so each one is
// registered as a no-op the first time a schema uses it. Other unknown
// keywords still fail closed. Registrations are bounded because catalogs are
// tenant-owned and the validators live for the whole process.
const VENDOR_KEYWORD = /^strict mode: unknown keyword: "(x-[A-Za-z0-9_-]{1,64})"$/u;
const MAX_VENDOR_KEYWORDS = 256;
const vendorKeywords = new WeakMap<object, number>();

function compileWithVendorKeywords(validator: (typeof validators)[keyof typeof validators], schema: AnySchema) {
  for (;;) {
    try {
      return validator.compile(schema);
    } catch (cause) {
      const keyword = cause instanceof Error ? VENDOR_KEYWORD.exec(cause.message)?.[1] : undefined;
      const registered = vendorKeywords.get(validator) ?? 0;
      if (keyword === undefined || validator.getKeyword(keyword) !== false || registered >= MAX_VENDOR_KEYWORDS) throw cause;
      validator.addKeyword({ keyword });
      vendorKeywords.set(validator, registered + 1);
    }
  }
}

function compileArgumentsSchema(schema: unknown, dialectValidators = validators): { validator: (typeof validators)[keyof typeof validators]; normalized: AnySchema } | null {
  if (typeof schema !== "boolean" && (schema === null || typeof schema !== "object" || Array.isArray(schema))) return null;
  const document = typeof schema === "boolean" ? schema : schema as Record<string, unknown>;
  const dialect = typeof document === "boolean" ? "draft-07" : dialectFor(document);
  if (dialect === null) return null;
  // A fixed operation is checked synchronously before any provider side effect.
  if (typeof document !== "boolean" && document.$async !== undefined) return null;
  return {
    validator: dialectValidators[dialect],
    normalized: typeof document === "boolean" || document.$schema === undefined
      ? document
      : { ...document, $schema: dialects[dialect] },
  };
}

/** Validate the selected live tool's contract without transforming arguments. */
export function executorSchemaArgumentsFit(schema: unknown, value: unknown): boolean {
  const compiled = compileArgumentsSchema(schema);
  if (compiled === null) return false;
  try {
    const validate = compileWithVendorKeywords(compiled.validator, compiled.normalized);
    if ("$async" in validate && validate.$async === true) return false;
    return validate(value) === true;
  } catch {
    // Malformed schemas, unsupported constraints and unresolved references must
    // stop the operation, including failures in branches not selected by input.
    return false;
  } finally {
    // Catalogs are tenant-owned and can change. Do not retain their schemas or
    // let a reused $id resolve to another tool's or tenant's previous contract.
    if (typeof compiled.normalized !== "boolean") compiled.validator.removeSchema(compiled.normalized);
  }
}

/** Whether the live tool's contract can be checked at all. A contract that
 * cannot is refused for every argument, so a caller must not report it as an
 * argument mistake the model could repair. */
export function executorSchemaUsable(schema: unknown): boolean {
  const compiled = compileArgumentsSchema(schema);
  if (compiled === null) return false;
  try {
    const validate = compileWithVendorKeywords(compiled.validator, compiled.normalized);
    return !("$async" in validate && validate.$async === true);
  } catch {
    return false;
  } finally {
    if (typeof compiled.normalized !== "boolean") compiled.validator.removeSchema(compiled.normalized);
  }
}

// The allErrors pass visits every failing branch, so an argument far larger
// than the eight kept paths could multiply validation cost. Past the node
// budget the first-error validator still names one failing path for the same
// work the gate check already does.
const DIAGNOSTIC_ARGUMENT_NODES = 4096;

function withinDiagnosticBudget(value: unknown): boolean {
  let seen = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (++seen > DIAGNOSTIC_ARGUMENT_NODES) return false;
    if (Array.isArray(current)) stack.push(...current as unknown[]);
    else if (current !== null && typeof current === "object") stack.push(...Object.values(current));
  }
  return true;
}

/** The dotted argument paths that failed the live tool's contract, so the model
 * can repair them instead of retrying blind. Null when the arguments fit; an
 * empty array when validation cannot run or the mismatch has no field path. */
export function executorSchemaArgumentMisfits(schema: unknown, value: unknown): string[] | null {
  const compiled = compileArgumentsSchema(schema,
    withinDiagnosticBudget(value) ? diagnosticValidators : validators);
  if (compiled === null) return [];
  try {
    const validate = compileWithVendorKeywords(compiled.validator, compiled.normalized);
    if ("$async" in validate && validate.$async === true) return [];
    if (validate(value) === true) return null;
    const paths = new Set<string>();
    for (const error of validate.errors ?? []) {
      // instancePath is a JSON Pointer; unescape ~1 and ~0 before joining.
      let path = error.instancePath.split("/").slice(1)
        .map(segment => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
        .join(".");
      const params = typeof error.params === "object" && error.params !== null
        ? error.params as Record<string, unknown>
        : {};
      // required and additionalProperties report on the object; name the member.
      const member = params.missingProperty ?? params.additionalProperty;
      if (typeof member === "string" && member.length > 0) path = path ? `${path}.${member}` : member;
      if (path.length > 0) paths.add(path);
      if (paths.size >= 8) break;
    }
    return [...paths].slice(0, 8);
  } catch {
    return [];
  } finally {
    if (typeof compiled.normalized !== "boolean") compiled.validator.removeSchema(compiled.normalized);
  }
}
