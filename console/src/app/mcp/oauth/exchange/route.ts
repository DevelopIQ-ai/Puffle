import { McpOAuthError, exchangeToken } from "../../../../../../agent/lib/mcp-oauth.ts";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type, authorization" };
const MAX_BODY = 32 * 1024;

export async function POST(request: Request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return oauthError("invalid_request", "request is too large", 400);
  const contentType = request.headers.get("content-type") ?? "";
  let form: URLSearchParams;
  if (contentType.includes("application/json")) {
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      form = new URLSearchParams(Object.entries(body).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    } catch {
      return oauthError("invalid_request", "body must be form encoded", 400);
    }
  } else {
    form = new URLSearchParams(text);
  }
  try {
    const tokens = await exchangeToken(form);
    return Response.json(tokens, { headers: { ...CORS, "cache-control": "no-store", pragma: "no-cache" } });
  } catch (cause) {
    if (cause instanceof McpOAuthError) return oauthError(cause.code, cause.message, cause.code === "invalid_client" ? 401 : 400);
    throw cause;
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

function oauthError(error: string, description: string, status: number) {
  return Response.json({ error, error_description: description }, { status, headers: { ...CORS, "cache-control": "no-store", pragma: "no-cache" } });
}
