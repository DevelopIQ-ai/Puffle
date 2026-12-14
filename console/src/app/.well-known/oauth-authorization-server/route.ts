import { authorizationServerMetadata } from "../../../../../agent/lib/mcp-oauth.ts";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "*" };

// MCP clients discover where to register, authorize and redeem tokens here.
export function GET() {
  return Response.json(authorizationServerMetadata(), {
    headers: { ...CORS, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" }
  });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
