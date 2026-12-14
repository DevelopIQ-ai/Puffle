import { createHash, timingSafeEqual } from "node:crypto";
import { open, seal } from "@puffle/memory";
import { consoleOrigin } from "./console-origin.ts";
import { chatOriginSite } from "./chat-origin.ts";
import { verifyGrantSubject, type McpSessionDependencies } from "./mcp-grant-subject.ts";

export type { McpSessionDependencies };

/**
 * Puffle's own OAuth authorization server for its MCP endpoint. Every artifact
 * (client registration, code, access and refresh token) is a sealed,
 * self-describing grant, so nothing is stored. Access stays bound to the
 * approving Clerk session and workspace membership, both rechecked on use, so
 * signing out, leaving the workspace or a banned account revokes it.
 */
/** The address people paste into their assistant; the console rewrites it to MCP_ROUTE. */
export const MCP_PATH = "/mcp";
/** Where Eve serves the MCP channel. */
export const MCP_ROUTE = "/eve/v1/mcp";
export const MCP_SCOPE = "puffle";
export const MCP_TOKEN_PREFIX = "puffle_mcp_";
export const MCP_AUTHORIZE_PATH = "/mcp/authorize";
export const MCP_REGISTER_PATH = "/mcp/oauth/register";
export const MCP_TOKEN_PATH = "/mcp/oauth/exchange";
export const MCP_AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
export const MCP_PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;
export const MCP_CODE_LIFETIME_MS = 2 * 60 * 1000;
export const MCP_ACCESS_LIFETIME_MS = 60 * 60 * 1000;
export const MCP_REFRESH_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOKEN = 4096;
const PKCE = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "blob:", "vbscript:", "about:", "ftp:", "ws:", "wss:"]);

/** The public origin that issues and accepts these grants. */
export function mcpIssuer(env: NodeJS.ProcessEnv = process.env): string {
  const configured = consoleOrigin(env);
  if (configured !== null) return configured;
  const port = env.PUFFLE_CONSOLE_PORT ?? "2000";
  return `http://localhost:${/^\d{1,5}$/.test(port) ? port : "2000"}`;
}

export function mcpResource(env: NodeJS.ProcessEnv = process.env): string {
  return `${mcpIssuer(env)}${MCP_PATH}`;
}

export function authorizationServerMetadata(env: NodeJS.ProcessEnv = process.env) {
  const issuer = mcpIssuer(env);
  return {
    issuer,
    authorization_endpoint: `${issuer}${MCP_AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${MCP_TOKEN_PATH}`,
    registration_endpoint: `${issuer}${MCP_REGISTER_PATH}`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [MCP_SCOPE]
  };
}

export function protectedResourceMetadata(env: NodeJS.ProcessEnv = process.env) {
  return {
    resource: mcpResource(env),
    authorization_servers: [mcpIssuer(env)],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Puffle"
  };
}

interface ClientGrant { kind: "puffle-mcp-client-v1"; name: string; redirectUris: string[]; site?: string; }
interface CodeGrant { kind: "puffle-mcp-code-v1"; client: string; redirectUri: string; challenge: string; userId: string; sessionId: string; clerkOrgId: string; resource: string; expiresAt: number; }
interface TokenGrant { kind: "puffle-mcp-access-v1" | "puffle-mcp-refresh-v1"; client: string; clientName?: string; clientSite?: string; userId: string; sessionId: string; clerkOrgId: string; resource: string; expiresAt: number; }

export class McpOAuthError extends Error {
  constructor(readonly code: "invalid_request" | "invalid_client" | "invalid_grant" | "unsupported_grant_type" | "invalid_redirect_uri" | "invalid_client_metadata" | "invalid_target", message: string) {
    super(message);
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function openGrant<T extends { kind: string }>(value: unknown, kind: T["kind"]): T | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOKEN) return null;
  try {
    const parsed = JSON.parse(open(value)) as T;
    return typeof parsed === "object" && parsed !== null && parsed.kind === kind ? parsed : null;
  } catch {
    return null;
  }
}

/** An exact redirect URI a client may register: https, a loopback http listener, or a native app scheme. */
export function validRedirectUri(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === "https:") return url.hostname ? url.href : null;
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname) ? url.href : null;
  if (BLOCKED_SCHEMES.has(url.protocol) || !/^[a-z][a-z0-9+.-]*:$/.test(url.protocol)) return null;
  return url.href;
}

/** RFC 8252: a loopback redirect may use any port the client happens to listen on. */
function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const a = new URL(registered);
  const b = new URL(requested);
  return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname
    && a.pathname === b.pathname && a.search === b.search;
}

/**
 * The app's website, whose icon its chats show: the host its approvals return
 * to when that is a public https address, else the client_uri it declared.
 */
function clientSite(redirectUris: readonly string[], clientUri: unknown): string | null {
  for (const uri of redirectUris) {
    const site = chatOriginSite(uri);
    if (site !== null) return site;
  }
  return chatOriginSite(clientUri);
}

/** Dynamic client registration (RFC 7591). The client ID is the sealed registration. */
export function registerClient(input: unknown): { client_id: string; client_name: string; redirect_uris: string[]; grant_types: string[]; response_types: string[]; token_endpoint_auth_method: "none" } {
  if (typeof input !== "object" || input === null) throw new McpOAuthError("invalid_client_metadata", "registration must be a JSON object");
  const body = input as Record<string, unknown>;
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) throw new McpOAuthError("invalid_redirect_uri", "redirect_uris must list one to ten URIs");
  const redirectUris = uris.map(validRedirectUri);
  if (redirectUris.some(uri => uri === null)) throw new McpOAuthError("invalid_redirect_uri", "a redirect URI is not allowed");
  const method = body.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") throw new McpOAuthError("invalid_client_metadata", "only public clients are supported");
  const rawName = typeof body.client_name === "string" ? body.client_name.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80) : "";
  const name = rawName || "MCP client";
  const site = clientSite(redirectUris as string[], body.client_uri);
  const grant: ClientGrant = { kind: "puffle-mcp-client-v1", name, redirectUris: redirectUris as string[], ...(site === null ? {} : { site }) };
  const clientId = seal(JSON.stringify(grant));
  if (clientId.length > MAX_TOKEN) throw new McpOAuthError("invalid_redirect_uri", "redirect_uris are too long");
  return {
    client_id: clientId,
    client_name: name,
    redirect_uris: grant.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  };
}

export interface AuthorizationRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectHost: string;
  state: string | null;
  challenge: string;
  resource: string;
}

/** Validates the authorize query. A bad client or redirect must never be redirected to. */
export function authorizationRequest(params: URLSearchParams, env: NodeJS.ProcessEnv = process.env): AuthorizationRequest {
  const clientId = params.get("client_id") ?? "";
  const client = openGrant<ClientGrant>(clientId, "puffle-mcp-client-v1");
  if (client === null) throw new McpOAuthError("invalid_client", "this app is not registered with Puffle");
  const redirectUri = validRedirectUri(params.get("redirect_uri"));
  if (redirectUri === null || !client.redirectUris.some(registered => redirectMatches(registered, redirectUri))) {
    throw new McpOAuthError("invalid_redirect_uri", "the redirect address does not match this app's registration");
  }
  if (params.get("response_type") !== "code") throw new McpOAuthError("invalid_request", "response_type must be code");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !CHALLENGE.test(challenge)) throw new McpOAuthError("invalid_request", "PKCE S256 is required");
  const resource = params.get("resource") ?? mcpResource(env);
  if (resource !== mcpResource(env)) throw new McpOAuthError("invalid_target", "this app asked for a different resource");
  const state = params.get("state");
  if (state !== null && state.length > 1024) throw new McpOAuthError("invalid_request", "state is too long");
  const url = new URL(redirectUri);
  return { clientId, clientName: client.name, redirectUri, redirectHost: url.protocol === "https:" || url.protocol === "http:" ? url.host : url.protocol.slice(0, -1), state, challenge, resource };
}

/** The approval redirect, carrying a short-lived code bound to this browser's Clerk session and workspace. */
export function approveAuthorization(request: AuthorizationRequest, approver: { userId: string; sessionId: string; clerkOrgId: string }, now = Date.now()): string {
  const code: CodeGrant = {
    kind: "puffle-mcp-code-v1",
    client: digest(request.clientId),
    redirectUri: request.redirectUri,
    challenge: request.challenge,
    userId: approver.userId,
    sessionId: approver.sessionId,
    clerkOrgId: approver.clerkOrgId,
    resource: request.resource,
    expiresAt: now + MCP_CODE_LIFETIME_MS
  };
  const target = new URL(request.redirectUri);
  target.searchParams.set("code", seal(JSON.stringify(code)));
  if (request.state !== null) target.searchParams.set("state", request.state);
  target.searchParams.set("iss", mcpIssuer());
  return target.href;
}

export interface TokenResponse { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string; }

/** Refreshing never outlives the original approval: the refresh token keeps its first expiry. */
function issueTokens(subject: Omit<TokenGrant, "kind" | "expiresAt">, now: number, approvalExpiresAt = now + MCP_REFRESH_LIFETIME_MS): TokenResponse {
  const accessExpiresAt = Math.min(now + MCP_ACCESS_LIFETIME_MS, approvalExpiresAt);
  const access: TokenGrant = { ...subject, kind: "puffle-mcp-access-v1", expiresAt: accessExpiresAt };
  const refresh: TokenGrant = { ...subject, kind: "puffle-mcp-refresh-v1", expiresAt: approvalExpiresAt };
  return {
    access_token: `${MCP_TOKEN_PREFIX}${seal(JSON.stringify(access))}`,
    token_type: "Bearer",
    expires_in: Math.max(1, Math.floor((accessExpiresAt - now) / 1000)),
    refresh_token: `${MCP_TOKEN_PREFIX}${seal(JSON.stringify(refresh))}`,
    scope: MCP_SCOPE
  };
}

/** The token endpoint: authorization_code with PKCE, or refresh_token. */
export async function exchangeToken(form: URLSearchParams, dependencies?: McpSessionDependencies, now = Date.now()): Promise<TokenResponse> {
  const clientId = form.get("client_id") ?? "";
  const registered = openGrant<ClientGrant>(clientId, "puffle-mcp-client-v1");
  if (registered === null) throw new McpOAuthError("invalid_client", "unknown client");
  const client = digest(clientId);
  const clientName = registered.name;
  const clientSite = typeof registered.site === "string" ? { clientSite: registered.site } : {};
  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") {
    const code = openGrant<CodeGrant>(form.get("code"), "puffle-mcp-code-v1");
    const verifier = form.get("code_verifier") ?? "";
    if (code === null || !Number.isSafeInteger(code.expiresAt) || code.expiresAt <= now || code.expiresAt > now + MCP_CODE_LIFETIME_MS
      || !sameText(code.client, client) || validRedirectUri(form.get("redirect_uri")) !== code.redirectUri
      || !PKCE.test(verifier) || !sameText(digest(verifier), code.challenge)) {
      throw new McpOAuthError("invalid_grant", "the authorization code is invalid or expired");
    }
    const resource = form.get("resource");
    if (resource !== null && resource !== code.resource) throw new McpOAuthError("invalid_target", "resource does not match the approval");
    if (await verifyGrantSubject(code, dependencies, now) === null) throw new McpOAuthError("invalid_grant", "the approval is no longer valid");
    return issueTokens({ client, clientName, ...clientSite, userId: code.userId, sessionId: code.sessionId, clerkOrgId: code.clerkOrgId, resource: code.resource }, now);
  }
  if (grantType === "refresh_token") {
    const raw = form.get("refresh_token") ?? "";
    const refresh = raw.startsWith(MCP_TOKEN_PREFIX) ? openGrant<TokenGrant>(raw.slice(MCP_TOKEN_PREFIX.length), "puffle-mcp-refresh-v1") : null;
    if (refresh === null || !Number.isSafeInteger(refresh.expiresAt) || refresh.expiresAt <= now || refresh.expiresAt > now + MCP_REFRESH_LIFETIME_MS
      || !sameText(refresh.client, client)) {
      throw new McpOAuthError("invalid_grant", "the refresh token is invalid or expired");
    }
    if (await verifyGrantSubject(refresh, dependencies, now) === null) throw new McpOAuthError("invalid_grant", "the approval is no longer valid");
    return issueTokens({ client, clientName, ...clientSite, userId: refresh.userId, sessionId: refresh.sessionId, clerkOrgId: refresh.clerkOrgId, resource: refresh.resource }, now, refresh.expiresAt);
  }
  throw new McpOAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

export interface McpIdentity {
  orgId: string;
  userId: string;
  clerkOrganizationId: string;
  clerkOrganizationRole: string;
  clerkOrganizationPermissions: readonly string[];
  clerkOrganizationSlug: string | null;
  /** The name the connected app registered with, shown on its chats. */
  clientName?: string;
  /** The connected app's website, whose icon its chats show. */
  clientSite?: string;
}

const VERIFIED_FOR_MS = 60 * 1000;
const verified = new Map<string, { identity: McpIdentity; until: number }>();

/** The verified caller of an MCP request, or null for anything but a live Puffle MCP access token. */
export async function mcpAccessIdentity(authorization: string | null, dependencies?: McpSessionDependencies, now = Date.now(), env: NodeJS.ProcessEnv = process.env): Promise<McpIdentity | null> {
  if (!authorization?.startsWith(`Bearer ${MCP_TOKEN_PREFIX}`) || authorization.length > MAX_TOKEN + 32) return null;
  const token = authorization.slice(`Bearer ${MCP_TOKEN_PREFIX}`.length).trim();
  const key = digest(token);
  const cached = verified.get(key);
  if (cached !== undefined && cached.until > now) return cached.identity;
  const grant = openGrant<TokenGrant>(token, "puffle-mcp-access-v1");
  if (grant === null || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now || grant.expiresAt > now + MCP_ACCESS_LIFETIME_MS
    || grant.resource !== mcpResource(env)) return null;
  const subject = await verifyGrantSubject(grant, dependencies, now);
  if (subject === null) return null;
  const site = chatOriginSite(grant.clientSite);
  const identity: McpIdentity = {
    ...subject,
    ...(typeof grant.clientName === "string" && grant.clientName.length > 0 ? { clientName: grant.clientName } : {}),
    ...(site === null ? {} : { clientSite: site })
  };
  if (verified.size > 5000) verified.clear();
  verified.set(key, { identity, until: Math.min(now + VERIFIED_FOR_MS, grant.expiresAt) });
  return identity;
}
