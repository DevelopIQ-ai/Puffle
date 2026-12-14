import { McpOAuthError, registerClient } from "../../../../../../agent/lib/mcp-oauth.ts";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" };
const MAX_BODY = 16 * 1024;

// RFC 7591 dynamic registration for public MCP clients. Nothing is stored:
// the client ID is the sealed registration itself.
export async function POST(request: Request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return oauthError("invalid_client_metadata", "registration is too large");
  let body: unknown;
  try { body = JSON.parse(text); } catch { return oauthError("invalid_client_metadata", "registration must be JSON"); }
  try {
    return Response.json(registerClient(body), { status: 201, headers: { ...CORS, "cache-control": "no-store" } });
  } catch (cause) {
    if (cause instanceof McpOAuthError) return oauthError(cause.code, cause.message);
    throw cause;
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

function oauthError(error: string, description: string) {
  return Response.json({ error, error_description: description }, { status: 400, headers: { ...CORS, "cache-control": "no-store" } });
}
