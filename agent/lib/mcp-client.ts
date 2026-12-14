import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { MCP_CONNECT_TIMEOUT_MS as CONNECT_TIMEOUT_MS } from "./mcp-timeouts.ts";

/**
 * The public-address boundary once shared by the remote MCP client.
 *
 * The session client itself is gone with the retired executor: v2 connections
 * run through the embedded executor and never open an MCP session from this
 * process. What remains is the part that was never executor-specific: a url a
 * customer chose must not resolve inside the deployment, both when it is
 * checked (`assertPublicHttpsUrl`) and when the socket is opened
 * (`guardedLookup`), plus bounded document and keyed API requests.
 */

/** The server, or the address it was given, cannot be used. Carries nothing from the response body. */
export class McpServerRejected extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "McpServerRejected";
  }
}

const MAX_BODY_BYTES = 256 * 1024;

/**
 * Refuses an address that resolves inside the deployment.
 *
 * The url comes from a customer, and the fetch runs in the runtime process,
 * which is the one process that can reach the control plane, the tenant
 * databases and the cloud metadata service. Without this, "add your own MCP
 * server" is also "make puffle fetch any internal address for you". Public DNS
 * that answers with a private address is the same attack, so the check is on
 * the resolved addresses rather than on the hostname's spelling.
 *
 * Answering a lookup here is not enough on its own: a name can answer publicly
 * now and privately a moment later, when the socket is actually opened. So this
 * is the early, legible refusal, and `guardedLookup` below is the one that
 * decides what a connection is allowed to reach.
 *
 * `PUFFLE_MCP_ALLOW_INSECURE=1` lifts this and the https requirement together,
 * for local development and this repo's own tests, which have to point at a
 * server on this machine. Production never sets it, the same way it never sets
 * `MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS`.
 */
export async function assertPublicHttpsUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new McpServerRejected("that is not a url.");
  }
  if (process.env.PUFFLE_MCP_ALLOW_INSECURE === "1") {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new McpServerRejected("the url has to be https.");
    }
    return url;
  }
  if (url.protocol !== "https:") {
    throw new McpServerRejected("the url has to be https, so the key is not sent in the clear.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new McpServerRejected("put the key in the key field, not in the url.");
  }
  const literal = isIP(stripBrackets(url.hostname));
  const addresses =
    literal !== 0
      ? [stripBrackets(url.hostname)]
      : (await lookup(url.hostname, { all: true, verbatim: true }).catch(() => {
          throw new McpServerRejected(`nothing answers dns for ${url.hostname}.`);
        })).map((entry) => entry.address);
  if (addresses.length === 0) throw new McpServerRejected(`nothing answers dns for ${url.hostname}.`);
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw new McpServerRejected("that address is inside a private network, so puffle will not call it.");
    }
  }
  return url;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/** Loopback, link-local, private, shared-address-space, multicast and reserved ranges. */
function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return isPrivateIpv4(address);
  const lower = address.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped?.[1] !== undefined) return isPrivateIpv4(mapped[1]);
  const head = Number.parseInt(lower.split(":")[0] ?? "", 16);
  if (Number.isNaN(head)) return true;
  // fc00::/7 unique-local, fe80::/10 link-local, plus anything not in 2000::/3.
  if ((head & 0xfe00) === 0xfc00) return true;
  if ((head & 0xffc0) === 0xfe80) return true;
  return (head & 0xe000) !== 0x2000;
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) return true;
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return a >= 224;
}

/**
 * The address check the socket itself goes through.
 *
 * `assertPublicHttpsUrl` resolves the name and then throws its answer away,
 * which leaves the gap between the two lookups: a customer's dns can answer
 * with a public address for the check and a private one for the connection
 * (dns rebinding), and the internal address is the one puffle would then be
 * talking to. Resolving inside the connection instead closes that gap, because
 * the addresses judged here are exactly the addresses offered to the socket.
 *
 * Any private candidate refuses the whole connection rather than being skipped,
 * so a name that answers with one public and one internal address cannot be
 * retried into the internal one.
 */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  const allowInsecure = process.env.PUFFLE_MCP_ALLOW_INSECURE === "1";
  const resolveName = dnsLookup as unknown as (
    name: string,
    options: object,
    done: (error: Error | null, address: string | LookupAddress[], family?: number) => void
  ) => void;
  resolveName(hostname, { ...options, verbatim: true }, (error, address, family) => {
    if (error !== null) {
      callback(error, "", 0);
      return;
    }
    const resolved = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
    if (!allowInsecure && resolved.some((entry) => isPrivateAddress(entry))) {
      callback(new McpServerRejected("that address is inside a private network, so puffle will not call it."), "", 0);
      return;
    }
    callback(null, address as string, family);
  });
};

interface RawResponse {
  status: number;
  contentType: string;
  sessionId: string | null;
  wwwAuthenticate: string;
  location: string;
  body: string;
}

/**
 * One request, with the socket's own address check and a bounded body.
 *
 * `fetch` resolves the hostname itself and offers no say in what the resulting
 * socket connects to, which is what makes it the wrong instrument for a url a
 * customer chose: see `guardedLookup`. `node:http` takes the lookup as an
 * argument, so this is the same request with the check moved to where the
 * connection is made. It also does not follow redirects, which closes the other
 * way in: a public url that answers `302 http://169.254.169.254/`.
 *
 * The cap matters because the model has to read the answer: a server that
 * streams forever is otherwise a turn that never ends.
 */
/**
 * Posts one body to a public https url a customer chose, with the same
 * guarantees as the MCP client: the resolved address is checked when the
 * socket opens and redirects are not followed. Only the response status is
 * needed, so the body is discarded as soon as the headers arrive.
 */
export async function postToPublicUrl(raw: string, headers: Record<string, string>, body: string, timeoutMs = 15_000): Promise<{ status: number; retryAfter: string }> {
  const target = await assertPublicHttpsUrl(raw);
  const response = await post(target.toString(), headers, body, timeoutMs, "POST", null);
  return { status: response.status, retryAfter: "" };
}

async function post(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" = "POST",
  maxBodyBytes: number | null = MAX_BODY_BYTES,
  signal?: AbortSignal
): Promise<RawResponse> {
  const target = new URL(url);
  const send = target.protocol === "http:" ? httpRequest : httpsRequest;
  return await new Promise<RawResponse>((resolve, reject) => {
    let timedOut = false;
    const request = send(
      target,
      { method, headers: { ...headers, "content-length": String(Buffer.byteLength(body)) }, lookup: guardedLookup, signal },
      (response) => {
        const finish = (body: string) => {
          clearTimeout(timer);
          const sessionId = response.headers["mcp-session-id"];
          const challenge = response.headers["www-authenticate"];
          const location = response.headers["location"];
          resolve({
            status: response.statusCode ?? 0,
            contentType: typeof response.headers["content-type"] === "string" ? response.headers["content-type"] : "",
            sessionId: typeof sessionId === "string" ? sessionId : null,
            wwwAuthenticate: Array.isArray(challenge) ? challenge.join(", ") : challenge ?? "",
            location: Array.isArray(location) ? location.join(", ") : location ?? "",
            body
          });
        };
        response.on("error", () => {
          clearTimeout(timer);
          reject(new McpServerRejected("the server could not be reached."));
        });
        if (maxBodyBytes === null) {
          finish("");
          response.destroy();
          return;
        }
        const decoder = new StringDecoder("utf8");
        let text = "";
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > maxBodyBytes) {
            clearTimeout(timer);
            response.destroy();
            reject(new McpServerRejected("the server's answer was too large to read."));
            return;
          }
          text += decoder.write(chunk);
        });
        response.on("end", () => {
          finish(text + decoder.end());
        });
      }
    );
    const timer = setTimeout(() => {
      timedOut = true;
      request.destroy();
    }, timeoutMs);
    request.on("error", (cause: unknown) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new McpServerRejected("the server did not answer in time."));
        return;
      }
      // A refusal from guardedLookup arrives here, and it is the one message
      // worth keeping: the rest of what a socket can say is not the caller's
      // business and could carry the server's own text.
      reject(cause instanceof McpServerRejected ? cause : new McpServerRejected("the server could not be reached."));
    });
    request.end(body);
  });
}

const DOCUMENT_REDIRECT_LIMIT = 4;
const DOCUMENT_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Fetches one uncredentialed public document through the same socket-level
 * SSRF boundary as Executor traffic. Redirects are followed hop by hop, each
 * target re-validated by `assertPublicHttpsUrl` before the next request, so a
 * redirect cannot point the socket at a private or plaintext destination. */
export async function publicDocumentRequest(url: string, maxBodyBytes = 1024 * 1024, signal?: AbortSignal): Promise<{
  status: number;
  contentType: string;
  body: string;
  /** The URL that actually answered after any verified redirect hops. Callers
   * proving provider documentation must judge ownership on this address, not
   * the originally declared one. */
  url: string;
}> {
  let target = await assertPublicHttpsUrl(url);
  for (let hop = 0; ; hop++) {
    const response = await post(target.toString(), {
      accept: "application/json, application/yaml, text/yaml, text/plain, */*",
      "user-agent": "puffle-public-document"
    }, "", CONNECT_TIMEOUT_MS, "GET", maxBodyBytes, signal);
    if (!DOCUMENT_REDIRECT_STATUSES.has(response.status) || response.location.length === 0 || hop >= DOCUMENT_REDIRECT_LIMIT) {
      return { status: response.status, contentType: response.contentType, body: response.body, url: target.toString() };
    }
    target = await assertPublicHttpsUrl(new URL(response.location, target).toString());
  }
}

/** One credentialed request to a verified provider endpoint. Unlike a public
 * document fetch it never follows a redirect: a redirect answer would carry
 * the attached credential to a host the caller did not verify. The URL itself
 * still goes through the same public-address checks as every other outbound. */
export async function keyedApiRequest(url: string, options: {
  method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers: Record<string, string>;
  body?: string;
  maxBodyBytes?: number;
  /** The whole request's time limit; a slow API answer needs longer than a connect. */
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ status: number; contentType: string; body: string }> {
  const target = await assertPublicHttpsUrl(url);
  const response = await post(target.toString(), {
    accept: "application/json, text/plain, */*",
    ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    ...options.headers
  }, options.body ?? "", options.timeoutMs ?? CONNECT_TIMEOUT_MS, options.method, options.maxBodyBytes ?? 1024 * 1024, options.signal);
  return { status: response.status, contentType: response.contentType, body: response.body };
}
