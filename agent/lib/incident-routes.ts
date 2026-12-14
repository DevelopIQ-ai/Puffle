import { EDITION_INCIDENT_ROUTES } from "./edition-incident-routes.ts";

/** Static console route templates. Raw paths and identifiers never reach Slack. */
const routes: readonly string[] = [
  ...EDITION_INCIDENT_ROUTES,
  "/.well-known/workflow/v1/flow",
  "/.well-known/workflow/v1/step",
  "/api/chats/[sessionId]/media/[sourceSessionId]/[turnId]/[callId]",
  "/api/chats/[sessionId]/artifacts/[sourceSessionId]/[turnId]/[callId]",
  "/api/agents/[agentId]/runs/[runId]",
  "/api/agents/directory-match",
  "/api/agents/[agentId]/webhook",
  "/api/chats/[sessionId]/messages/repair",
  "/api/chats/attachments",
  "/api/agents/[agentId]/runs",
  "/api/connections/github/authorized",
  "/api/chats/[sessionId]/experience",
  "/api/model-account/switch-managed",
  "/api/connections/github/callback",
  "/api/agents/[agentId]",
  "/api/chats/[sessionId]/continue",
  "/api/chats/[sessionId]/messages",
  "/api/connections/oauth/callback",
  "/api/chats/[sessionId]/ratings",
  "/api/drives/[driveId]/members",
  "/api/drives/[driveId]/uploads",
  "/api/organization/invitations",
  "/api/model-account/reconnect",
  "/api/chats/[sessionId]/goal",
  "/api/chats/[sessionId]/stop",
  "/api/drives/[driveId]/files",
  "/api/connections/oauth-app",
  "/api/model-account/connect",
  "/api/model-account/cancel",
  "/api/model-account/status",
  "/api/organization/members",
  "/api/organization/picture",
  "/api/model-account/model",
  "/api/link-preview/image",
  "/api/chats/[sessionId]",
  "/api/chats/drafts/goal",
  "/api/incidents/browser",
  "/api/model-account/use",
  "/api/organization/logo",
  "/api/drives/[driveId]",
  "/api/slack/workspaces",
  "/api/telemetry/replay",
  "/api/connections/key",
  "/api/memory/revision",
  "/api/slack/callback",
  "/api/slack/channels",
  "/api/webhooks/clerk",
  "/api/memory/search",
  "/api/model-account",
  "/api/slack/install",
  "/api/chats/drafts",
  "/api/instructions",
  "/api/link-preview",
  "/api/organization",
  "/api/agents",
  "/api/connections",
  "/api/memory/file",
  "/api/setup/claim",
  "/api/onboarding",
  "/api/approvals",
  "/api/feedback",
  "/api/channels",
  "/api/computer",
  "/api/healthz",
  "/api/session",
  "/api/drives",
  "/api/memory",
  "/api/skills",
  "/api/chats",
  "/api/model",
  "/api/setup"
];

export function incidentRoute(path: string | undefined): string {
  const pathname = path?.split(/[?#]/, 1)[0];
  if (!pathname) return "/api/[unknown]";
  const exact = routes.find(route => pathname === route);
  if (exact) return exact;
  for (const route of routes) {
    const pattern = route.split("/").map(part => part.startsWith("[") ? "[^/]+" : part.replace(/[.*+?^$()|{}\\]/g, "\\$&")).join("/");
    if (new RegExp("^" + pattern + "$", "u").test(pathname)) return route;
  }
  return pathname.startsWith("/eve/") ? "/eve/[route]" : "/api/[unknown]";
}
