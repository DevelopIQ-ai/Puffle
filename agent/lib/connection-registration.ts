import { parse } from "acorn";
import { z } from "zod";

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u).refine(value => value !== "executor");
const publicUrl = z.string().url().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash
      && ![...url.searchParams.keys()].some(key => /(?:token|secret|password|credential|authorization|api.?key)/iu.test(key));
  } catch { return false; }
});
const variable = z.object({ type: z.literal("variable"), name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u) }).strict();
const placement = z.array(z.union([z.string().max(80), variable])).max(4)
  .refine(parts => parts.some(part => typeof part !== "string"), "credentials must use secure variables");
const keyAuth = z.object({
  slug, type: z.literal("apiKey"), label: z.string().max(80).optional(),
  headers: z.record(z.string().regex(/^[a-zA-Z0-9-]+$/u), placement).optional(),
  queryParams: z.record(z.string().regex(/^[a-zA-Z0-9_-]+$/u), placement).optional()
}).strict().refine(value => Object.keys(value.headers ?? {}).length + Object.keys(value.queryParams ?? {}).length > 0);
const auth = z.array(z.union([z.object({ kind: z.literal("oauth2") }).strict(), z.object({ kind: z.literal("none") }).strict(), keyAuth])).min(1).max(3);
const common = { slug, name: z.string().min(1).max(120), authenticationTemplate: auth };
const mcp = z.object({ ...common, transport: z.literal("remote"), endpoint: publicUrl, updateExisting: z.boolean().optional() }).strict();
// OpenAPI OAuth needs explicit endpoints and scopes; MCP's discovery shorthand
// is not an OpenAPI authentication definition.
const openapiOAuth = z.object({
  slug, kind: z.literal("oauth2"), authorizationUrl: publicUrl, tokenUrl: publicUrl,
  scopes: z.array(z.string().min(1).max(256)).max(100), resource: publicUrl.nullable().optional(),
  supportsClientIdMetadataDocument: z.boolean().optional()
}).strict();
const openapiAuth = z.preprocess(value => Array.isArray(value) && value.length === 1
  && value[0]?.kind === "none" && Object.keys(value[0]).length === 1 ? [] : value,
z.array(z.union([keyAuth, openapiOAuth])).max(3));
// Normalize literal shorthand before validating. No model expression is executed.
const openapiSpec = z.preprocess(value => {
  if (typeof value === "string") return { kind: "url", url: value };
  if (value && typeof value === "object" && "openapi" in value && !("kind" in value)) {
    return { kind: "blob", value: JSON.stringify(value) };
  }
  return value;
}, z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("url"), url: publicUrl }).strict(),
  z.object({ kind: z.literal("blob"), value: z.string().max(16_000) }).strict()
]));
const openapi = z.object({
  ...common,
  authenticationTemplate: openapiAuth,
  spec: openapiSpec,
  updateExisting: z.boolean().optional(),
  baseUrl: publicUrl, displayDomain: z.string().max(253).optional()
}).strict();
const graphql = z.object({ ...common, endpoint: publicUrl, updateExisting: z.boolean().optional() }).strict();

type Node = { type: string; [key: string]: unknown };
const node = (value: unknown): Node => value as Node;
const unwrap = (value: Node) => value.type === "AwaitExpression" ? node(value.argument) : value;
function path(value: Node): string | null {
  if (value.type === "Identifier") return String(value.name);
  if (value.type !== "MemberExpression" || value.computed || value.optional) return null;
  const base = path(node(value.object));
  return base ? `${base}.${String(node(value.property).name)}` : null;
}
function literal(value: Node, constants: Map<string, unknown>): unknown {
  if (value.type === "Literal" && (value.value === null || ["string", "number", "boolean"].includes(typeof value.value))) return value.value;
  if (value.type === "Identifier" && constants.has(String(value.name))) return constants.get(String(value.name));
  if (value.type === "ArrayExpression") return (value.elements as Node[]).map(item => literal(item, constants));
  if (value.type === "ObjectExpression") {
    const result: Record<string, unknown> = Object.create(null);
    for (const property of value.properties as Node[]) {
      if (property.type !== "Property" || property.computed || property.method || property.kind !== "init") throw new Error("not a literal property");
      const key = node(property.key);
      const name = key.type === "Identifier" ? String(key.name) : String(key.value);
      if (["__proto__", "prototype", "constructor"].includes(name) || Object.hasOwn(result, name)) throw new Error("invalid property");
      result[name] = literal(node(property.value), constants);
    }
    return result;
  }
  throw new Error("registration values must be literals");
}

export type RegistrationProgram =
  | { kind: "none" }
  | { kind: "invalid"; message: string }
  | { kind: "registration"; service: string; endpoint: string; definition: Record<string, unknown>; updateExisting?: boolean; urls: string[]; code: string; readCode: string };

/** The model proposes a definition. Runtime owns catalog inspection and add/read-back.
 * No model program containing registration is executed as arbitrary setup code. */
export function prepareRegistrationProgram(code: string, scopedCatalog = false): RegistrationProgram {
  if (!/\b(?:addServer|addSpec|addIntegration)\b/u.test(code)) return { kind: "none" };
  // Mentions inside search strings and comments are ordinary discovery code.
  try {
    const tree = parse(code, { ecmaVersion: "latest", sourceType: "module", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
    const containsRegistration = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return false;
      if (Array.isArray(value)) return value.some(containsRegistration);
      const item = value as Node;
      if (item.type === "MemberExpression") {
        const property = node(item.property);
        if (/(?:^|\.)(?:addServer|addSpec|addIntegration)$/u.test(String(property.name ?? property.value))) return true;
      }
      return Object.values(value).some(containsRegistration);
    };
    if (!containsRegistration(tree)) return { kind: "none" };
  } catch { /* The literal parser below returns a model-safe repair instruction. */ }
  const invalid: RegistrationProgram = { kind: "invalid", message:
    "Register one verified remote definition in a separate run: return await tools.executor.mcp.addServer({ slug, name, transport: 'remote', endpoint, authenticationTemplate }); OpenAPI addSpec and GraphQL addIntegration use the same literal-only form. Runtime checks the catalog and reads the saved definition back. Do not mix registration with searches, account setup, other calls, or executable expressions. Use provider documentation; keep credentials as secure template variables." };
  try {
    const program = parse(code, { ecmaVersion: "latest", sourceType: "module", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
    const constants = new Map<string, unknown>();
    let call: Node | null = null;
    for (const statement of program.body as unknown as Node[]) {
      if (statement.type === "VariableDeclaration" && statement.kind === "const" && call === null) {
        for (const declaration of statement.declarations as Node[]) {
          const id = node(declaration.id);
          if (id.type !== "Identifier" || constants.has(String(id.name))) return invalid;
          constants.set(String(id.name), literal(node(declaration.init), constants));
        }
      } else if (statement.type === "ReturnStatement" && call === null) call = unwrap(node(statement.argument));
      else return invalid;
    }
    if (call?.type !== "CallExpression" || call.optional || (call.arguments as unknown[]).length !== 1) return invalid;
    const target = path(node(call.callee));
    const schema = target === "tools.executor.mcp.addServer" ? mcp
      : target === "tools.executor.openapi.addSpec" ? openapi
      : target === "tools.executor.graphql.addIntegration" ? graphql : null;
    if (!schema) return invalid;
    const input = literal(node((call.arguments as unknown[])[0]), constants);
    const result = schema.safeParse(input);
    if (!result.success) {
      const authentication = input && typeof input === "object"
        ? (input as Record<string, unknown>).authenticationTemplate : undefined;
      const methods = Array.isArray(authentication) ? authentication : [authentication];
      const keyOnly = methods.length > 0 && methods.every(method => method && typeof method === "object"
        && method.kind !== "oauth2" && (method.type === "apiKey" || method.kind === "apiKey"
          || Object.hasOwn(method, "headers") || Object.hasOwn(method, "queryParams")));
      const authenticationHint = !result.error.issues.some(issue => issue.path[0] === "authenticationTemplate")
        ? "" : keyOnly
          ? " Invalid authenticationTemplate: supply an array of methods, for example authenticationTemplate: [{ slug: 'api-key', type: 'apiKey', label: 'api key', headers: { Authorization: ['Bearer ', { type: 'variable', name: 'value' }] } }]. API-key methods use type: 'apiKey', not kind: 'apiKey'. Keep the documented secure variable binding."
          : " Invalid authenticationTemplate: supply an array of methods matching the documented authentication."
            + (target === "tools.executor.openapi.addSpec" ? ""
              : " For a documented public MCP or GraphQL endpoint, use exactly authenticationTemplate: [{ kind: 'none' }]; an omitted field or [] is invalid. Only use none when fetched documentation explicitly confirms no authentication.")
            + " Preserve every required authentication method and its secure bindings. Never replace required authentication with none to pass validation.";
      const otherFields = [...new Set(result.error.issues
        .flatMap((issue) => {
          const prefix = issue.path.map(String).join(".");
          // Strict objects report unknown members in keys, not path.
          if (issue.code === "unrecognized_keys" && "keys" in issue) {
            return issue.keys.map(key => (prefix === "" ? key : `${prefix}.${key}`));
          }
          return prefix === "" ? [] : [prefix];
        })
        .filter(name => !(authenticationHint.length > 0
          && (name === "authenticationTemplate" || name.startsWith("authenticationTemplate.")))))];
      const reservedSlug = input && typeof input === "object" && (input as Record<string, unknown>).slug === "executor";
      const fieldHint = (otherFields.length === 0 ? ""
        : ` Invalid argument${otherFields.length === 1 ? "" : "s"}: ${otherFields.join(", ")}.`)
        + (reservedSlug ? " The slug executor is reserved for Puffle's own connector runtime; choose another stable slug for this service, such as executor-sh." : "");
      return { kind: "invalid", message: (target === "tools.executor.openapi.addSpec"
      ? "OpenAPI registration arguments are invalid. Use return await tools.executor.openapi.addSpec({ slug, name, baseUrl, spec: { kind: 'url', url: 'https://provider.example/documented-spec.json' }, authenticationTemplate }); For a generated document, spec is { kind: 'blob', value: '<JSON document>' }; a literal OpenAPI object is also accepted. OAuth entries require slug, kind: 'oauth2', authorizationUrl, tokenUrl, and scopes from official documentation; MCP's bare { kind: 'oauth2' } is insufficient. Use an empty authenticationTemplate only for a documented public API. Do not guess endpoints or remove required authentication. If app setup is unsuitable, check connection_recovery mode browser for website access."
      : invalid.message) + fieldHint + authenticationHint };
    }
    const updateExisting = "updateExisting" in result.data && result.data.updateExisting === true;
    const { updateExisting: _update, ...args } = result.data as typeof result.data & { updateExisting?: boolean };
    const endpoint = "endpoint" in args ? args.endpoint : args.baseUrl;
    if ("spec" in args && args.spec.kind === "blob") {
      const spec = JSON.parse(args.spec.value);
      if (!spec.openapi || !spec.paths || Object.keys(spec.paths).length > 40) return invalid;
      // A generated bounded spec cannot switch request origins per operation
      // or load unchecked remote references.
      const check = (value: unknown): boolean => {
        if (!value || typeof value !== "object") return true;
        if (Array.isArray(value)) return value.every(check);
        return Object.entries(value).every(([key, item]) =>
          key === "$ref" ? typeof item === "string" && item.startsWith("#/")
            : key === "servers" ? Array.isArray(item) && item.every(server => server?.url === endpoint)
            : check(item));
      };
      if (!check(spec)) return invalid;
    }
    const oauthUrls = args.authenticationTemplate.flatMap(method => "authorizationUrl" in method
      ? [method.authorizationUrl, method.tokenUrl, ...(method.resource ? [method.resource] : [])] : []);
    return { kind: "registration", service: args.slug, endpoint, definition: args, ...(updateExisting ? { updateExisting: true } : {}), urls: [endpoint, ...oauthUrls, ...("spec" in args && args.spec.kind === "url" ? [args.spec.url] : [])], code: registrationCode(target!, args, endpoint, updateExisting, scopedCatalog), readCode: registrationCode(target!, args, endpoint, true, scopedCatalog) };
  } catch (cause) {
    const location = cause instanceof SyntaxError ? (cause as SyntaxError & { loc?: { line?: number; column?: number } }).loc : undefined;
    return location && Number.isSafeInteger(location.line) && Number.isSafeInteger(location.column)
      ? { kind: "invalid", message: `Registration JavaScript has invalid syntax at line ${location.line}, column ${location.column}. Repair the literal object and its brackets before retrying. For a generated API spec, use a small literal OpenAPI object with only the read operation needed for verification. Never put credentials in code.` }
      : invalid;
  }
}

/** Self-contained because Executor's JavaScript sandbox has no URL global.
 * Only compare ordinary HTTP URLs. Unhandled URL syntax fails the catalog read
 * closed rather than guessing equivalence and adding a possible duplicate. */
export function catalogEndpointKey(value: unknown): string | null {
  if (value === undefined || value === null) return null; // Local stdio definitions have no endpoint.
  if (typeof value !== "string") throw new Error("catalog_endpoint_invalid");
  const parts = /^(https?):\/\/([a-z0-9.-]+|\[[a-f0-9:]+\])(?::([0-9]+))?(\/[^?#]*)?(\?[^#]*)?$/i.exec(value);
  if (!parts || /[^\x21-\x7e]|\\/u.test(value)) throw new Error("catalog_endpoint_invalid");
  const scheme = parts[1]!.toLowerCase();
  const host = parts[2]!.toLowerCase();
  const port = parts[3] ? Number(parts[3]) : null;
  if (port !== null && (port < 1 || port > 65535)) throw new Error("catalog_endpoint_invalid");
  const path = parts[4] ?? "/";
  if (path.split("/").some(segment => /^\.{1,2}$/u.test(segment.replace(/%2e/giu, ".")))) {
    throw new Error("catalog_endpoint_invalid");
  }
  const authority = host + (port === null || port === (scheme === "https" ? 443 : 80) ? "" : `:${port}`);
  // A query is part of endpoint identity; never trim slashes from its value.
  return `${scheme}://${authority}${path.replace(/\/$/u, "")}${parts[5] ?? ""}`;
}

/** Runtime-authored catalog inspection. Older Executors ignore endpoint filters,
 * so inspect actual configuration instead of trusting the filter to work. Only
 * canonical identifiers and readiness are returned, never stored configuration. */
export function registrationCode(target: string, args: Record<string, unknown>, endpoint: string, readOnly = false, scopedCatalog = false): string {
  if (!["tools.executor.mcp.addServer", "tools.executor.openapi.addSpec", "tools.executor.graphql.addIntegration"].includes(target)) throw new Error("invalid registration target");
  return `
const definition = ${JSON.stringify(args)};
const endpoint = ${JSON.stringify(endpoint)};
const normalized = ${catalogEndpointKey.toString()};
const catalog = async () => {
  const expectedEndpoint = normalized(endpoint);
  if (expectedEndpoint === null) throw new Error("catalog_endpoint_invalid");
  ${scopedCatalog ? `// Scoped grants allow safe endpoint matching, never stored configuration reads.
  const description = await tools.describe.tool({ path: "executor.coreTools.integrations.list" });
  if (typeof description.inputTypeScript !== "string" || !/\\bendpoint\\??\\s*:/.test(description.inputTypeScript)) throw new Error("catalog_endpoint_filter_unavailable");` : ""}
  const result = await tools.executor.coreTools.integrations.list({ endpoint });
  if (result.ok !== true) throw new Error("catalog_read_failed");
  const rows = result.data?.integrations ?? result.data?.items ?? result.data;
  if (!Array.isArray(rows) || rows.length > 80) throw new Error("catalog_shape_invalid");
  const matches = [];
  for (const row of rows) {
    if (row.slug === "executor" || row.kind === "executor") continue;
    if (typeof row.slug !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(row.slug)) throw new Error("catalog_shape_invalid");
    ${scopedCatalog ? `matches.push(row);` : `// Legacy Executors may ignore the endpoint filter. Verify their saved configuration.
    const read = await tools.executor.mcp.getServer({ slug: row.slug });
    if (read.ok !== true || !read.data?.integration) throw new Error("catalog_read_failed");
    const entry = read.data.integration;
    const config = entry.config ?? entry;
    const candidateEndpoint = normalized(config.endpoint ?? config.baseUrl);
    if (candidateEndpoint !== null && candidateEndpoint === expectedEndpoint) matches.push(row);
    else if (row.slug === definition.slug) throw new Error("catalog_slug_conflict");`}
  }
  return matches;
};
let matches;
try { matches = await catalog(); } catch { return { status: "catalog_unavailable" }; }
if (matches.length > 1) return { status: "catalog_ambiguous", instruction: "More than one saved definition matches this endpoint. No registration was attempted. Do not keep inspecting tool schemas or try another slug. Check connection_recovery mode browser for website access and explain that the catalog needs reconciliation." };
if (matches.length === 1) return { reused: true, instruction: "The saved definition was reused. This does not add proposed operations. To expand or replace a connector, submit its documented definition with updateExisting: true; a workspace admin is required. Verify required tools on the existing account before claiming the task is supported.", status: "${scopedCatalog ? "definition_candidate" : "definition_ready"}", slug: matches[0].slug${scopedCatalog ? ", registrationAttempted: false" : ""} };
${readOnly ? 'return { status: "definition_missing" };' : `
let rejection;
try {
  const added = await ${target}(definition);
  if (added?.ok === false) {
    const code = added.error?.code ?? added.error?._tag;
    // Retain only explicit rejections known to happen before a catalog write.
    if (code === "catalog_registration_disabled") rejection = "executor_capability_missing";
    else if (["validation_error", "invalid_arguments", "invalid_params"].includes(code)) rejection = "request_rejected";
  }
} catch { /* A thrown error may be a lost acknowledgement. Always read back. */ }
matches = await catalog();
return matches.length === 1 ? { status: "${scopedCatalog ? "definition_candidate" : "definition_ready"}", slug: matches[0].slug${scopedCatalog ? ", registrationAttempted: true" : ""} }
  : rejection && matches.length === 0 ? { status: "registration_rejected", failureCode: rejection }
  : { status: "definition_unconfirmed", instruction: "Registration was attempted but not confirmed. Do not claim the connector was registered or connected. Do not repeat registration. Check workspace connection_recovery mode browser for a website alternative; opening the website cannot duplicate this definition-only write." };`}`;
}

/** Scoped tool output omits stored addresses. Read only safe catalog metadata
 * in the runtime before promoting a candidate to a confirmed definition. */
export async function confirmCatalogDefinition(result: Record<string, unknown>, endpoint: string | undefined,
  read: (slug: string) => Promise<unknown>): Promise<Record<string, unknown>> {
  if (result.status !== "definition_candidate") return result;
  try {
    if (!endpoint || typeof result.slug !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/u.test(result.slug)) throw new Error("invalid candidate");
    const metadata = await read(result.slug) as { slug?: unknown; displayUrl?: unknown } | null;
    if (metadata?.slug === result.slug && catalogEndpointKey(metadata.displayUrl) === catalogEndpointKey(endpoint)) {
      return { status: "definition_ready", slug: result.slug, ...(result.reused === true ? { reused: true, instruction: result.instruction } : {}) };
    }
  } catch { /* A missing, failed, or mismatched read cannot confirm registration. */ }
  return result.registrationAttempted === false ? { status: "catalog_unavailable" }
    : { status: "definition_unconfirmed", instruction: "The saved connector address could not be verified. Do not claim it is ready or repeat registration. Inspect the catalog before continuing." };
}
