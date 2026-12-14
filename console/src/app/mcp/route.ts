import { forwardMcpRequest } from "@/lib/server/mcp-upstream";

// The public MCP address. Eve authenticates the bearer and serves the
// protocol at /eve/v1/mcp; this route only carries requests there.
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forwardMcpRequest(request);
export const POST = GET;
export const DELETE = GET;
export const OPTIONS = GET;
