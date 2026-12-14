import { createHash, createHmac } from "node:crypto";

/**
 * Published sites live in their own Vercel team on their own domain, away from
 * the app, so a page a person generates can never read a Puffle sign-in.
 * Every deployment carries the gate below: a visitor needs a short-lived grant
 * from the console, which checks Clerk and the site's sharing before issuing it.
 */
export interface SitesConfig {
  readonly token: string;
  readonly teamId: string;
  readonly domain: string;
  readonly signingKey: string;
}

export function sitesConfig(env: NodeJS.ProcessEnv = process.env): SitesConfig | null {
  const token = env.PUFFLE_SITES_VERCEL_TOKEN?.trim();
  const teamId = env.PUFFLE_SITES_VERCEL_TEAM_ID?.trim();
  const domain = env.PUFFLE_SITES_DOMAIN?.trim().toLowerCase();
  const signingKey = env.PUFFLE_SITES_SIGNING_KEY?.trim();
  if (!token || !teamId || !domain || !signingKey || signingKey.length < 32) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return null;
  return { token, teamId, domain, signingKey };
}

/** One key per site, so a leaked project env var opens only that site. */
export function siteKey(signingKey: string, siteId: string): string {
  return createHmac("sha256", signingKey).update(`puffle-site:${siteId}`).digest("base64url");
}

export const SITE_FILE_LIMIT = 500;
export const SITE_FILE_BYTE_LIMIT = 10 * 1024 * 1024;
export const SITE_TOTAL_BYTE_LIMIT = 50 * 1024 * 1024;

/** Paths Vercel would run as code rather than serve as files. */
const RESERVED = [
  /^middleware\.[cm]?[jt]s$/i, /^proxy\.[cm]?[jt]s$/i, /^package(-lock)?\.json$/i, /^vercel\.json$/i,
  /^now\.json$/i, /^api\//i, /^\.vercel\//i, /^__puffle\//i, /^(yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i
];

export function siteFileProblem(path: string): string | null {
  if (path.length === 0 || path.length > 512 || path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return `${path} is not a valid site path.`;
  }
  if (/[\0\\]/.test(path)) return `${path} is not a valid site path.`;
  if (RESERVED.some((pattern) => pattern.test(path))) return `${path} is reserved: a site is plain files (HTML, CSS, JavaScript, images), with no server code or build step.`;
  return null;
}

/** Folders a site never needs and that would bloat or leak an upload. */
export function skippedSitePath(path: string): boolean {
  return path.split("/").some((part) => part === "node_modules" || part === ".git" || part === ".DS_Store");
}

export interface SiteFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sha1: string;
}

export function siteFile(path: string, bytes: Uint8Array): SiteFile {
  return { path, bytes, sha1: createHash("sha1").update(bytes).digest("hex") };
}

/** Order-independent digest of a site's files, so a retry is recognized as the same publish. */
export function siteDigest(files: readonly SiteFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(file.path).update("\0").update(file.sha1).update("\n");
  }
  return hash.digest("hex");
}

export function siteSlug(title: string, suffix: string): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  return `${base.length === 0 ? "site" : base}-${suffix}`;
}

export function siteUrl(config: Pick<SitesConfig, "domain">, slug: string): string {
  return `https://${slug}.${config.domain}`;
}

/**
 * The gate shipped as Vercel Routing Middleware in every deployment. It is
 * plain JavaScript with no dependencies so a deployment needs no install.
 * `/__puffle/auth` trades a console grant for a one hour, host-only cookie;
 * anything else without that cookie goes back to the console to ask again.
 */
export const SITE_GATE_SOURCE = `import { createHmac, timingSafeEqual } from "node:crypto";

export const config = { runtime: "nodejs" };

const COOKIE = "__Host-puffle_site";
const SESSION_SECONDS = 3600;
// A page load older than this goes back through the console, so removed access ends within it.
const RECHECK_SECONDS = 60;

function sign(body) {
  return createHmac("sha256", process.env.PUFFLE_SITE_KEY).update(body).digest("base64url");
}

function mint(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return body + "." + sign(body);
}

function read(token, kind, now) {
  if (typeof token !== "string") return null;
  const [body, mac, extra] = token.split(".");
  if (!body || !mac || extra !== undefined) return null;
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
  if (payload === null || typeof payload !== "object") return null;
  if (payload.s !== process.env.PUFFLE_SITE_ID || payload.k !== kind) return null;
  if (typeof payload.e !== "number" || payload.e * 1000 <= now) return null;
  return payload;
}

function cookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const index = part.indexOf("=");
    if (index !== -1 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

function localPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\\\") ? value : "/";
}

export default function middleware(request) {
  const url = new URL(request.url);
  const now = Date.now();
  if (!process.env.PUFFLE_SITE_KEY || !process.env.PUFFLE_SITE_ID || !process.env.PUFFLE_SITE_OPEN_URL) {
    return new Response("This site is not available.", { status: 503, headers: { "cache-control": "no-store" } });
  }
  if (url.pathname === "/__puffle/auth") {
    const grant = read(url.searchParams.get("grant"), "grant", now);
    if (grant === null) {
      return new Response("This link has expired. Open the site again from Puffle.", { status: 403, headers: { "cache-control": "no-store" } });
    }
    const session = mint({ s: grant.s, k: "session", e: Math.floor(now / 1000) + SESSION_SECONDS, c: Math.floor(now / 1000) });
    return new Response(null, {
      status: 303,
      headers: {
        location: localPath(grant.r),
        "set-cookie": COOKIE + "=" + session + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + SESSION_SECONDS,
        "cache-control": "no-store"
      }
    });
  }
  const session = read(cookie(request, COOKIE), "session", now);
  const navigating = (request.headers.get("sec-fetch-mode") || "navigate") === "navigate";
  if (session !== null && (!navigating || (typeof session.c === "number" && (session.c + RECHECK_SECONDS) * 1000 > now))) {
    return new Response(null, { headers: { "x-middleware-next": "1" } });
  }
  const open = new URL(process.env.PUFFLE_SITE_OPEN_URL);
  open.searchParams.set("return", url.pathname + url.search);
  return new Response(null, { status: 307, headers: { location: open.toString(), "cache-control": "no-store" } });
}
`;

/** Long enough to follow one redirect, short enough to be useless if it leaks. */
const GRANT_SECONDS = 60;

function localReturnPath(value: string | null): string {
  return value !== null && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") && value.length <= 2048 ? value : "/";
}

/** The link that lets one verified visitor into a site, read by the gate in its deployment. */
export function siteGrantUrl(config: SitesConfig, site: { siteId: string; slug: string }, returnPath: string | null, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({
    s: site.siteId, k: "grant", e: Math.floor(now / 1000) + GRANT_SECONDS, r: localReturnPath(returnPath)
  })).toString("base64url");
  const mac = createHmac("sha256", siteKey(config.signingKey, site.siteId)).update(body).digest("base64url");
  const url = new URL("/__puffle/auth", siteUrl(config, site.slug));
  url.searchParams.set("grant", `${body}.${mac}`);
  return url.toString();
}

export class VercelSitesError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

type Fetch = typeof fetch;

async function vercel<T>(config: SitesConfig, method: string, path: string, body?: unknown, fetchImpl: Fetch = fetch): Promise<T> {
  const url = new URL(`https://api.vercel.com${path}`);
  url.searchParams.set("teamId", config.teamId);
  const response = await fetchImpl(url, {
    method,
    headers: { authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text.length === 0 ? {} : JSON.parse(text); } catch { parsed = {}; }
  if (!response.ok) {
    const error = (parsed as { error?: { code?: string; message?: string } }).error;
    throw new VercelSitesError(`Vercel ${method} ${url.pathname} failed with ${String(response.status)}${error?.code ? ` (${error.code})` : ""}`, response.status, error?.code);
  }
  return parsed as T;
}

export interface SiteProjectInput {
  readonly siteId: string;
  readonly orgId: string;
  readonly slug: string;
  readonly openUrl: string;
}

/** Creates the site's Vercel project, its gate settings and its domain. Safe to repeat. */
export async function ensureSiteProject(config: SitesConfig, input: SiteProjectInput, existingProjectId: string | null, fetchImpl: Fetch = fetch): Promise<string> {
  const name = `site-${input.slug}`.slice(0, 100);
  let projectId = existingProjectId;
  if (projectId === null) {
    try {
      projectId = (await vercel<{ id: string }>(config, "POST", "/v11/projects", { name, framework: null }, fetchImpl)).id;
    } catch (cause) {
      if (!(cause instanceof VercelSitesError) || cause.status !== 409) throw cause;
      projectId = (await vercel<{ id: string }>(config, "GET", `/v9/projects/${encodeURIComponent(name)}`, undefined, fetchImpl)).id;
    }
  }
  const variables = [
    { key: "PUFFLE_SITE_ID", value: input.siteId },
    { key: "PUFFLE_SITE_KEY", value: siteKey(config.signingKey, input.siteId) },
    { key: "PUFFLE_SITE_OPEN_URL", value: input.openUrl }
  ].map((variable) => ({ ...variable, type: "encrypted", target: ["production", "preview"] }));
  await vercel(config, "POST", `/v10/projects/${encodeURIComponent(projectId)}/env?upsert=true`, variables, fetchImpl);
  const host = `${input.slug}.${config.domain}`;
  try {
    await vercel(config, "POST", `/v10/projects/${encodeURIComponent(projectId)}/domains`, { name: host }, fetchImpl);
  } catch (cause) {
    if (!(cause instanceof VercelSitesError) || cause.status !== 409) throw cause;
    // Fine only when an earlier attempt already put it on this project.
    const domains = await vercel<{ domains?: { name: string }[] }>(config, "GET", `/v9/projects/${encodeURIComponent(projectId)}/domains`, undefined, fetchImpl);
    if (!domains.domains?.some((domain) => domain.name === host)) throw cause;
  }
  return projectId;
}

async function uploadFile(config: SitesConfig, file: SiteFile, fetchImpl: Fetch): Promise<void> {
  const url = new URL("https://api.vercel.com/v2/files");
  url.searchParams.set("teamId", config.teamId);
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/octet-stream",
      "content-length": String(file.bytes.byteLength),
      "x-vercel-digest": file.sha1
    },
    body: new Blob([new Uint8Array(file.bytes)]),
    signal: AbortSignal.timeout(60_000)
  });
  if (!response.ok) throw new VercelSitesError(`Vercel file upload failed with ${String(response.status)}`, response.status);
}

export interface SiteDeployment {
  readonly id: string;
  readonly state: "ready" | "failed";
}

/** Uploads the files plus the gate and waits for Vercel to finish. */
/** Uploads the files and starts a production deployment, without waiting for it. */
export async function createSiteDeployment(
  config: SitesConfig,
  input: { projectId: string; siteId: string; version: number; files: readonly SiteFile[] },
  fetchImpl: Fetch = fetch
): Promise<string> {
  const gate = siteFile("middleware.js", new TextEncoder().encode(SITE_GATE_SOURCE));
  const files = [...input.files, gate];
  const queue = [...files];
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => {
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) await uploadFile(config, file, fetchImpl);
  }));
  const created = await vercel<{ id: string }>(config, "POST", "/v13/deployments?skipAutoDetectionConfirmation=1", {
    name: `site-${input.siteId}`.slice(0, 100),
    project: input.projectId,
    target: "production",
    files: files.map((file) => ({ file: file.path, sha: file.sha1, size: file.bytes.byteLength })),
    projectSettings: { framework: null, buildCommand: null, installCommand: null, outputDirectory: null, devCommand: null },
    meta: { puffleSiteId: input.siteId, puffleSiteVersion: String(input.version) }
  }, fetchImpl);
  return created.id;
}

export async function waitForSiteDeployment(
  config: SitesConfig,
  deploymentId: string,
  fetchImpl: Fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
): Promise<SiteDeployment> {
  let readyState: string | undefined;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    readyState = (await vercel<{ readyState?: string }>(config, "GET", `/v13/deployments/${encodeURIComponent(deploymentId)}`, undefined, fetchImpl)).readyState;
    if (readyState === "READY" || readyState === "ERROR" || readyState === "CANCELED") break;
    await sleep(2_000);
  }
  if (readyState !== "READY" && readyState !== "ERROR" && readyState !== "CANCELED") {
    throw new VercelSitesError("Vercel deployment did not finish in time", 504);
  }
  return { id: deploymentId, state: readyState === "READY" ? "ready" : "failed" };
}

export async function deploySite(
  config: SitesConfig,
  input: { projectId: string; siteId: string; version: number; files: readonly SiteFile[] },
  fetchImpl: Fetch = fetch,
  sleep?: (ms: number) => Promise<void>
): Promise<SiteDeployment> {
  return waitForSiteDeployment(config, await createSiteDeployment(config, input, fetchImpl), fetchImpl, sleep);
}

export async function promoteSiteDeployment(config: SitesConfig, projectId: string, deploymentId: string, fetchImpl: Fetch = fetch): Promise<void> {
  try {
    await vercel(config, "POST", `/v10/projects/${encodeURIComponent(projectId)}/promote/${encodeURIComponent(deploymentId)}`, {}, fetchImpl);
  } catch (cause) {
    // Vercel answers 409 when this deployment is already the live one.
    if (!(cause instanceof VercelSitesError && cause.status === 409)) throw cause;
  }
}
