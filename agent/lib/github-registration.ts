/** Reviewed installation transport, shared by runtime and the migration bridge. */
export const githubInstallationRegistration = {
    // A GitHub App installation token is minted by Vercel Connect in Puffle's
    // trusted runtime and attached here. The person never types this value.
    slug: "github",
    name: "GitHub",
    kind: "mcp",
    transport: "remote",
    endpoint: "https://api.githubcopilot.com/mcp/",
    auth: {
      kind: "apikey",
      label: "GitHub App installation",
      header: "Authorization",
      prefix: "Bearer ",
      staticHeaders: { "X-MCP-Toolsets": "default,actions" }
    }
  } as const;
