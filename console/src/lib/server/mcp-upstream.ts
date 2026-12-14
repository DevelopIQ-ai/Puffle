import { MCP_ROUTE } from "../../../../agent/lib/mcp-oauth.ts";

/**
 * Where /mcp forwards to. On Vercel the platform hands /eve/v1/* to the Eve
 * service before Next runs, so a Next rewrite cannot reach it; this deployment's
 * own URL can. Elsewhere this same Next server reaches Eve through withEve's
 * rewrite, so it forwards over loopback, never to the public origin: variables
 * pulled from a deployment must not send a local request there. The request's
 * Host never picks the target.
 */
export function mcpUpstream(requestUrl: string, env: DeploymentEnvironment = process.env): URL {
  const incoming = new URL(requestUrl);
  const deploymentHost = env.VERCEL_URL;
  const origin = env.VERCEL && deploymentHost && /^[a-z0-9.-]+$/iu.test(deploymentHost) ? `https://${deploymentHost}` : `http://localhost:${localConsolePort(env)}`;
  const target = new URL(MCP_ROUTE, origin);
  target.search = incoming.search;
  return target;
}

type DeploymentEnvironment = Readonly<Record<string, string | undefined>>;

function localConsolePort(env: DeploymentEnvironment): string {
  const port = env.PUFFLE_CONSOLE_PORT ?? env.PORT ?? "2000";
  return /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 ? port : "2000";
}

const DROPPED_REQUEST_HEADERS = ["host", "cookie", "connection", "content-length"];
const DROPPED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding", "connection"];

/** Forwards one MCP request to Eve and streams Eve's response back unchanged. */
export async function forwardMcpRequest(request: Request, env: DeploymentEnvironment = process.env): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name);
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
  const upstream = await fetch(mcpUpstream(request.url, env), {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
    signal: request.signal,
    ...(hasBody ? { duplex: "half" } : {})
  } as RequestInit);
  const responseHeaders = new Headers(upstream.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}
