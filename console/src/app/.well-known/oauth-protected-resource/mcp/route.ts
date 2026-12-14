import { protectedResourceMetadata } from "../../../../../../agent/lib/mcp-oauth.ts";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "*" };

// RFC 9728 metadata for the MCP endpoint, served by the console because the
// Eve runtime only receives /eve/v1/* paths.
export function GET() {
  return Response.json(protectedResourceMetadata(), {
    headers: { ...CORS, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" }
  });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
