import { documentationPublishesEndpoint, rememberVerifiedConnectionEndpoint } from "./connection-documentation.ts";
import { webSearchSources } from "./web-search-sources.ts";
import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { query } from "@puffle/memory";
import { z } from "zod";
import { getDomain } from "tldts";
import type { ConnectionRecoveryScope } from "./connection-recovery-store.ts";
import { CONNECTION_RECOVERY_LIMITS, type ConnectionOutcome } from "./connection-recovery-policy.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const scopeValues = (scope: ConnectionRecoveryScope) => {
  const values = [scope.orgId, scope.memberId, scope.sessionId];
  if (values.some(value => !value || value.length > 512)) throw new Error("discovery identity is missing");
  return values;
};
const cleanUrl = (value: string): string | null => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || value.length > 2048
      || [...url.searchParams.keys()].some(key => /token|secret|password|credential|signature|api.?key/iu.test(key))) return null;
    url.hash = "";
    return url.href.replace(/\/$/u, "");
  } catch { return null; }
};
const publicUrl = z.string().max(2048).refine(value => cleanUrl(value) !== null);
export const connectionRouteReviewSchema = z.object({
  route: z.enum(["mcp", "api"]),
  status: z.enum(["available", "setup_required", "not_found", "check_failed"]),
  sourceUrl: publicUrl,
  authenticationSourceUrl: publicUrl.optional().describe("Only when authentication requirements are documented on a separately fetched page. Omit when sourceUrl already explains authentication; a linked API-key management or sign-in page is not authentication documentation."),
  endpoint: publicUrl.optional(),
  authentication: z.enum(["oauth", "api_key", "none", "unknown"]).default("unknown"),
  blocker: z.enum(["provider_approval", "app_setup", "credential_required", "unsupported_runtime", "task_operation_unavailable"]).optional()
    .describe("unsupported_runtime: MCP only, when the server runs locally (for example over stdio or npx) and the docs publish no hosted endpoint; record it without an endpoint."),
  excerpt: z.string().trim().min(12).max(1200).optional()
}).strict();
export type ConnectionRouteReview = z.infer<typeof connectionRouteReviewSchema>;
export type ConnectionRoute = ConnectionRouteReview["route"];

/** Runtime endpoint identity includes the protocol; no URL or credential is stored. */
export function connectionEndpointHash(route: ConnectionRoute, endpoint: string): string | null {
  const url = cleanUrl(endpoint);
  return url ? hash(`${route}\0${url}`) : null;
}

export const CONNECTION_DISCOVERY_INSTRUCTION =
  "Use the live account inventory and official documentation to choose an authorized route. Prefer an existing suitable connection; MCP, API and website access do not require a fixed sequence. Preserve the person's selected account and requested protocol. For a custom connector, fetch official documentation and record its exact endpoint and authentication evidence with connection_recovery mode route_check before registration. When a result includes requiredRead, call web_fetch with that exact URL before another search or route_check. Search snippets are not fetched documentation. A failed read is incomplete evidence, not proof that a service is absent. Correct ordinary errors or use another authorized route. Never invent credentials, endpoint evidence or a successful connection. Use the private sign-in flow when the person needs to authenticate.";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function searchQueries(value: unknown, depth = 0): string[] {
  if (!value || typeof value !== "object" || depth > 5) return [];
  return Object.entries(value).flatMap(([key, item]) => /^(q|query|queries|search_terms|searchTerms)$/u.test(key)
    ? (Array.isArray(item) ? item : [item]).filter((part): part is string => typeof part === "string")
    : searchQueries(item, depth + 1)).slice(0, 30);
}
const normalize = (value: string) => value.replace(/\s+/gu, " ").trim().toLowerCase();
// Compare the same visible words when a fetched Markdown page adds links,
// emphasis or inline-code delimiters. This does not accept paraphrases.
const normalizeExcerpt = (value: string) => normalize(value
  .replace(/\[([^\]\n]+)\]\([^\n)]*\)/gu, "$1")
  .replace(/(\*{1,2}|_{1,2}|`{1,2})([^\n]+?)\1/gu, "$2"));
const bareHost = (value: string) => {
  try { return new URL(value).hostname.toLowerCase().replace(/^www\./u, ""); } catch { return ""; }
};
/** The provider's registrable domain, including multi-label public suffixes. */
const siteOf = (host: string) => getDomain(host, { allowPrivateDomains: true });
// Wording that says an MCP server runs on the person's own machine. A mention
// of installing something is not enough: hosted servers are installed into
// desktop clients too.
const LOCAL_ONLY_MCP = /stdio|\bnpx\b|\buvx\b|\brun(?:s|ning)?\s+(?:it\s+)?locally\b|\blocal(?:ly)?[- ](?:run|process|server|only)\b|on your (?:own )?(?:machine|computer)/iu;
/** Whether the page publishes a hosted MCP endpoint on the provider's own site. */
function publishesHostedMcp(content: string, sourceUrl: string): boolean {
  const site = siteOf(bareHost(sourceUrl));
  return [...content.matchAll(/https:\/\/[^\s<>"'()[\]`]+/giu)].some(([raw]) => {
    try {
      const url = new URL(raw.replace(/[.,;:]+$/u, ""));
      const host = url.hostname.toLowerCase().replace(/^www\./u, "");
      return site !== null && siteOf(host) === site && !/\/docs?\//iu.test(url.pathname)
        && (host.startsWith("mcp.") || /\/(?:mcp|sse)\/?$/iu.test(url.pathname));
    } catch { return false; }
  });
}
const routeTerms = (route: ConnectionRoute) => route === "mcp" ? /\bmcp\b|model context protocol/iu : /\bapi\b|openapi|graphql/iu;

/** Offer literal excerpts from the already fetched document so a model can
 * repair an invalid quote without another search or repeated paraphrasing. */
function evidenceHints(content: string, blocker?: ConnectionRouteReview["blocker"]) {
  const terms = blocker === "provider_approval" ? /allowlist|allow.list|waitlist|wait.list|request access/iu
    : blocker === "unsupported_runtime" ? LOCAL_ONLY_MCP
    : blocker === "app_setup" ? /client.{0,20}(?:id|secret)|register|creat|redirect uri/iu
    : /oauth|api.?key|authenticat|client.{0,20}(?:id|secret)|credential/iu;
  const lines = [...new Set(content.split(/\n+/u).map(line => line.trim()).filter(line => terms.test(line)
    && !/^(?:[-*]\s+)?\[[^\]]+\]\([^)]*\)$/u.test(line)))];
  return lines.slice(0, 3).map(line => {
    const match = line.search(terms);
    return line.slice(Math.max(0, match - 60), Math.max(0, match - 60) + 240);
  });
}

/** Successful reads of one document. A windowed read contributes each passage
 * separately, so a quote can never span two passages or a marker between them. */
interface DocumentReads { readonly segments: string[]; readonly ids: string[] }
const READ_SEGMENT_LIMIT = 60_000;
const READ_TOTAL_LIMIT = 240_000;
function addDocumentRead(reads: DocumentReads | undefined, id: string, output: Record<string, unknown>): DocumentReads {
  const passages = Array.isArray(output.passages)
    ? output.passages.flatMap(passage => typeof record(passage).text === "string" ? [String(record(passage).text)] : [])
    : null;
  const added = (passages ?? [String(output.content ?? "")]).map(text => text.slice(0, READ_SEGMENT_LIMIT));
  const segments = [...reads?.segments ?? [], ...added];
  // Keep the most recent reads when a page was read many times.
  while (segments.length > 1 && segments.reduce((total, segment) => total + segment.length, 0) > READ_TOTAL_LIMIT) segments.shift();
  return { segments, ids: [...reads?.ids ?? [], id] };
}
const readContent = (reads: DocumentReads) => reads.segments.join("\n\n");
const quotedIn = (reads: DocumentReads, excerpt: string) => reads.segments.some(segment => normalizeExcerpt(segment).includes(excerpt));

/** Verify provenance against real tool results, not assistant assertions. The
 * model interprets relevance and provider ownership; this does not certify either. */
export function validateConnectionRouteReview(service: string, review: ConnectionRouteReview, messages: readonly ModelMessage[]) {
  const inputs = new Map<string, { input: unknown; toolName: string; providerExecuted: boolean }>();
  let fetched: { content: string; id: string; failed: boolean } | undefined;
  let authenticationFetch: typeof fetched;
  let sourceReads: DocumentReads | undefined;
  let authenticationReads: DocumentReads | undefined;
  let search: { id: string; failed: boolean } | undefined;
  const searchHosts = new Set<string>();
  const serviceTerms = service.toLowerCase().replace(/[_-]+/gu, " ");
  for (const message of messages.slice(-200)) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) if (part.type === "tool-call") inputs.set(part.toolCallId, {
        input: part.input, toolName: part.toolName, providerExecuted: part.providerExecuted === true
      });
    }
    if (message.role !== "tool" && message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const call = inputs.get(part.toolCallId);
      // Provider-executed search results live in assistant messages in the
      // AI SDK. Require the matching executed call; prose is never evidence.
      if (message.role === "assistant" && (!call?.providerExecuted || call.toolName !== part.toolName)) continue;
      const value = "value" in part.output ? part.output.value : undefined;
      const output = record(value);
      const input = record(call?.input);
      const failed = part.output.type.startsWith("error") || output.ok === false || output.error != null
        || typeof output.status === "number" && output.status >= 400;
      if (part.toolName === "web_fetch" && cleanUrl(String(output.url ?? input.url ?? "")) === cleanUrl(review.sourceUrl)) {
        if (typeof output.content === "string" || failed) fetched = { content: String(output.content ?? "").slice(0, 60_000), id: part.toolCallId, failed };
        if (typeof output.content === "string" && !failed) sourceReads = addDocumentRead(sourceReads, part.toolCallId, output);
      }
      if (review.authenticationSourceUrl && part.toolName === "web_fetch"
        && cleanUrl(String(output.url ?? input.url ?? "")) === cleanUrl(review.authenticationSourceUrl)) {
        if (typeof output.content === "string" || failed) authenticationFetch = {
          content: String(output.content ?? "").slice(0, 60_000), id: part.toolCallId, failed };
        if (typeof output.content === "string" && !failed) authenticationReads = addDocumentRead(authenticationReads, part.toolCallId, output);
      }
      if (part.toolName === "web_search") {
        const queries = [...searchQueries(input), ...searchQueries(output)];
        if (queries.some(text => normalize(text).replace(/[_-]+/gu, " ").includes(serviceTerms) && routeTerms(review.route).test(text))) {
          search = { id: part.toolCallId, failed };
          for (const result of webSearchSources(value)) searchHosts.add(bareHost(result.url));
        }
      }
    }
  }
  const refuse = (reason: string) => ({ ok: false as const, reason, instruction: CONNECTION_DISCOVERY_INSTRUCTION });
  const requireRead = (url: string, reason: string) => ({
    ok: false as const, code: "documentation_read_required" as const, reason,
    requiredRead: { tool: "web_fetch" as const, url },
    instruction: "Call web_fetch with requiredRead.url, read the returned endpoint and authentication requirements, then retry route_check using that fetched evidence. Do not repeat route_check or web_search before this read. If the read fails, report the observed failure; do not invent evidence."
  });
  if (review.status === "check_failed") {
    // A failure only finishes a check that was actually attempted: the route
    // search itself failed, or a page that search returned could not be read.
    // A guessed URL that fails says nothing about the provider's routes.
    if (!search) return refuse("A failed check needs a route-specific web_search for this service first. Search for the provider's official documentation for this route, then fetch a result.");
    if (!search.failed) {
      if (!fetched?.failed) return refuse("A failed check needs an observed failed fetch or route-specific search, not an asserted failure.");
      const host = bareHost(review.sourceUrl);
      // Without listed results, accept only the provider's own site by name.
      const onSearchedSite = searchHosts.size
        ? [...searchHosts].some(found => host === found || host.endsWith(`.${found}`) || found.endsWith(`.${host}`))
        : host.split(".").includes(serviceTerms.split(" ")[0] ?? "");
      if (!onSearchedSite) {
        return refuse("The failed page is not on a site the route-specific search returned. Fetch the official documentation the search found; a guessed URL that fails is not a completed check.");
      }
    }
  } else {
    if (!sourceReads) return requireRead(review.sourceUrl, "Read the official source with web_fetch before recording this route.");
    const sourceContent = readContent(sourceReads);
    if (review.status === "not_found") {
      if (!search || search.failed) return refuse("Not found requires a completed search for this service and this specific route, plus a fetched provider documentation page.");
      if (review.route === "mcp" && /https:\/\/[^\s<>"']*(?:mcp)[^\s<>"']*/iu.test(sourceContent)
        && /remote.{0,30}(?:mcp|model context)|mcp.{0,30}(?:server|endpoint)/iu.test(sourceContent)) {
        return refuse("This fetched page advertises an MCP route. Inspect it and its requirements instead of recording not found. If that MCP server only runs locally (for example over stdio or npx) with no hosted endpoint, record setup_required with blocker unsupported_runtime, no endpoint, and an excerpt that says so.");
      }
    } else {
      // A local-only MCP server (stdio, CLI) has no hosted endpoint to publish.
      // Record that it exists but cannot run here, so the API can be checked.
      if (review.blocker === "unsupported_runtime" && (review.route !== "mcp" || review.endpoint)) {
        return refuse("unsupported_runtime is only for an MCP server that runs locally with no hosted endpoint. Record a hosted MCP endpoint or an API with its actual requirements.");
      }
      const localOnly = review.route === "mcp" && review.status === "setup_required" && review.blocker === "unsupported_runtime";
      if (localOnly && publishesHostedMcp(sourceContent, review.sourceUrl)) {
        return refuse("This page publishes a hosted MCP endpoint on the provider's site. Record that endpoint and its requirements; the server is not local-only.");
      }
      if (!routeTerms(review.route).test(sourceContent) || !localOnly
        && (!review.endpoint || !documentationPublishesEndpoint(sourceContent, review.endpoint, review.route === "api"))) return refuse("The fetched source must publish the endpoint and describe the selected protocol. For a long or truncated page, read it again with web_fetch find set to the endpoint or protocol name.");
      const authentication = review.authenticationSourceUrl ? authenticationReads : sourceReads;
      if (!authentication) return requireRead(review.authenticationSourceUrl!, "Read the separate authentication source with web_fetch before using its requirements.");
      const excerpt = normalizeExcerpt(review.excerpt ?? "");
      if (excerpt.length < 12 || !quotedIn(authentication, excerpt)) return {
        ...refuse(review.authenticationSourceUrl
          ? "The excerpt must come from authenticationSourceUrl. If sourceUrl already documents authentication, omit authenticationSourceUrl and copy one continuous excerpt from sourceUrl. A key-management or sign-in link is not a separate authentication source. Do not paraphrase or combine separate sentences."
          : "Copy ONE short continuous excerpt from a single fetched passage. Do not paraphrase or combine separate sentences or passages. The evidenceHints below are exact source text you may use. If the authentication instructions are not in what you read, read the page again with web_fetch find set to a phrase such as 'API key' or 'Authorization'."),
        evidenceHints: evidenceHints(readContent(authentication), review.blocker),
        ...(review.authenticationSourceUrl && evidenceHints(sourceContent, review.blocker).length
          ? { sourceEvidenceHints: evidenceHints(sourceContent, review.blocker) } : {})
      };
      if (review.status === "available" && review.authentication === "unknown") return refuse("Check authentication requirements before marking the route available.");
      if (review.status === "setup_required" && !review.blocker) return refuse("Name the documented setup requirement before marking this route blocked.");
      const requirements = {
        provider_approval: /allowlist|allow.list|waitlist|wait.list|approval|approved|request access/iu,
        app_setup: /register|creat|client.{0,20}(?:id|secret)|redirect uri/iu,
        credential_required: /key|token|credential|sign.in|oauth/iu,
        unsupported_runtime: LOCAL_ONLY_MCP,
        task_operation_unavailable: /not (?:available|supported)|unsupported|does not support/iu
      };
      if (review.status === "setup_required" && !requirements[review.blocker!].test(review.excerpt!)) return refuse("The cited excerpt does not substantiate the selected setup requirement.");
    }
  }
  // The observation that failed. A new search around the same failed fetch is
  // not a retry of the page, so only a new failed fetch or search counts.
  const failureHash = review.status !== "check_failed" ? undefined
    : hash(search?.failed ? `search:${search.id}` : `fetch:${fetched!.id}`);
  return { ok: true as const, ...(failureHash ? { failureHash } : {}), sourceHash: hash(cleanUrl(review.sourceUrl)!), evidenceHash: hash(JSON.stringify({
    fetch: fetched && { id: fetched.id, content: hash(fetched.content), failed: fetched.failed }, search,
    reads: sourceReads && { ids: sourceReads.ids, content: hash(readContent(sourceReads)) },
    authenticationReads: authenticationReads && { ids: authenticationReads.ids, content: hash(readContent(authenticationReads)) },
    authentication: authenticationFetch && { id: authenticationFetch.id, content: hash(authenticationFetch.content), source: hash(cleanUrl(review.authenticationSourceUrl!)!) },
    route: review.route, status: review.status, excerpt: review.excerpt && hash(review.excerpt)
  })), endpointHash: review.endpoint ? connectionEndpointHash(review.route, review.endpoint) : null };
}

export async function recordConnectionRoute(scope: ConnectionRecoveryScope, service: string, review: ConnectionRouteReview,
  proof: Extract<ReturnType<typeof validateConnectionRouteReview>, { ok: true }>, generation: number, options?: { preserveKnownRoute?: boolean; runtimeEvidence?: boolean }) {
  await query(`INSERT INTO executor_connection_routes
    (org_id,member_id,session_id,service,generation,route,status,authentication,blocker,source_hash,evidence_hash,endpoint_hash,registration_fingerprint,failed_checks,failure_hash)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,CASE WHEN $7='check_failed' THEN 1 ELSE 0 END,$15 WHERE EXISTS
      (SELECT 1 FROM executor_connection_recovery WHERE org_id=$1 AND member_id=$2 AND session_id=$3 AND generation=$5)
    ON CONFLICT (org_id,member_id,session_id,service,generation,route) DO UPDATE SET
      status=EXCLUDED.status,authentication=EXCLUDED.authentication,blocker=EXCLUDED.blocker,
      source_hash=EXCLUDED.source_hash,evidence_hash=EXCLUDED.evidence_hash,endpoint_hash=EXCLUDED.endpoint_hash,
      registration_fingerprint=EXCLUDED.registration_fingerprint,checked_at=now(),
      failed_checks=CASE WHEN EXCLUDED.status<>'check_failed' THEN 0
        WHEN executor_connection_routes.status<>'check_failed' THEN 1
        WHEN executor_connection_routes.failure_hash IS DISTINCT FROM EXCLUDED.failure_hash THEN executor_connection_routes.failed_checks+1
        ELSE executor_connection_routes.failed_checks END,
      failure_hash=EXCLUDED.failure_hash
    WHERE (executor_connection_routes.status NOT IN ('available','setup_required') OR (NOT $14::boolean AND EXCLUDED.status IN ('available','setup_required')))
      AND NOT (executor_connection_routes.status='not_found' AND EXCLUDED.status='check_failed')
      AND NOT (executor_connection_routes.endpoint_hash IS NOT NULL AND EXCLUDED.blocker IS NOT DISTINCT FROM 'unsupported_runtime')`,
  [...scopeValues(scope), service, generation, review.route, review.status, review.authentication, review.blocker ?? null,
    proof.sourceHash, proof.evidenceHash, proof.endpointHash, review.endpoint ? hash(`register\0${cleanUrl(review.endpoint)}`) : null, options?.preserveKnownRoute ?? false,
    "failureHash" in proof ? proof.failureHash ?? null : null]);
  if (review.endpoint && !options?.runtimeEvidence && ["available", "setup_required"].includes(review.status)) {
    await rememberVerifiedConnectionEndpoint(scope, review.endpoint, proof, generation);
  }
}

/** A real runtime attempt establishes this route's app dependency without
 * requiring the model to re-prove it from prose. It says nothing about other
 * endpoints or protocols and never replaces an already discovered route. */
export async function recordConnectionAppRequirement(scope: ConnectionRecoveryScope, service: string,
  attempted: { route: ConnectionRoute; endpoint: string }, claim: { generation: number; callHash: string }) {
  const endpointHash = connectionEndpointHash(attempted.route, attempted.endpoint);
  if (!endpointHash) return;
  const settled = await query(`SELECT 1 FROM executor_connection_steps
    WHERE org_id=$1 AND member_id=$2 AND session_id=$3 AND call_hash=$4 AND generation=$5
      AND service=$6 AND operation='connect' AND outcome='needs_oauth_app'
      AND (endpoint_hash=$7 OR definition_hash=$7)`,
    [...scopeValues(scope), claim.callHash, claim.generation, service, endpointHash]);
  if (!settled.length) return;
  await recordConnectionRoute(scope, service, { ...attempted, sourceUrl: attempted.endpoint,
    status: "setup_required", authentication: "oauth", blocker: "app_setup" }, {
    ok: true, sourceHash: hash("runtime:executor-catalog"), endpointHash,
    evidenceHash: hash(`runtime:needs_oauth_app:${claim.callHash}:${endpointHash}`)
  }, claim.generation, { preserveKnownRoute: true, runtimeEvidence: true });
}

/** A rejected real attempt is sufficient to stop treating that exact catalog
 * route as untried. It does not verify an alternative or authorize new writes. */
export async function recordConnectionRouteFailure(scope: ConnectionRecoveryScope, service: string,
  attempted: { route: ConnectionRoute; endpoint: string }, claim: { generation: number; callHash: string }, outcome: ConnectionOutcome) {
  if (!["request_rejected", "authentication_rejected", "provider_configuration_invalid", "executor_capability_missing", "oauth_registration_failed"].includes(outcome)) return;
  const endpointHash = connectionEndpointHash(attempted.route, attempted.endpoint);
  if (!endpointHash) return;
  const settled = await query(`SELECT 1 FROM executor_connection_steps
    WHERE org_id=$1 AND member_id=$2 AND session_id=$3 AND call_hash=$4 AND generation=$5
      AND service=$6 AND operation='connect' AND outcome=$7 AND (endpoint_hash=$8 OR definition_hash=$8)`,
    [...scopeValues(scope), claim.callHash, claim.generation, service, outcome, endpointHash]);
  if (!settled.length) return;
  await recordConnectionRoute(scope, service, { ...attempted, sourceUrl: attempted.endpoint,
    status: "available", authentication: "unknown" }, {
    ok: true, sourceHash: hash("runtime:executor-catalog"), endpointHash,
    evidenceHash: hash(`runtime:${outcome}:${claim.callHash}:${endpointHash}`)
  }, claim.generation, { preserveKnownRoute: true, runtimeEvidence: true });
}

export async function connectionRouteChecklist(scope: ConnectionRecoveryScope, service: string) {
  const rows = await query<{ route: ConnectionRoute; status: ConnectionRouteReview["status"]; authentication: string; blocker: string | null; runtimeOutcome: ConnectionOutcome | null; canonicalService: string | null; verifiedAuthentication: string | null; failedChecks: number; requestedProtocol: string | null }>(
    `SELECT route,status,authentication,blocker,route.failed_checks AS "failedChecks",recovery.requested_protocol AS "requestedProtocol",COALESCE(direct.outcome,connection.outcome,attempt.outcome) AS "runtimeOutcome",
      attempt.canonical_service AS "canonicalService", attempt.verified_authentication AS "verifiedAuthentication" FROM executor_connection_routes route
      JOIN executor_connection_recovery recovery USING (org_id,member_id,session_id,generation)
      LEFT JOIN LATERAL (SELECT outcome,started_at,finished_at,service,canonical_service,verified_authentication,verified_authentication_at FROM executor_connection_steps step
        WHERE step.org_id=route.org_id AND step.member_id=route.member_id AND step.session_id=route.session_id
          AND step.generation=route.generation AND step.fingerprint=route.registration_fingerprint AND step.operation='register'
        ORDER BY started_at DESC LIMIT 1) attempt ON TRUE
      LEFT JOIN LATERAL (SELECT outcome FROM executor_connection_steps step
        WHERE attempt.outcome='definition_ready' AND step.org_id=route.org_id AND step.member_id=route.member_id
          AND step.session_id=route.session_id AND step.generation=route.generation AND step.service=COALESCE(attempt.canonical_service,attempt.service) AND step.operation='connect' AND NOT (COALESCE(attempt.verified_authentication,'')='api_key'
            AND step.finished_at <= attempt.verified_authentication_at
            AND (step.outcome IN ('oauth_registration_failed','needs_oauth_app')
              OR (COALESCE(step.auth_attempt_kind,'')='oauth' AND step.outcome IN ('authorization_incomplete','authentication_rejected','provider_configuration_invalid','request_rejected'))))
          ORDER BY started_at DESC LIMIT 1) connection ON TRUE
      LEFT JOIN LATERAL (SELECT outcome FROM executor_connection_steps step
        WHERE step.org_id=route.org_id AND step.member_id=route.member_id AND step.session_id=route.session_id
          AND step.generation=route.generation AND step.operation='connect'
          AND (step.endpoint_hash=route.endpoint_hash OR step.definition_hash=route.endpoint_hash) AND NOT (COALESCE(attempt.verified_authentication,'')='api_key'
            AND step.finished_at <= attempt.verified_authentication_at
            AND (step.outcome IN ('oauth_registration_failed','needs_oauth_app')
              OR (COALESCE(step.auth_attempt_kind,'')='oauth' AND step.outcome IN ('authorization_incomplete','authentication_rejected','provider_configuration_invalid','request_rejected'))))
        ORDER BY started_at DESC LIMIT 1) direct ON TRUE
      WHERE route.org_id=$1 AND route.member_id=$2 AND route.session_id=$3 AND route.service=$4
        AND checked_at > now()-interval '1 day'`, [...scopeValues(scope), service]);
  const routes = (["mcp", "api"] as const).map(route => rows.find(row => row.route === route)
    ?? { route, status: "unchecked" as const, authentication: "unknown", blocker: null, failedChecks: 0 });
  const available = routes.find(route => routeNeedsSetup(route));
  const unchecked = routes.find(route => !routeChecked(route));
  return { routes, directRoutesExhausted: !available && !unchecked,
    nextAction: available ? `A documented ${available.route} route is available. Choose a suitable authorized method for the task.`
      : "Choose a suitable authorized method using the available evidence. Unchecked or failed documentation does not establish that a route is absent.",
    instruction: CONNECTION_DISCOVERY_INSTRUCTION };
}

/** Discovery for a route is finished once it has a conclusive result, or its
 * documentation check failed again on retry with fresh evidence. A single
 * failure is still in progress: it may be a transient error or a wrong page. */
export function routeChecked(route: { status: string; failedChecks?: number }): boolean {
  return route.status !== "unchecked" && (route.status !== "check_failed"
    || (route.failedChecks ?? 0) >= CONNECTION_RECOVERY_LIMITS.failedRouteChecks);
}

/** Failed attempts only affect the exact endpoint they tried. An API failure
 * must never make a newly found MCP route look unusable. */
export function routeNeedsSetup(route: { status: string; blocker: string | null; runtimeOutcome?: ConnectionOutcome | null }): boolean {
  // Only known progress and explicitly retryable outcomes keep a route usable.
  // A new failure must not silently authorize another automated setup attempt.
  const continuable = new Set<ConnectionOutcome>(["definition_missing", "discovery_ready", "route_verified", "definition_ready",
    "setup_restart_ready", "temporarily_unavailable", "rate_limited", "sign_in", "needs_key", "approval_pending",
    "account_saved", "tools_ready", "browser_handoff"]);
  if (route.runtimeOutcome && !continuable.has(route.runtimeOutcome)) return false;
  // Documentation describes requirements, not this client's approval state.
  // Try the runtime's supported sign-in flow before declaring access blocked.
  // A local-only server is different: chat setup cannot run it at all.
  return route.status === "available" || route.status === "setup_required"
    && route.blocker !== "task_operation_unavailable" && route.blocker !== "unsupported_runtime";
}
