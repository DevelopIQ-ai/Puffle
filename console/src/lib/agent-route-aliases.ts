export const agentRouteRedirects = [
  { source: "/automations/:path*", destination: "/agents/:path*", permanent: true },
  { source: "/docs/automations/first-automation", destination: "/docs/agents/first-agent", permanent: true },
  { source: "/docs/automations/:path*", destination: "/docs/agents/:path*", permanent: true }
];
