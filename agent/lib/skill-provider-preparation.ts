import { createHash } from "node:crypto";
import { z } from "zod";
import { getDomain } from "tldts";
import { query, seal, open, transaction } from "@puffle/memory";
import { prepareRegistrationProgram } from "./connection-registration.ts";
import { connectionDocumentationProof, documentationPublishesEndpoint } from "./connection-documentation.ts";
import { connectionEndpointHash, recordConnectionRoute } from "./connection-discovery.ts";
import { openConnectionRecovery, type ConnectionRecoveryScope } from "./connection-recovery-store.ts";
import type { runExecutorCode } from "./executor.ts";
import { publicDocumentRequest } from "./mcp-client.ts";
import { memberId, verifiedAutomationMember, canManageWorkspaceConfig, withHumanOrgScope, type OrgCaller, type OrgScopedContext } from "./org.ts";
import { PROVIDER_PREPARATION_STALE_MINUTES, skillProviderDefinitionsSchema, skillReadOperationSchema, type SkillReadOperation, type SkillProviderForm, type SkillSetupConfiguration, type SkillSetupView } from "./skill-setup-contract.ts";
import { safeSkillSetupText } from "./skill-run-receipt.ts";

// Definitions contain public endpoints and secure template variables, never keys.
// They use the ordinary documented registration path and its permission checks.
export { skillProviderDefinitionsSchema } from "./skill-setup-contract.ts";

export class SkillProviderDefinitionError extends Error {
  constructor(readonly integration: string, readonly instruction: string) {
    super(`invalid_skill_provider_definition: ${instruction}`);
  }
}

/** A provider's durable preparation state is its own ledger: attempts are
 * monotone per revision and never reset, so an interrupted or rewritten
 * definition cannot restart a budget. */
const PROVIDER_ATTEMPT_LIMIT = 4;
const INSTALL_ATTEMPT_LIMIT = 80;
const PREPARATION_SLICE = 3;
const DOCUMENT_BYTES = 768 * 1024;

/** Retryable preparation causes: fresh evidence or a healthy executor can
 * finish them. Everything else needs new metadata from configure. */
const RETRYABLE_CODES = new Set([
  "needs_docs", "docs_unavailable", "catalog_unavailable", "definition_unconfirmed",
  "definition_candidate", "temporarily_unavailable", "outcome_unknown", "interrupted",
  "executor_unavailable", "not_configured", "rate_limited"
]);

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

interface ProviderRow {
  skill_revision?: number;
  integration: string;
  state: "unprepared" | "preparing" | "ready" | "failed" | "unsupported";
  definition: { code: string; docs: string[]; readOperations?: SkillReadOperation[] } | null;
  operation_grants?: string[];
  permission_revision?: number;
  attempts: number;
  last_code: string | null;
  last_message: string | null;
  canonical_integration: string | null;
  keyed?: KeyedProvider | null;
  credential_saved_at?: Date | null;
  started_at: Date | null;
}

/** One placement in a documented API-key method: the secret variable lands at
 * `carrier`/`name` after its literal prefix (for example Bearer ). */
export interface KeyedPlacement { carrier: "header" | "query"; name: string; variable: string; prefix: string }
export interface KeyedProvider { endpoint: string; placements: KeyedPlacement[]; operations?: SkillReadOperation[] }

/** Exact requests, not endpoint prefixes, are the units of key permission. */
function readOperations(parsed: Extract<ReturnType<typeof prepareRegistrationProgram>, { kind: "registration" }>, declared: unknown): SkillReadOperation[] {
  const supplied = z.array(skillReadOperationSchema).max(80).parse(declared ?? []);
  if (new Set(supplied.map(operation => operation.name)).size !== supplied.length) throw new Error("Duplicate read operation names.");
  const operations = new Map(supplied.map(operation => [operation.name, operation]));
  // HTTP GET is protocol read-only. POST cannot be inferred as a read from
  // its method: it needs documented read metadata and explicit manager consent.
  const spec = "spec" in parsed.definition ? parsed.definition.spec : null;
  let document: unknown = spec;
  try {
    if (spec && typeof spec === "object" && "kind" in spec && spec.kind === "blob" && "value" in spec) document = JSON.parse(String(spec.value));
  } catch { document = null; }
  if (document && typeof document === "object" && "paths" in document && document.paths && typeof document.paths === "object") {
    for (const [path, entry] of Object.entries(document.paths)) {
      const get = entry && typeof entry === "object" ? (entry as { get?: unknown }).get : null;
      if (!get || typeof get !== "object") continue;
      const op = get as { operationId?: unknown; summary?: unknown };
      const result = skillReadOperationSchema.safeParse({ name: op.operationId, method: "GET",
        path: `${new URL(parsed.endpoint).pathname.replace(/\/+$/u, "")}${path}`,
        description: typeof op.summary === "string" ? op.summary.slice(0, 300) : "Read provider data." });
      if (result.success && !operations.has(result.data.name)) operations.set(result.data.name, result.data);
    }
  }
  const values = [...operations.values()];
  if (values.length > 80 || new Set(values.map(op => `${op.method}:${op.path}`)).size !== values.length) throw new Error("Invalid or duplicate read operation routes.");
  const prefix = new URL(parsed.endpoint).pathname.replace(/\/+$/u, "");
  if (values.some(op => prefix && op.path !== prefix && !op.path.startsWith(`${prefix}/`))) throw new Error("Read operation is outside the verified endpoint scope.");
  return values;
}

const variableName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u);

/** A plain-HTTP definition whose whole authentication is one documented apiKey
 * method can take its key directly: the form writes into the tenant's sealed
 * credential store and the runtime attaches it to the verified endpoint, so no
 * connector registration is needed. MCP servers keep the executor path: their
 * endpoint is a protocol session, not a plain request. */
function keyedProvider(parsed: Extract<ReturnType<typeof prepareRegistrationProgram>, { kind: "registration" }>): KeyedProvider | null {
  // A GraphQL endpoint multiplexes reads and mutations on the same POST path.
  // It requires Executor's operation-level classification, not an HTTP grant.
  if (!("spec" in parsed.definition)) return null;
  const methods = Array.isArray(parsed.definition.authenticationTemplate) ? parsed.definition.authenticationTemplate : [];
  const keys = methods.filter(method => method && typeof method === "object" && (method as { type?: unknown }).type === "apiKey");
  if (keys.length !== 1 || methods.length !== 1) return null;
  const method = keys[0] as Record<string, unknown>;
  const placements: KeyedPlacement[] = [];
  for (const [property, carrier] of [["headers", "header"], ["queryParams", "query"]] as const) {
    const entries = method[property];
    if (entries === undefined || entries === null) continue;
    if (typeof entries !== "object" || Array.isArray(entries)) return null;
    for (const [name, value] of Object.entries(entries as Record<string, unknown>)) {
      if (!Array.isArray(value) || value.length === 0) return null;
      const last = value.at(-1);
      if (last === null || typeof last !== "object" || Array.isArray(last)
        || (last as { type?: unknown }).type !== "variable"
        || !variableName.safeParse((last as { name?: unknown }).name).success) return null;
      if (!value.slice(0, -1).every(part => typeof part === "string" && part.length <= 64)) return null;
      if (name.length === 0 || name.length > 128 || !/^[\w.~-]+$/u.test(name)) return null;
      placements.push({ carrier, name: carrier === "header" ? name.toLowerCase() : name,
        variable: (last as { name: string }).name, prefix: value.slice(0, -1).join("") });
    }
  }
  if (!placements.length) return null;
  try {
    const endpoint = new URL(parsed.endpoint);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.port || endpoint.hash || endpoint.search) return null;
    return { endpoint: endpoint.toString(), placements };
  } catch { return null; }
}

/** A connector provider whose verified definition is the same single-apiKey
 * shape gets the key form too: the skill-scoped key is an alternative to the
 * plugin account, and its attach scope is the identical verified endpoint. The
 * definition already passed documentation proof on the way to 'ready', so
 * re-reading it here invents no new scope. */
function keyedProviderFromRow(row: { state: string; keyed?: KeyedProvider | null; definition?: unknown }): KeyedProvider | null {
  if (row.keyed) {
    if (row.keyed.operations) return row.keyed;
    const code = row.definition && typeof row.definition === "object" ? (row.definition as { code?: unknown }).code : null;
    const parsed = typeof code === "string" ? prepareRegistrationProgram(code) : null;
    return parsed?.kind === "registration" ? { ...row.keyed, operations: readOperations(parsed, (row.definition as { readOperations?: unknown }).readOperations) } : row.keyed;
  }
  if (row.state !== "ready") return null;
  const code = row.definition && typeof row.definition === "object"
    ? (row.definition as { code?: unknown }).code : null;
  if (typeof code !== "string") return null;
  const parsed = prepareRegistrationProgram(code);
  if (parsed.kind !== "registration") return null;
  const keyed = keyedProvider(parsed);
  return keyed ? { ...keyed, operations: readOperations(parsed, (row.definition as { readOperations?: unknown }).readOperations) } : null;
}

export function providerForm(row: Pick<ProviderRow, "state" | "attempts" | "last_code" | "last_message">
  & { definition?: Record<string, unknown> | null; keyed?: KeyedProvider | null; credential_saved_at?: Date | null; operation_grants?: string[]; skill_revision?: number; permission_revision?: number }): SkillProviderForm {
  const keyed = keyedProviderFromRow(row);
  const fields = keyed ? [...new Set(keyed.placements.map(part => part.variable))] : [];
  return {
    status: row.state,
    retryable: row.state === "failed"
      && row.attempts < PROVIDER_ATTEMPT_LIMIT
      && (row.last_code === null || RETRYABLE_CODES.has(row.last_code)),
    attempts: row.attempts,
    ...(row.definition !== undefined && row.definition !== null ? { definition: true } : {}),
    ...(row.last_code ? { code: row.last_code } : {}),
    ...(row.last_message ? { message: row.last_message } : {}),
    ...(keyed ? { kind: "key" as const, fields, credential: row.credential_saved_at !== null && row.credential_saved_at !== undefined,
      formId: hash(JSON.stringify({ revision: row.skill_revision ?? 0, definition: row.definition ?? null, keyed, permissions: row.permission_revision ?? 0 })),
      operations: (keyed.operations ?? []).map(op => ({ ...op, allowed: row.operation_grants?.includes(op.name) === true })) } : {})
  };
}

export async function skillProviderForms(orgId: string, name: string, revision: number): Promise<Map<string, SkillProviderForm>> {
  const rows = await query<ProviderRow>(`SELECT skill_revision,integration,state,attempts,last_code,last_message,definition,keyed,credential_saved_at,operation_grants,permission_revision
    FROM org_skill_providers WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`, [orgId, name, revision]);
  return new Map(rows.map(row => [row.integration, providerForm(row)]));
}

function registrationProgram(definition: Record<string, unknown>): string {
  const value = { ...definition };
  const target = Object.hasOwn(value, "spec") ? "openapi.addSpec"
    : Object.hasOwn(value, "transport") ? "mcp.addServer" : "graphql.addIntegration";
  return `return await tools.executor.${target}(${JSON.stringify(value)});`;
}

/** The registrable domain a documentation URL must share with the endpoint.
 * Provider docs live on their own apex or a subdomain; an unrelated site that
 * happens to mention the endpoint is not documentation proof. The public
 * suffix list decides where the apex begins, so `api.provider.co.uk` shares
 * `provider.co.uk` and never the unrelated `other.co.uk`. */
function providerDomain(endpoint: string, docsUrl: string): boolean {
  try {
    const endpointHost = new URL(endpoint).hostname.toLowerCase();
    const docsHost = new URL(docsUrl).hostname.toLowerCase();
    if (docsHost === endpointHost) return true;
    const apex = getDomain(endpointHost, { allowPrivateDomains: true });
    return apex !== null && (docsHost === apex || docsHost.endsWith(`.${apex}`));
  } catch { return false; }
}

function validDocumentationUrls(urls: readonly string[]): string[] | null {
  const out: string[] = [];
  for (const value of urls) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password) return null;
      out.push(url.toString());
    } catch { return null; }
  }
  return out;
}

export interface ValidatedSkillProvider {
  integration: string;
  /** Canonical literal-only registration call, generated by the runtime from the structured definition. */
  code?: string;
  docs: string[];
  readOperations?: SkillReadOperation[];
  unsupported?: string;
}

export function validateSkillProviderDefinitions(configuration: SkillSetupConfiguration,
  definitions: z.infer<typeof skillProviderDefinitionsSchema> | undefined): ValidatedSkillProvider[] {
  return (definitions ?? []).map(entry => {
    const reject = (instruction: string): never => { throw new SkillProviderDefinitionError(entry.integration, instruction); };
    if (!configuration.requirements.some(item => item.integration === entry.integration)) {
      reject("List this provider in configuration.requirements before preparing its form.");
    }
    if (entry.unsupported !== undefined) {
      if (!safeSkillSetupText(entry.unsupported)) reject("Explain the unsupported provider without credential values.");
      return { integration: entry.integration, docs: [], unsupported: entry.unsupported };
    }
    if (entry.definition === undefined) reject("Supply a literal registration definition object or a documented unsupported explanation.");
    const definition = { ...entry.definition, slug: entry.integration };
    const code = registrationProgram(definition);
    const parsed = prepareRegistrationProgram(code);
    if (parsed.kind !== "registration") {
      return reject(parsed.kind === "invalid" ? parsed.message
        : "Use one literal registration definition object for openapi.addSpec ({slug, name, baseUrl, spec, authenticationTemplate}), mcp.addServer ({slug, name, transport: 'remote', endpoint, authenticationTemplate}) or graphql.addIntegration ({slug, name, endpoint, authenticationTemplate}).");
    }
    if (parsed.updateExisting) reject("Reuse existing connectors. Provider preparation cannot update a definition.");
    if (!publicDefinition(parsed.definition)) reject("Remove credential values from the public definition, including examples and descriptions. Keep credentials as secure template variables.");
    if (!Array.isArray(parsed.definition.authenticationTemplate)
      || !parsed.definition.authenticationTemplate.some(method => method !== null && typeof method === "object"
        && ((method as Record<string, unknown>).type === "apiKey" || (method as Record<string, unknown>).kind === "oauth2"))) {
      reject("Supply a documented API-key or OAuth authenticationTemplate with secure variables. A public or documentation-only connector cannot supply a key form.");
    }
    const docs = validDocumentationUrls(entry.docs)
      ?? reject("docs must be public https provider documentation URLs without embedded credentials.");
    if (docs.some(url => !providerDomain(parsed.endpoint, url))) {
      reject("docs must be documentation published by the provider itself: a page on the endpoint's own domain or a subdomain of it.");
    }
    let operations: SkillReadOperation[];
    try { operations = readOperations(parsed, entry.readOperations); } catch { return reject("Supply unique documented read operations with exact paths inside the verified endpoint."); }
    if (!operations.every(operation => safeSkillSetupText(operation.description))) reject("Remove credentials from operation descriptions.");
    return { integration: entry.integration, code, docs, ...(entry.readOperations ? { readOperations: operations } : {}) };
  });
}

function publicDefinition(value: unknown): boolean {
  if (typeof value === "string") {
    // OpenAPI blobs are structured literal metadata. Check their values, rather
    // than treating JSON field names such as Authorization as a pasted key.
    try { return publicDefinition(JSON.parse(value)); } catch {
      // These exact public auth-method names are prose, not credential values.
      // Actual schemes with a key, credential assignments and key patterns are
      // still scanned. Do not exempt arbitrary descriptions or example values.
      const prose = value.replace(/\bbearer api[- ]?key\b/giu, "API credential method")
        .replace(/\b(?:bearer token|api[-_]?key) authentication\b/giu, "credential authentication");
      return safeSkillSetupText(prose);
    }
  }
  if (Array.isArray(value)) return value.every(publicDefinition);
  return value === null || typeof value !== "object" || Object.values(value).every(publicDefinition);
}

/**
 * Saves the classified provider rows for one skill revision: every declared
 * requirement gets a durable row, supplied definitions become 'preparing',
 * documented refusals become 'unsupported', and unclassified requirements
 * become 'unprepared'. Rows for providers dropped from the configuration go
 * away with it; rows whose definition changed restart their claim but never
 * their attempt budget.
 */
export async function saveSkillProviderDefinitions(orgId: string, name: string, revision: number,
  configuration: SkillSetupConfiguration, entries: readonly ValidatedSkillProvider[]): Promise<void> {
  const items = entries.map(entry => ({
    integration: entry.integration,
    state: entry.unsupported !== undefined ? "unsupported" : "unprepared",
    definition: entry.code ? { code: entry.code, docs: entry.docs, ...(entry.readOperations ? { readOperations: entry.readOperations } : {}) } : null,
    message: entry.unsupported ?? null
  }));
  const declared = new Set(configuration.requirements.map(item => item.integration));
  await query(`INSERT INTO org_skill_providers (org_id,slug,skill_revision,integration,state,definition,last_message)
    SELECT $1,$2,$3,item.integration,item.state,item.definition::jsonb,item.message
    FROM jsonb_to_recordset($4::jsonb) AS item(integration text, state text, definition jsonb, message text)
    ON CONFLICT (org_id,slug,skill_revision,integration) DO UPDATE SET
      state = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN EXCLUDED.state ELSE org_skill_providers.state END,
      definition = EXCLUDED.definition,
      canonical_integration = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN NULL ELSE org_skill_providers.canonical_integration END,
      last_code = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN NULL ELSE org_skill_providers.last_code END,
      last_message = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN EXCLUDED.last_message ELSE org_skill_providers.last_message END,
      -- A changed definition may verify a different endpoint or stop being a
      -- plain key: the recorded keyed form and its stored credential pin to
      -- the definition they were issued for, so both clear on change.
      keyed = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN NULL ELSE org_skill_providers.keyed END,
      credential = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN NULL ELSE org_skill_providers.credential END,
      credential_saved_at = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN NULL ELSE org_skill_providers.credential_saved_at END,
      operation_grants = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN '[]'::jsonb ELSE org_skill_providers.operation_grants END,
      permission_revision = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN org_skill_providers.permission_revision+1 ELSE org_skill_providers.permission_revision END,
      started_at = CASE WHEN org_skill_providers.definition IS DISTINCT FROM EXCLUDED.definition
                 THEN NULL ELSE org_skill_providers.started_at END,
      updated_at = now()`,
    [orgId, name, revision, JSON.stringify(items)]);
  await query(`INSERT INTO org_skill_providers (org_id,slug,skill_revision,integration,state)
    SELECT $1,$2,$3,item.integration,'unprepared' FROM jsonb_to_recordset($4::jsonb) AS item(integration text)
    ON CONFLICT DO NOTHING`,
    [orgId, name, revision, JSON.stringify([...declared].map(integration => ({ integration })))]);
  await query(`DELETE FROM org_skill_providers WHERE org_id=$1 AND slug=$2 AND skill_revision=$3
    AND NOT (integration = ANY($4::text[]))`, [orgId, name, revision, [...declared]]);
}

interface PreparedOutcome { state: "ready" | "failed"; code: string; message?: string; canonical?: string }

function outcomeOf(result: Awaited<ReturnType<typeof runExecutorCode>>, integration: string): PreparedOutcome {
  if (result.status === "completed" && result.result && typeof result.result === "object") {
    const output = result.result as Record<string, unknown>;
    // Readiness belongs to the provider that was asked for: a registration
    // answered under a different slug cannot open this provider's form.
    if (output.status === "definition_ready") {
      return output.slug === integration
        ? { state: "ready", code: "definition_ready", canonical: output.slug }
        : { state: "failed", code: "definition_unconfirmed", message: "The registration answered under a different provider name." };
    }
    const code = typeof output.status === "string" ? output.status : "definition_unconfirmed";
    return { state: "failed", code };
  }
  if (result.status === "failed") {
    if (result.setupRepair === "verify_route") {
      return { state: "failed", code: "needs_docs", message: result.message };
    }
    const code = result.failure?.retryable === true ? result.failure.code : "registration_failed";
    return { state: "failed", code, message: result.message };
  }
  if (result.status === "interrupted") return { state: "failed", code: "interrupted" };
  return { state: "failed", code: "executor_unavailable", message: result.status === "not_configured" ? "Executor is not configured for this workspace." : undefined };
}

/** Fetches the declared provider documentation and proves it publishes the
 * definition's endpoint and authentication placement. Records the same durable
 * route and documentation evidence a validated route_check would, under this
 * installation's own preparation scope. */
async function recordProviderDocumentation(caller: OrgCaller, scope: { name: string; revision: number },
  parsed: Extract<ReturnType<typeof prepareRegistrationProgram>, { kind: "registration" }>,
  docs: readonly string[], fetch: typeof publicDocumentRequest): Promise<"verified" | "unverified" | "unavailable"> {
  const route = "transport" in parsed.definition ? "mcp" as const : "api" as const;
  const apiBase = "spec" in parsed.definition;
  const methods = Array.isArray(parsed.definition.authenticationTemplate) ? parsed.definition.authenticationTemplate : [];
  const keyNames = methods.flatMap(method => method && typeof method === "object" && (method as { type?: unknown }).type === "apiKey"
    ? [...Object.keys((method as { headers?: object }).headers ?? {}), ...Object.keys((method as { queryParams?: object }).queryParams ?? {})] : []);
  const oauth = methods.find(method => method && typeof method === "object" && (method as { kind?: unknown }).kind === "oauth2");
  const oauthUrls = oauth && "authorizationUrl" in oauth ? [oauth.authorizationUrl, oauth.tokenUrl] as string[] : [];
  let content: string | null = null;
  let sourceUrl: string | null = null;
  let sawPage = false;
  // Every declared page gets its chance: the first that is both provider-owned
  // and publishes the endpoint plus authentication is the proof, while a later
  // page can rescue verification an earlier one missed.
  for (const url of docs) {
    let page: Awaited<ReturnType<typeof publicDocumentRequest>>;
    try { page = await fetch(url, DOCUMENT_BYTES); } catch { continue; }
    if (page.status !== 200 || typeof page.body !== "string") continue;
    sawPage = true;
    // Ownership is judged on the page that actually answered. A redirect that
    // lands outside the provider's domain carries no documentation authority.
    const answered = typeof page.url === "string" ? page.url : url;
    if (!providerDomain(parsed.endpoint, answered)) continue;
    const found = (value: string, api = false) => documentationPublishesEndpoint(page.body, value, api);
    if (!found(parsed.endpoint, apiBase)) continue;
    let publishes = true;
    for (const item of oauthUrls) if (!found(item)) { publishes = false; break; }
    if (publishes && !oauth && !oauthUrls.length && keyNames.length
      && !keyNames.every(name => page.body.toLowerCase().includes(name.toLowerCase()))) publishes = false;
    if (publishes && oauth && !oauthUrls.length && !/oauth|authorization|bearer|token/iu.test(page.body)) publishes = false;
    if (!publishes) continue;
    content = page.body;
    sourceUrl = answered;
    break;
  }
  if (content === null || sourceUrl === null) return sawPage ? "unverified" : "unavailable";
  const preparationScope: ConnectionRecoveryScope = {
    orgId: caller.orgId, memberId: memberId(caller), sessionId: `skill-providers:${scope.name}`.slice(0, 512)
  };
  await openConnectionRecovery(preparationScope, "", parsed.service);
  const recovery = await query<{ generation: number }>(`SELECT generation FROM executor_connection_recovery
    WHERE org_id=$1 AND member_id=$2 AND session_id=$3`, [preparationScope.orgId, preparationScope.memberId, preparationScope.sessionId]);
  const generation = recovery[0]?.generation;
  if (generation === undefined) return "unavailable";
  await recordConnectionRoute(preparationScope, parsed.service, {
    route, status: "available", sourceUrl, endpoint: parsed.endpoint,
    authentication: keyNames.length ? "api_key" : oauth ? "oauth" : "none",
    excerpt: `Runtime-verified provider documentation at ${sourceUrl} publishes ${parsed.endpoint}.`
  }, {
    ok: true,
    sourceHash: hash(`skill-provider-docs:${sourceUrl}`),
    evidenceHash: hash(`skill-provider-docs:${sourceUrl}\0${hash(content)}`),
    endpointHash: connectionEndpointHash(route, parsed.endpoint)
  }, generation);
  return "verified";
}

/**
 * Advances the durable preparation of one installation's providers by at most
 * `limit` claimed attempts. Claims are atomic across drivers (configure, the
 * setup_status check and the console prepare route can run concurrently), the
 * per-provider and per-installation budgets are never reset, and every
 * executor run gets its own call identity so the durable ledger stays exact.
 */
export async function runSkillProviderPreparation(ctx: OrgScopedContext, scope: { name: string; revision?: number },
  options: { integration?: string; limit?: number; execute?: typeof runExecutorCode; fetch?: typeof publicDocumentRequest } = {}) {
  return withHumanOrgScope(ctx, async caller => {
    const member = await verifiedAutomationMember(caller, ctx.session.auth.current);
    if (!member || !canManageWorkspaceConfig(member)) return { attempted: [] as string[], providers: {} as Record<string, SkillProviderForm>, code: "manager_required" as const };
    const limit = Math.max(1, Math.min(options.limit ?? PREPARATION_SLICE, PREPARATION_SLICE));
    // Preparation binds to the skill revision whose setup rows carry it. A
    // saved setup is always at the live skill revision, so use that pair.
    const installed = await query<{ revision: number; skill_revision: number }>(
      `SELECT skill.revision, setup.skill_revision FROM org_skills skill
       JOIN org_skill_setups setup ON setup.org_id=skill.org_id AND setup.slug=skill.slug
       WHERE skill.org_id=$1 AND skill.slug=$2 AND skill.enabled=true AND skill.deleted=false`,
      [caller.orgId, scope.name]);
    const revision = scope.revision ?? installed[0]?.skill_revision;
    if (revision === undefined || installed[0]?.revision !== revision) {
      return { attempted: [] as string[], providers: {} as Record<string, SkillProviderForm>, code: "setup_unchecked" as const };
    }
    const rows = await query<ProviderRow>(`SELECT integration,state,definition,attempts,last_code,last_message,canonical_integration,started_at
      FROM org_skill_providers WHERE org_id=$1 AND slug=$2 AND skill_revision=$3
      ${options.integration ? "AND integration=$4" : ""} ORDER BY updated_at`,
      options.integration ? [caller.orgId, scope.name, revision, options.integration] : [caller.orgId, scope.name, revision]);
    if (options.integration && rows.length === 0) {
      const all = await skillProviderForms(caller.orgId, scope.name, revision);
      return { attempted: [] as string[], providers: Object.fromEntries(all), code: "provider_not_listed" as const };
    }
    const providers = new Map(rows.map(row => [row.integration, row]));
    const execute = options.execute ?? (await import("./executor.ts")).runExecutorCode;
    const attempted: string[] = [];
    const budgetRows = await query<{ total: number }>(`SELECT COALESCE(SUM(attempts),0)::int AS total FROM org_skill_providers WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`,
      [caller.orgId, scope.name, revision]);
    let remainingBudget = Math.max(0, INSTALL_ATTEMPT_LIMIT - Number(budgetRows[0]?.total ?? 0));
    for (const row of providers.values()) {
      if (attempted.length >= limit || remainingBudget <= 0) break;
      if (row.state === "unprepared" && row.definition === null) continue;
      if (row.state !== "unprepared" && row.state !== "preparing"
        && !(row.state === "failed" && row.attempts < PROVIDER_ATTEMPT_LIMIT
          && (row.last_code === null || RETRYABLE_CODES.has(row.last_code)))) continue;
      if (row.state === "preparing" && row.started_at !== null
        && Date.now() - row.started_at.getTime() < PROVIDER_PREPARATION_STALE_MINUTES * 60_000) continue;
      if (row.attempts >= PROVIDER_ATTEMPT_LIMIT) continue;
      const definition = row.definition;
      if (definition === null) continue;
      const parsed = prepareRegistrationProgram(definition.code);
      if (parsed.kind !== "registration") {
        await settleProvider(caller.orgId, scope.name, revision, row.integration,
          { state: "failed", code: "invalid_definition", message: "The saved provider definition is not a valid registration. Supply corrected providerDefinitions through configure." }, definition);
        continue;
      }
      // Verified documentation evidence is required before any registration run:
      // reuse an existing verified route for this provider, or verify the
      // definition's declared official docs now. Neither consumes the attempt.
      const recoveryScope = { orgId: caller.orgId, memberId: memberId(caller), sessionId: ctx.session.id ?? "" };
      const kind = "transport" in parsed.definition ? "mcp" as const : "api" as const;
      const keyAuth = (parsed.definition.authenticationTemplate as readonly Record<string, unknown>[] | undefined)
        ?.some(method => method.type === "apiKey") === true;
      let proof = await connectionDocumentationProof(recoveryScope, parsed.endpoint, kind,
        keyAuth ? "api_key" : undefined, parsed.service);
      if (!proof && definition.docs.length) {
        const checked = await recordProviderDocumentation(caller, { name: scope.name, revision }, parsed, definition.docs,
          options.fetch ?? publicDocumentRequest);
        if (checked === "verified") {
          proof = await connectionDocumentationProof(recoveryScope, parsed.endpoint, kind,
            keyAuth ? "api_key" : undefined, parsed.service);
        } else {
          await settleProvider(caller.orgId, scope.name, revision, row.integration, checked === "unavailable"
            ? { state: "failed", code: "docs_unavailable", message: "The declared provider documentation could not be fetched. Retry preparation once it is reachable, or supply corrected docs through configure." }
            : { state: "failed", code: "docs_unverified", message: "The declared documentation does not publish this endpoint and authentication. Supply corrected providerDefinitions through configure." }, definition);
          continue;
        }
      }
      if (!proof) {
        await query(`UPDATE org_skill_providers SET state='failed', last_code='needs_docs',
            last_message='Verified endpoint and authentication documentation is required. Record it with workspace connection_recovery mode route_check for this provider, or supply official docs URLs in configure providerDefinitions.', started_at=NULL, updated_at=now()
          WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND integration=$4
            AND (state<>'preparing' OR started_at IS NULL OR started_at < now() - interval '15 minutes')
            AND definition IS NOT DISTINCT FROM $5::jsonb`,
          [caller.orgId, scope.name, revision, row.integration, JSON.stringify(definition)]);
        continue;
      }
      // A documented apiKey-only definition is ready the moment its endpoint and
      // key placements are verified: the secure form takes the key directly, so
      // no connector registration (and no attempt) is needed or consumed.
      const baseKeyed = keyedProvider(parsed);
      const keyed = baseKeyed ? { ...baseKeyed, operations: readOperations(parsed, definition.readOperations) } : null;
      if (keyed) {
        await query(`UPDATE org_skill_providers SET state='ready', last_code='key_form_ready',
            last_message='The documented API-key form is verified. Enter the key from the Skills page; the runtime attaches it to requests for this endpoint only.',
            keyed=$5::jsonb, started_at=NULL, updated_at=now()
          WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND integration=$4
            AND definition IS NOT DISTINCT FROM $6::jsonb`,
          [caller.orgId, scope.name, revision, row.integration, JSON.stringify(keyed), JSON.stringify(definition)]);
        continue;
      }
      // The claim and the installation budget share one serialized decision:
      // locking the parent setup row for the width of this statement means
      // concurrent drivers see each other's attempt before claiming another.
      const claim = await transaction(async () => {
        await query(`SELECT 1 FROM org_skill_setups WHERE org_id=$1 AND slug=$2 FOR UPDATE`, [caller.orgId, scope.name]);
        const total = await query<{ total: number }>(`SELECT COALESCE(SUM(attempts),0)::int AS total FROM org_skill_providers
          WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`, [caller.orgId, scope.name, revision]);
        if (Number(total[0]?.total ?? 0) >= INSTALL_ATTEMPT_LIMIT) return [] as { attempts: number }[];
        return query<{ attempts: number }>(`UPDATE org_skill_providers
          SET state='preparing', attempts=attempts+1, started_at=now(), updated_at=now()
          WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND integration=$4 AND attempts<$5
            AND (state<>'preparing' OR started_at IS NULL OR started_at < now() - interval '15 minutes')
            AND (state='preparing' OR last_code IS NULL OR last_code=ANY($6::text[]))
            AND definition IS NOT DISTINCT FROM $7::jsonb
          RETURNING attempts`, [caller.orgId, scope.name, revision, row.integration, PROVIDER_ATTEMPT_LIMIT, [...RETRYABLE_CODES], JSON.stringify(definition)]);
      });
      if (!claim.length) continue;
      remainingBudget--;
      attempted.push(row.integration);
      const callId = `skill-provider:${scope.name}@${revision}:${row.integration}:${claim[0].attempts}`.slice(0, 200);
      const result = await execute(ctx, definition.code, callId, { name: scope.name, revision })
        .catch(() => ({ status: "failed" as const, message: "Provider preparation could not be confirmed. Check its saved definition before retrying." }));
      const outcome = outcomeOf(result, row.integration);
      await settleProvider(caller.orgId, scope.name, revision, row.integration, outcome, definition);
    }
    const all = await skillProviderForms(caller.orgId, scope.name, revision);
    return { attempted, providers: Object.fromEntries(all), ...(remainingBudget <= 0 ? { code: "installation_budget_exhausted" } : {}) };
  });
}

/** A settle answers the definition that was prepared: a replacement saved
 * mid-attempt must not inherit the earlier definition's result. */
async function settleProvider(orgId: string, name: string, revision: number, integration: string, outcome: PreparedOutcome,
  definition: ProviderRow["definition"]): Promise<void> {
  await query(`UPDATE org_skill_providers SET state=$5, last_code=$6, last_message=$7,
      canonical_integration=COALESCE($8, canonical_integration), started_at=NULL, updated_at=now()
    WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND integration=$4
      AND definition IS NOT DISTINCT FROM $9::jsonb`,
    [orgId, name, revision, integration, outcome.state, outcome.code, outcome.message ?? null, outcome.canonical ?? null, JSON.stringify(definition)]);
}

/** The completion projection a setup view shares between configure's result
 * and a setup_status check: whether classification and required forms are
 * done, plus the model-facing per-provider summary. */
export function skillSetupCompletion(setup: SkillSetupView) {
  // Required providers owe a ready form whatever their connection state,
  // including a catalog entry still waiting for its account. Optional
  // providers owe only classification; a failed or unsupported optional form
  // can never block.
  const pendingProviders = setup.requirements.filter(item =>
    item.form?.status !== "ready" && item.state !== "connected"
    && (item.required || item.form === undefined || item.form.status === "unprepared")).map(item => item.integration);
  const pendingOperations = setup.requirements.filter(item => item.required && item.state === "needs_operation").map(item => item.integration);
  const preparingProviders = setup.requirements.filter(item => item.form?.status === "preparing").map(item => item.integration);
  // An executable contract must name at least one documented invocation: an
  // empty commands list would claim configured yet mismatch every task argv.
  const contractPending = !!setup.configuration && setup.configuration.runtime !== "instructions"
    && setup.configuration.runtime !== "unsupported"
    && (setup.configuration.execution === undefined || setup.configuration.execution.commands.length === 0);
  const setupComplete = !!setup.configuration
    && !["unchecked", "stale", "needs_review", "unsupported"].includes(setup.status)
    && !contractPending && pendingProviders.length === 0 && pendingOperations.length === 0;
  // Preparation, planning and search steps are satisfied per task run: the
  // model performs each host step and cites evidence in the run input.
  // Surfacing them here keeps a parked preparation_required from being the
  // first place the requirement is ever visible.
  const pendingPreparation = setup.configuration?.workflow
    .filter(step => step.phase === "preparation" || step.phase === "planning" || step.phase === "search")
    .map(step => ({ id: step.id, phase: step.phase, description: step.description })) ?? [];
  return {
    setupComplete, contractPending, pendingProviders, pendingOperations, preparingProviders, pendingPreparation,
    providers: setup.requirements.map(item => ({
      integration: item.integration, required: item.required,
      ready: item.required !== true || item.form?.status === "ready",
      status: item.form?.status, retryable: item.form?.retryable,
      ...(item.form?.status === "failed" && item.form.code === "needs_docs" ? { setupRepair: "verify_route" as const } : {})
    }))
  };
}

/** Persisting a plan is not successful installation of its provider forms. */
export function skillProviderSetupResult(saved: { saved: boolean; name: string; revision: number },
  setup: SkillSetupView) {
  const completion = skillSetupCompletion(setup);
  if (completion.setupComplete) return { ...saved, status: "configured" as const, ...completion };
  return { ...saved, saved: false, setupSaved: saved.saved, status: "blocked" as const,
    code: completion.contractPending ? "execution_contract_required"
      : completion.pendingProviders.length === 0 && completion.pendingOperations.length ? "provider_operations_incomplete" : "provider_forms_incomplete",
    ...completion,
    instruction: completion.contractPending
      ? "The saved configuration lacks an execution contract. Call configure again adding configuration.execution: the pinned command templates (<name> slots for declared parameters), dependency setup argv, allowed input files and public hosts, all from the pinned setup docs. Keep the existing requirements and workflow unchanged."
      : completion.pendingProviders.length === 0 && completion.pendingOperations.length
      ? "Provider forms exist, but the configured read operations are unavailable. If a direct key form lacks documented operations matching requirement tools, repair providerDefinitions.readOperations through configure. Otherwise the manager must allow the required reads in Skills, or resolve the live connector operation permissions. Do not retry form registration. Report specific operation blockers and leave setup incomplete. Account or key presence does not establish operation readiness."
      : "Installation setup is incomplete. pendingProviders lists required providers without a usable form and every provider still unclassified. Continue this installation: for each pending provider, call configure with a structured providerDefinitions entry carrying either a literal registration definition plus its official docs URLs, or a documented unsupported explanation. Providers with verified documentation keep preparing through the resumable preparation job; call setup_status to check their state. Do not ask for keys or start sign-in. Do not report setup ready while required forms are missing." };
}

/**
 * The Skills page's direct key entry: a workspace manager writes the key into
 * the tenant's sealed credential column for one provider of one skill
 * revision. Only the verified key form may be saved: the provider has to be
 * ready with a recorded keyed definition, and every documented variable gets a
 * value. The sealed value is never returned, logged, or projected anywhere.
 */
export async function saveSkillProviderCredential(ctx: OrgScopedContext,
  input: { name: string; integration: string; fields: Record<string, string>; operations?: string[]; formId?: string },
  dependencies: { seal?: typeof seal } = {}) {
  return withHumanOrgScope(ctx, async caller => {
    const member = await verifiedAutomationMember(caller, ctx.session.auth.current);
    if (!member || !canManageWorkspaceConfig(member)) return { ok: false as const, code: "manager_required" as const };
    const rows = await query<{ skill_revision: number; keyed: KeyedProvider | null; state: string; definition: { code: string; docs: string[] } | null; credential_saved_at: Date | null; permission_revision: number }>(
      `SELECT provider.skill_revision, provider.keyed, provider.state, provider.definition, provider.credential_saved_at, provider.permission_revision
       FROM org_skill_providers provider
       JOIN org_skills skill ON skill.org_id=provider.org_id AND skill.slug=provider.slug
         AND skill.revision=provider.skill_revision AND skill.enabled=true AND skill.deleted=false
       WHERE provider.org_id=$1 AND provider.slug=$2 AND provider.integration=$3
       ORDER BY provider.skill_revision DESC LIMIT 1`,
      [caller.orgId, input.name, input.integration]);
    const row = rows[0];
    const keyed = row ? keyedProviderFromRow(row) : null;
    if (!keyed || row.state !== "ready") return { ok: false as const, code: "key_form_unavailable" as const };
    const grants = input.operations ?? [];
    if (!Array.isArray(grants) || grants.length > 80 || new Set(grants).size !== grants.length
      || !grants.every(name => typeof name === "string" && keyed.operations?.some(op => op.name === name))) {
      return { ok: false as const, code: "operation_permissions_invalid" as const };
    }
    const formId = hash(JSON.stringify({ revision: row.skill_revision, definition: row.definition ?? null, keyed, permissions: row.permission_revision }));
    if (input.formId !== formId) {
      return { ok: false as const, code: "key_form_unavailable" as const };
    }
    const expected = new Set(keyed.placements.map(part => part.variable));
    const supplied = input.fields;
    if (supplied === null || typeof supplied !== "object" || Array.isArray(supplied)) return { ok: false as const, code: "fields_invalid" as const };
    const keys = Object.keys(supplied);
    const permissionsOnly = keys.length === 0 && row.credential_saved_at !== null && input.formId === formId;
    if (!permissionsOnly && (keys.length !== expected.size || !keys.every(key => expected.has(key)))) return { ok: false as const, code: "fields_invalid" as const };
    if (!keys.every(key => typeof supplied[key] === "string" && supplied[key].length > 0 && supplied[key].length <= 2048 && supplied[key].trim() === supplied[key])) {
      return { ok: false as const, code: "fields_invalid" as const };
    }
    const sealed = permissionsOnly ? null : (dependencies.seal ?? seal)(JSON.stringify(supplied));
    // The key pins to the exact validated form and definition: a replacement
    // saved between the form check and this write updates no row, so the
    // caller re-reads the current form instead of storing the key for an
    // endpoint it was never verified against. The permission version also
    // prevents older forms from restoring grants after a key or grant change.
    const written = await query(`UPDATE org_skill_providers SET credential=COALESCE($5,credential), credential_saved_at=CASE WHEN $5::text IS NULL THEN credential_saved_at ELSE now() END,
        keyed=$6::jsonb, operation_grants=$8::jsonb, permission_revision=permission_revision+1, updated_at=now()
      WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND integration=$4 AND state='ready'
        AND definition IS NOT DISTINCT FROM $7::jsonb
        AND keyed IS NOT DISTINCT FROM $9::jsonb
        AND permission_revision=$10
        AND ($5::text IS NOT NULL OR credential IS NOT NULL)
        AND EXISTS (SELECT 1 FROM org_skills skill WHERE skill.org_id=$1 AND skill.slug=$2
          AND skill.revision=$3 AND skill.enabled=true AND skill.deleted=false)
      RETURNING integration`,
      [caller.orgId, input.name, row.skill_revision, input.integration, sealed, JSON.stringify(keyed), row.definition ? JSON.stringify(row.definition) : null, JSON.stringify(grants), row.keyed ? JSON.stringify(row.keyed) : null, row.permission_revision]);
    if (!written.length) return { ok: false as const, code: "key_form_unavailable" as const };
    return { ok: true as const };
  });
}

/** Removing a stored key is the same manager action as saving one. */
export async function clearSkillProviderCredential(ctx: OrgScopedContext, input: { name: string; integration: string }) {
  return withHumanOrgScope(ctx, async caller => {
    const member = await verifiedAutomationMember(caller, ctx.session.auth.current);
    if (!member || !canManageWorkspaceConfig(member)) return { ok: false as const, code: "manager_required" as const };
    await query(`UPDATE org_skill_providers SET credential=NULL, credential_saved_at=NULL, operation_grants='[]'::jsonb, permission_revision=permission_revision+1, updated_at=now()
      WHERE org_id=$1 AND slug=$2 AND integration=$3`,
      [caller.orgId, input.name, input.integration]);
    return { ok: true as const };
  });
}

const RUN_ENVIRONMENT_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;
const RUN_ENVIRONMENT_BLOCKED = /^(?:PUFFLE_|NODE_|PYTHON|LD_|DYLD_|SSL_|REQUESTS_)/u;
/** Proxy and loader names are dangerous in full, but `HTTP_API_KEY` is a
 * legitimate documented credential name and must reach the lane. */
const RUN_ENVIRONMENT_BLOCKED_EXACT = new Set(["PATH", "HOME", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

/**
 * Lane activation for stored keys: the engine runs in a credential-free
 * environment and only attempts a provider's lane when its documented variable
 * names exist there, so every saved key contributes those names plus its
 * verified endpoint host to the isolated computer as placeholders. Values
 * never cross the bridge: the broker attaches the opened credential at egress.
 */
export async function keyedRunEnvironment(orgId: string, slug: string, revision: number,
  requirements: { integration: string; environment?: string[] }[]): Promise<{ hosts: string[]; environment: string[] }> {
  const rows = await query<{ integration: string; keyed: KeyedProvider }>(
    `SELECT integration,keyed FROM org_skill_providers
     WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND state='ready' AND keyed IS NOT NULL AND credential IS NOT NULL`,
    [orgId, slug, revision]);
  const declared = new Map(requirements.map(item => [item.integration, item.environment ?? []]));
  const hosts = new Set<string>();
  const environment = new Set<string>();
  for (const row of rows) {
    try { hosts.add(new URL(row.keyed.endpoint).hostname); } catch { continue; }
    for (const name of [...(declared.get(row.integration) ?? []), ...row.keyed.placements.map(part => part.variable)]) {
      if (RUN_ENVIRONMENT_NAME.test(name) && !RUN_ENVIRONMENT_BLOCKED.test(name) && !RUN_ENVIRONMENT_BLOCKED_EXACT.has(name)) environment.add(name);
    }
  }
  // All providers fit the same bounds the runner accepts. Never silently drop
  // a connected provider's names: oversized metadata requires configuration repair.
  if (environment.size > 1024) throw new Error("Skill credential environment exceeds its limit.");
  return { hosts: [...hosts].slice(0, 40), environment: [...environment] };
}

/**
 * The runtime attach read: for a run of `slug` at `revision`, find the keyed
 * provider whose verified endpoint hosts `url`. The endpoint's own path scope
 * is the credential boundary: a stored key can only leave the runtime inside
 * the documented provider path, never to another host or an undeclared route.
 */
export async function keyedSkillCredential(orgId: string, slug: string, revision: number, url: URL):
  Promise<{ integration: string; placements: KeyedPlacement[]; values: Record<string, string>; operations: SkillReadOperation[] } | null> {
  const rows = await query<{ integration: string; keyed: KeyedProvider; credential: string; operation_grants: string[] }>(
    `SELECT integration,keyed,credential,operation_grants FROM org_skill_providers
     WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND state='ready' AND keyed IS NOT NULL AND credential IS NOT NULL`,
    [orgId, slug, revision]);
  for (const row of rows) {
    let endpoint: URL;
    try { endpoint = new URL(row.keyed.endpoint); } catch { continue; }
    if (url.hostname.toLowerCase() !== endpoint.hostname.toLowerCase()) continue;
    const prefix = endpoint.pathname.replace(/\/+$/u, "");
    if (prefix !== "" && !(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) continue;
    let values: Record<string, string>;
    try { values = JSON.parse(open(row.credential)) as Record<string, string>; } catch { continue; }
    if (values === null || typeof values !== "object" || Array.isArray(values)) continue;
    if (!row.keyed.placements.every(part => typeof values[part.variable] === "string" && values[part.variable].length > 0)) continue;
    return { integration: row.integration, placements: row.keyed.placements, values,
      operations: (row.keyed.operations ?? []).filter(op => row.operation_grants.includes(op.name)) };
  }
  return null;
}
