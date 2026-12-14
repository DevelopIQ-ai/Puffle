import type { McpIdentity } from "./mcp-oauth.ts";

/** Self-host has no hosted sign-in to approve MCP clients, so no MCP grant names a live account. */
export type McpSessionDependencies = never;

export async function verifyGrantSubject(_grant: { userId: string; sessionId: string; clerkOrgId: string }, _dependencies: McpSessionDependencies | undefined, _now: number): Promise<McpIdentity | null> {
  return null;
}
