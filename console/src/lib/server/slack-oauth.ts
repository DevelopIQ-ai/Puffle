import { open, seal } from "@puffle/memory";

/**
 * "Add to Slack" for one puffle slack app installed into many workspaces. The
 * install is the moment a workspace becomes a tenant's: slack hands back a bot
 * token and the team id, which are exactly the credential and the address the
 * control plane keys on.
 *
 * The `state` parameter is the sealed org plus a timestamp rather than a row in
 * a table: slack echoes it back verbatim, so sealing it makes it unforgeable
 * without keeping pending-install state anywhere, and the callback still
 * insists the signed-in org matches what it opens.
 */
const SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "canvases:read",
  "channels:read",
  "channels:history",
  "chat:write",
  "chat:write.customize",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "im:history",
  "im:read",
  "im:write",
  "mpim:history",
  "reactions:write",
  "search:read.public",
  "users:read",
  "users:read.email"
] as const;

// The native Preview app is intentionally a public-channel test lane. It does
// not request user-token or private-conversation access from the installer.
const PREVIEW_SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "canvases:read",
  "channels:read",
  "channels:history",
  "chat:write",
  "chat:write.customize",
  "files:read",
  "files:write",
  "reactions:write"
] as const;

const STATE_TTL_MS = 10 * 60 * 1000;

export function slackOAuthConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.PUFFLE_CONFIG_KEY);
}

function redirectUri(request: Request): string {
  // Isolated PR previews must not inherit the production OAuth callback.
  if (process.env.VERCEL_ENV === "preview" && process.env.PUFFLE_PREVIEW_TENANT_ID) {
    return new URL("/api/slack/callback", new URL(request.url).origin).toString();
  }
  const configured = process.env.SLACK_REDIRECT_URI;
  return configured || new URL("/api/slack/callback", new URL(request.url).origin).toString();
}

export function slackInstallUrl(request: Request, orgId: string, clerkOrgId: string): string {
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", process.env.SLACK_CLIENT_ID ?? "");
  url.searchParams.set("scope", slackBotScopes().join(","));
  url.searchParams.set("redirect_uri", redirectUri(request));
  const preview = previewState(orgId, clerkOrgId);
  if (process.env.VERCEL_ENV === "preview" && preview === null) {
    throw new Error("Preview Slack install does not match this deployment");
  }
  url.searchParams.set("state", seal(JSON.stringify({ orgId, clerkOrgId, preview, at: Date.now() })));
  return url.toString();
}

function slackBotScopes(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return env.VERCEL_ENV === "preview" && env.PUFFLE_PREVIEW_NATIVE_SLACK_ENABLED === "1"
    ? PREVIEW_SLACK_BOT_SCOPES
    : SLACK_BOT_SCOPES;
}

/** The org a callback's state was minted for, or null when it is stale or not ours. */
export function slackInstallState(state: string | null): { orgId: string; clerkOrgId: string; preview: PreviewSlackState | null } | null {
  if (state === null) return null;
  try {
    const opened: unknown = JSON.parse(open(state));
    if (typeof opened !== "object" || opened === null) return null;
    const { orgId, clerkOrgId, preview, at } = opened as { orgId?: unknown; clerkOrgId?: unknown; preview?: unknown; at?: unknown };
    if (typeof orgId !== "string" || typeof clerkOrgId !== "string" || typeof at !== "number") return null;
    // A state from the future is a clock nobody should trust, so it is as bad as
    // a stale one.
    const age = Date.now() - at;
    const expected = previewState(orgId, clerkOrgId);
    const statePreview = preview === undefined || preview === null ? null : parsePreviewState(preview);
    if (statePreview === null && preview !== undefined && preview !== null) return null;
    if (expected === null) {
      if (process.env.VERCEL_ENV === "preview" || statePreview !== null) return null;
    } else if (statePreview === null || !samePreviewState(expected, statePreview)) {
      return null;
    }
    return age >= 0 && age < STATE_TTL_MS ? { orgId, clerkOrgId, preview: statePreview } : null;
  } catch {
    return null;
  }
}

export interface PreviewSlackState {
  readonly environmentId: string;
  readonly tenantId: string;
  readonly clerkOrgId: string;
  readonly generation: number;
  readonly deploymentId: string;
}

function previewState(orgId: string, clerkOrgId: string, env: NodeJS.ProcessEnv = process.env): PreviewSlackState | null {
  if (env.VERCEL_ENV !== "preview") return null;
  const generation = Number(env.PUFFLE_PREVIEW_GENERATION);
  const environmentId = env.PUFFLE_PREVIEW_ENVIRONMENT_ID;
  const tenantId = env.PUFFLE_PREVIEW_TENANT_ID;
  const deploymentId = env.VERCEL_DEPLOYMENT_ID;
  if (orgId !== tenantId || clerkOrgId !== env.PUFFLE_PREVIEW_CLERK_ORGANIZATION_ID || !environmentId || !deploymentId || !Number.isSafeInteger(generation) || generation < 1) {
    return null;
  }
  return { environmentId, tenantId, clerkOrgId, generation, deploymentId };
}

function parsePreviewState(value: unknown): PreviewSlackState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.environmentId !== "string" || typeof record.tenantId !== "string" || typeof record.clerkOrgId !== "string" || typeof record.deploymentId !== "string" || typeof record.generation !== "number") return null;
  return Number.isSafeInteger(record.generation) && record.generation > 0
    ? { environmentId: record.environmentId, tenantId: record.tenantId, clerkOrgId: record.clerkOrgId, generation: record.generation, deploymentId: record.deploymentId }
    : null;
}

function samePreviewState(left: PreviewSlackState, right: PreviewSlackState): boolean {
  return left.environmentId === right.environmentId && left.tenantId === right.tenantId
    && left.clerkOrgId === right.clerkOrgId && left.generation === right.generation
    && left.deploymentId === right.deploymentId;
}

export function orgFromState(state: string | null): string | null {
  return slackInstallState(state)?.orgId ?? null;
}

export interface SlackInstall {
  teamId: string;
  teamName?: string;
  botToken: string;
}

/** Trades slack's one-time code for the workspace's bot token. */
export async function exchangeSlackCode(request: Request, code: string): Promise<SlackInstall> {
  const response = await fetch("https://slack.com/api/oauth.v2.access", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.SLACK_CLIENT_ID ?? "",
      client_secret: process.env.SLACK_CLIENT_SECRET ?? "",
      code,
      redirect_uri: redirectUri(request)
    })
  });
  const body = (await response.json()) as {
    ok?: boolean;
    error?: string;
    access_token?: string;
    team?: { id?: string; name?: string };
  };
  if (body.ok !== true || !body.access_token || !body.team?.id) {
    throw new Error(`slack refused the install: ${body.error ?? "no token in the response"}`);
  }
  return {
    teamId: body.team.id,
    teamName: body.team.name,
    botToken: body.access_token
  };
}
