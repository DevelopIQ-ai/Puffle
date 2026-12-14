import { runOperationArgumentsFit } from "./run-operation-contract.ts";
import { executeRunOperation } from "../tools/run.ts";
import type { OrgScopedContext } from "./org.ts";
import type { SkillBinding } from "./skill-run-contract.ts";
import { keyedApiRequest, publicDocumentRequest } from "./mcp-client.ts";
import { executorInventory, executorIntegrationTools } from "./executor.ts";
import { keyedSkillCredential } from "./skill-provider-preparation.ts";
import { query } from "@puffle/memory";
import { withOrgScope } from "./org.ts";
import { z } from "zod";
import { skillWebSearch } from "./skill-web-search.ts";

export interface SkillBrokerRequest { id: number; kind: "operation" | "http" | "web_search"; binding?: string; arguments?: Record<string, unknown>; url?: string; method?: string; body?: string }
export interface SkillSearchBudget { remaining: number }
export interface SkillBrokerResponse { status: number; body: unknown; contentType: string; verifiedKeyedOperation?: { integration: string; name: string } }
export async function preflightSkillBindings(ctx: OrgScopedContext, bindings: SkillBinding[], dependencies: { inventory?: typeof executorInventory; catalog?: typeof executorIntegrationTools } = {}): Promise<string | null> {
  if (!bindings.length) return null;
  const inventory = await (dependencies.inventory ?? executorInventory)(ctx);
  if (inventory.status !== "ready") return "connection_required";
  for (const binding of bindings) {
    const [integration, owner, ...parts] = binding.connection.split(".");
    const connection = parts.join(".");
    if ((owner !== "org" && owner !== "user") || !inventory.integrations.some(item => item.slug === integration
      && item.connections.some(account => account.owner === owner && account.name === connection && account.invocationEnabled !== false))) return "connection_required";
    const catalog = await (dependencies.catalog ?? executorIntegrationTools)(ctx, integration, { owner, connection, tool: binding.tool });
    if (catalog.status !== "ready") return "connection_required";
    const tool = catalog.tools.find(item => item.name === binding.tool);
    if (!tool) return "operation_unavailable";
    const account = tool.accounts?.find(item => item.owner === owner && item.connection === connection);
    if (tool.readOnly !== true || tool.destructive === true || account?.readOnly === false || account?.destructive === true) return "read_operation_required";
  }
  return null;
}
/** Resolves the run's saved skill credential for an http destination. The run
 * row pins slug and revision, so a request can only borrow the key this
 * installation's managers stored for exactly this provider endpoint. */
async function keyedCredentialLookup(ctx: OrgScopedContext, runKey: string, url: URL) {
  return withOrgScope(ctx, async caller => {
    const rows = await query<{ slug: string; skill_revision: number }>(
      `SELECT slug, skill_revision FROM org_skill_runs WHERE org_id=$1 AND run_key=$2`,
      [caller.orgId, runKey]);
    const run = rows[0];
    if (!run) return null;
    return keyedSkillCredential(caller.orgId, run.slug, run.skill_revision, url);
    // A lookup failure degrades to the anonymous public path: the key simply
    // does not attach, it can never leak to an unverified destination.
  }).catch(() => null);
}

export async function dispatchSkillRequest(ctx: OrgScopedContext, runKey: string, request: SkillBrokerRequest,
  policy: { bindings: SkillBinding[]; publicHosts: string[]; hostCapabilities?: readonly "web_search"[]; searchBudget?: SkillSearchBudget },
  dependencies: { operation?: typeof executeRunOperation; document?: typeof publicDocumentRequest;
    keyed?: typeof keyedCredentialLookup; keyedRequest?: typeof keyedApiRequest; search?: typeof skillWebSearch; signal?: AbortSignal } = {}): Promise<SkillBrokerResponse> {
  const failure = (status: number, code: string): SkillBrokerResponse => ({ status, body: { error: code }, contentType: "application/json" });
  if (!Number.isInteger(request.id) || request.id < 0 || request.id >= 80 || JSON.stringify(request).length > 20_000) return failure(400, "request_limit");
  if (request.kind === "web_search") {
    if (!policy.hostCapabilities?.includes("web_search")) return failure(403, "capability_not_granted");
    const parsed = z.object({ query: z.string().trim().min(1).max(1000) }).strict().safeParse(request.arguments);
    if (!parsed.success) return failure(400, "invalid_search_query");
    const budget = policy.searchBudget;
    if (!budget || !Number.isInteger(budget.remaining) || budget.remaining <= 0 || budget.remaining > 4) return failure(429, "search_limit");
    // Reserve before awaiting. Failed calls consume the budget too.
    budget.remaining -= 1;
    try {
      const body = await (dependencies.search ?? skillWebSearch)(ctx, parsed.data.query, dependencies.signal);
      return { status: 200, body, contentType: "application/json" };
    } catch { return failure(502, "web_search_unavailable"); }
  }
  let binding: SkillBinding | undefined;
  let arguments_: Record<string, unknown>;
  if (request.kind === "operation") {
    binding = policy.bindings.find(candidate => candidate.name === request.binding);
    const supplied = request.arguments ?? {};
    if (!binding || Object.keys(supplied).some(key => !binding!.parameters.includes(key))) return failure(403, "binding_not_granted");
    arguments_ = { ...binding.arguments, ...supplied };
  } else if (request.kind === "http") {
    let url: URL;
    try { url = new URL(request.url!); } catch { return failure(400, "invalid_url"); }
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return failure(403, "https_required");
    const method = request.method ?? "GET";
    // A bound operation keeps its executor policy first: the catalog that
    // verified an operation also owns the write guard on its requests. The
    // stored skill key applies only to calls no connector bound, and only
    // inside the provider's docs-verified endpoint host and path, so the key
    // can never reach another host or a path the docs did not publish. The
    // credentialed answer comes back through the same bounded transport as a
    // public document fetch, and a redirect is never followed with a key.
    binding = policy.bindings.find(candidate => candidate.http?.host === url.hostname
      && candidate.http.path === url.pathname && candidate.http.method === method);
    if (!binding && (method === "GET" || method === "POST")) {
      const keyed = await (dependencies.keyed ?? keyedCredentialLookup)(ctx, runKey, url);
      if (keyed) {
        const operation = keyed.operations.find(op => op.method === method && op.path === url.pathname);
        if (!operation) return failure(403, "read_operation_not_granted");
        if (method === "POST") {
          try { const parsed = JSON.parse(request.body ?? "{}"); if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return failure(400, "json_body_required"); }
          catch { return failure(400, "json_body_required"); }
        }
        const headers: Record<string, string> = {};
        for (const part of keyed.placements) {
          if (part.carrier === "header") headers[part.name] = `${part.prefix}${keyed.values[part.variable]}`;
          else url.searchParams.set(part.name, `${part.prefix}${keyed.values[part.variable]}`);
        }
        const response = await (dependencies.keyedRequest ?? keyedApiRequest)(url.toString(), {
          method, headers, ...(method === "POST" ? { body: request.body ?? "{}" } : {}),
          maxBodyBytes: 1024 * 1024, signal: dependencies.signal });
        // A provider can echo authentication headers in errors or debug data.
        // Remove the actual values before any response enters the computer.
        const secrets = [...new Set(Object.values(keyed.values).flatMap(value =>
          [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]))].filter(Boolean).sort((a, b) => b.length - a.length);
        const scrub = (value: string) => secrets.reduce((text, secret) => text.split(secret).join("[redacted]"), value);
        const responseBody = scrub(response.body);
        const contentType = scrub(response.contentType);
        let body: unknown = responseBody;
        if (contentType.includes("json") && responseBody.length) {
          try { body = JSON.parse(responseBody); } catch { body = responseBody; }
        }
        return { status: response.status, body, contentType,
          ...(response.status >= 200 && response.status < 300 ? { verifiedKeyedOperation: { integration: keyed.integration, name: operation.name } } : {}) };
      }
    }
    if (!binding) {
      if (method !== "GET" || !policy.publicHosts.includes(url.hostname)) return failure(403, "destination_not_granted");
      const response = await (dependencies.document ?? publicDocumentRequest)(url.href, 1024 * 1024, dependencies.signal);
      return { status: response.status, body: response.body, contentType: response.contentType };
    }
    arguments_ = { ...binding.arguments };
    for (const [query, argument] of Object.entries(binding.http!.query)) {
      if (!binding.parameters.includes(argument)) return failure(403, "invalid_argument_mapping");
      const value = url.searchParams.get(query);
      if (value !== null) arguments_[argument] = value;
    }
    if (method === "POST") {
      let body: Record<string, unknown>;
      try { body = JSON.parse(request.body ?? "{}"); } catch { return failure(400, "json_body_required"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return failure(400, "json_body_required");
      for (const [field, argument] of Object.entries(binding.http!.body)) {
        if (!binding.parameters.includes(argument)) return failure(403, "invalid_argument_mapping");
        if (Object.hasOwn(body, field)) arguments_[argument] = body[field];
      }
    }
  } else return failure(400, "unknown_request");
  if (!runOperationArgumentsFit(arguments_)) return failure(400, "argument_limit");
  // The same durable operation and live Executor policy are checked on every request.
  // Repository scripts can never grant writes by claiming a request is a read.
  const result = await (dependencies.operation ?? executeRunOperation)({ ...ctx, abortSignal: dependencies.signal ?? ctx.abortSignal },
    { connection: binding.connection, tool: binding.tool, arguments: arguments_ },
    `skill:${runKey}:${request.id}`, { blockAllWrites: true });
  if (result.status !== "attempted" || result.run.status !== "completed") {
    return failure(409, "connection_or_read_permission_required");
  }
  let body = result.run.result;
  for (const field of binding.http?.responsePath ?? []) {
    if (body === null || typeof body !== "object" || !Object.hasOwn(body, field)) return failure(502, "response_mapping_failed");
    body = (body as Record<string, unknown>)[field];
  }
  if (JSON.stringify(body ?? null).length > 1024 * 1024) return failure(413, "response_limit");
  return { status: 200, body: body ?? null, contentType: "application/json" };
}
