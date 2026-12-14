import { githubInstallationRegistration } from "./github-registration.ts";
import { COMPOSIO_GOOGLE, COMPOSIO_API } from "./composio.ts";
/**
 * The official plugins puffle can register on a workspace's own executor when
 * that executor's catalog does not know them yet.
 *
 * A fresh workspace's executor starts empty, so the first person to press
 * Connect on an official plugin is connecting a service the catalog has never
 * heard of. This list is what makes that press work anyway: the connect program
 * registers the provider's own hosted endpoint first, then carries on exactly
 * as if the entry had always been there.
 *
 * Addresses are reviewed provider endpoints or API descriptions, including
 * Puffle's compatible copies of Google's public API schemas. The slug is
 * the only thing a caller chooses, so nothing outside this list can make puffle
 * register an endpoint on a customer's executor.
 */

import {
  ConnectorInstallationRequiredError,
  ConnectError,
  getTokenResponse,
  NoValidTokenError,
  startAuthorization,
  UserAuthorizationRequiredError,
  type ConnectTokenResponse
} from "@vercel/connect";
import { createHash, randomBytes } from "node:crypto";
import { query } from "@puffle/memory";
import { connectionMemberId, mayUseConnectionScope } from "./private-connections.ts";
import type { ManagedOAuthClient } from "./executor-oauth-public.ts";

/** How one official service authenticates, decided here and nowhere else. */
export type OfficialAuth =
  /** The provider's own sign-in, discovered and registered against the endpoint. */
  | { kind: "oauth2"; scopes?: readonly string[]; manualClient?: { tokenEndpointAuthMethod: "body" | "basic" }; descriptor?: {
      slug: string; authorizationUrl: string; tokenUrl: string; scopes: readonly string[]; discoveryUrl?: string;
      resource?: string | null;
    };
    /** Puffle's own confidential app for this provider, when operators hold
     * one: which `PUFFLE_<env>_OAUTH_*` variables carry it. */
    managedClient?: ManagedOAuthClient;
    /** The app one member supplies is shared with the whole workspace once a
     * sign-in with it completes; every member still signs in as themselves. */
    workspaceClient?: true }
  /** One or more values typed into puffle's form and placed by executor. */
  | {
      kind: "apikey";
      label: string;
      header: string;
      prefix: string;
      field?: string;
      /** Fixed provider configuration carried beside the credential on every request. */
      staticHeaders?: Readonly<Record<string, string>>;
    }
  /** A public and secret key combined only inside puffle's trusted runtime. */
  | { kind: "basic"; usernameLabel: string; passwordLabel: string };

interface OfficialBase {
  /** The catalog slug, the same one the marketplace shows. */
  slug: string;
  name: string;
  auth: OfficialAuth;
  /** Retained for existing accounts; no longer offered for new connections. */
  legacy?: boolean;
  /** Returns content only the connecting person may read, such as their
   * private Slack channels. It connects only as a personal account, and a chat
   * that calls it becomes readable only by its owner. */
  privateContent?: true;
}

export type OfficialRegistration = OfficialBase & (
  | { kind: "mcp"; transport: "remote"; endpoint: string }
  | { kind: "mcp"; transport: "stdio"; command: string; args: string[]; envVars: string[]; staticEnv?: Record<string, string> }
  | { kind: "openapi"; spec: { kind: "url"; url: string } | { kind: "blob"; value: string }; baseUrl?: string; displayDomain?: string;
      /** Operations Puffle reviewed as reads although their HTTP method is not
       * GET, such as a POST-only search. The generated source declares them as
       * queries, so the executor itself reports them read-only. */
      readOnlyOperations?: readonly string[] }
);

export const LANGFUSE_CLOUD_REGIONS = [
  { value: "eu", label: "Cloud EU", endpoint: "https://cloud.langfuse.com/api/public/mcp" },
  { value: "us", label: "Cloud US", endpoint: "https://us.cloud.langfuse.com/api/public/mcp" },
  { value: "jp", label: "Cloud Japan", endpoint: "https://jp.cloud.langfuse.com/api/public/mcp" },
  { value: "hipaa-us", label: "HIPAA US", endpoint: "https://hipaa.cloud.langfuse.com/api/public/mcp" }
] as const;

export type LangfuseCloudRegion = typeof LANGFUSE_CLOUD_REGIONS[number]["value"];

/** A hosted Langfuse registration selected from Langfuse's published cloud regions. */
export function langfuseRegistration(
  region: LangfuseCloudRegion
): Extract<OfficialRegistration, { kind: "mcp"; transport: "remote" }> {
  const selected = LANGFUSE_CLOUD_REGIONS.find((candidate) => candidate.value === region);
  if (selected === undefined) throw new Error("unknown Langfuse cloud region");
  return {
    slug: "langfuse",
    name: "Langfuse",
    kind: "mcp",
    transport: "remote",
    endpoint: selected.endpoint,
    auth: { kind: "basic", usernameLabel: "public key", passwordLabel: "secret key" }
  };
}

const ZERNIO_OBJECT_BODY = {
  required: true,
  content: { "application/json": { schema: { type: "object", additionalProperties: true } } }
};

const ZERNIO_POST_ID = {
  name: "postId",
  in: "path",
  required: true,
  schema: { type: "string" }
};

/** One optional query parameter of a bounded OpenAPI surface. */
function queryParameter(name: string, type: "string" | "integer" | "boolean" = "string", options: { required?: boolean; description?: string } = {}) {
  return { name, in: "query", required: options.required === true, schema: { type },
    ...(options.description ? { description: options.description } : {}) };
}
const zernioQuery = (name: string, type: "string" | "integer" = "string") => queryParameter(name, type);

/**
 * A bounded agent-facing surface from Zernio's published specification at
 * https://zernio.com/openapi.json. The provider's full document currently has
 * hundreds of operations, so importing all of it would outrun the bounded tool
 * inventory used to install destructive-operation guardrails.
 */
const ZERNIO_SPEC = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Zernio Core API", version: "1" },
  servers: [{ url: "https://zernio.com/api" }],
  paths: {
    "/v1/profiles": {
      get: { operationId: "listProfiles", summary: "List social profiles", parameters: [zernioQuery("name"), zernioQuery("limit", "integer")], responses: { "200": { description: "Profiles" } } },
      post: { operationId: "createProfile", summary: "Create a social profile", requestBody: ZERNIO_OBJECT_BODY, responses: { "201": { description: "Profile created" } } }
    },
    "/v1/accounts": {
      get: { operationId: "listAccounts", summary: "List connected social accounts", parameters: [zernioQuery("profileId"), zernioQuery("platform"), zernioQuery("status")], responses: { "200": { description: "Accounts" } } }
    },
    "/v1/accounts/health": {
      get: { operationId: "getAllAccountsHealth", summary: "Check connected account health", parameters: [zernioQuery("profileId"), zernioQuery("platform"), zernioQuery("status")], responses: { "200": { description: "Account health" } } }
    },
    "/v1/posts": {
      get: { operationId: "listPosts", summary: "List scheduled and published posts", parameters: [zernioQuery("status"), zernioQuery("platform"), zernioQuery("profileId"), zernioQuery("dateFrom"), zernioQuery("dateTo"), zernioQuery("search"), zernioQuery("limit", "integer")], responses: { "200": { description: "Posts" } } },
      post: { operationId: "createPost", summary: "Create, schedule or publish a post", requestBody: ZERNIO_OBJECT_BODY, responses: { "200": { description: "Post created" }, "201": { description: "Post created" } } }
    },
    "/v1/posts/{postId}": {
      get: { operationId: "getPost", summary: "Get a post", parameters: [ZERNIO_POST_ID], responses: { "200": { description: "Post" } } },
      put: { operationId: "updatePost", summary: "Update a post", parameters: [ZERNIO_POST_ID], requestBody: ZERNIO_OBJECT_BODY, responses: { "200": { description: "Post updated" } } },
      delete: { operationId: "deletePost", summary: "Delete a post", parameters: [ZERNIO_POST_ID], responses: { "200": { description: "Post deleted" }, "204": { description: "Post deleted" } } }
    },
    "/v1/analytics": {
      get: { operationId: "getAnalytics", summary: "Get post analytics", parameters: [zernioQuery("postId"), zernioQuery("platform"), zernioQuery("profileId"), zernioQuery("accountId"), zernioQuery("fromDate"), zernioQuery("toDate")], responses: { "200": { description: "Analytics" } } }
    },
    "/v1/analytics/daily-metrics": {
      get: { operationId: "getDailyMetrics", summary: "Get daily aggregated metrics", parameters: [zernioQuery("platform"), zernioQuery("profileId"), zernioQuery("accountId"), zernioQuery("fromDate"), zernioQuery("toDate")], responses: { "200": { description: "Daily metrics" } } }
    },
    "/v1/analytics/best-time": {
      get: { operationId: "getBestTimeToPost", summary: "Get best times to post", parameters: [zernioQuery("platform"), zernioQuery("profileId"), zernioQuery("accountId")], responses: { "200": { description: "Best posting times" } } }
    },
    "/v1/queue/slots": {
      get: { operationId: "listQueueSlots", summary: "List posting schedules", parameters: [zernioQuery("profileId"), zernioQuery("queueId")], responses: { "200": { description: "Schedules" } } },
      post: { operationId: "createQueueSlot", summary: "Create a posting schedule", requestBody: ZERNIO_OBJECT_BODY, responses: { "201": { description: "Schedule created" } } },
      put: { operationId: "updateQueueSlot", summary: "Update a posting schedule", requestBody: ZERNIO_OBJECT_BODY, responses: { "200": { description: "Schedule updated" } } },
      delete: { operationId: "deleteQueueSlot", summary: "Delete a posting schedule", parameters: [zernioQuery("profileId"), zernioQuery("queueId")], responses: { "200": { description: "Schedule deleted" }, "204": { description: "Schedule deleted" } } }
    },
    "/v1/logs": {
      get: { operationId: "listLogs", summary: "List publishing and API activity logs", parameters: [zernioQuery("type"), zernioQuery("status"), zernioQuery("platform"), zernioQuery("from"), zernioQuery("to"), zernioQuery("limit", "integer")], responses: { "200": { description: "Activity logs" } } }
    }
  }
});

// A bounded surface checked against https://openapi.vercel.sh. Keep the
// hosted MCP definition separate: its saved OAuth accounts must not be
// reinterpreted as REST API credentials. Streaming runtime logs are not exposed.
const vercelQuery = (name: string, type: "string" | "integer" = "string", description?: string) => ({
  name, in: "query", schema: { type }, ...(description ? { description } : {})
});
const vercelPath = (name: string) => ({ name, in: "path", required: true, schema: { type: "string" } });
const VERCEL_TEAM = vercelQuery("teamId", "string", "Use the team ID returned by getTeams for team-owned resources. Ask which team if ambiguous.");
const VERCEL_PAGE = [vercelQuery("limit", "integer"), vercelQuery("since", "integer"), vercelQuery("until", "integer")];
const VERCEL_RESPONSE = { "200": { description: "Vercel API result", content: { "application/json": { schema: { type: "object" } } } } };
const VERCEL_SPEC = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Vercel projects and deployments", version: "1" },
  servers: [{ url: "https://api.vercel.com" }],
  security: [{ bearerToken: [] }],
  components: { securitySchemes: { bearerToken: { type: "http", scheme: "bearer" } } },
  paths: {
    "/v2/teams": {
      get: { operationId: "getTeams", summary: "List accessible Vercel teams", parameters: VERCEL_PAGE, responses: VERCEL_RESPONSE }
    },
    "/v2/teams/{teamId}": {
      get: { operationId: "getTeam", summary: "Get a Vercel team", parameters: [vercelPath("teamId")], responses: VERCEL_RESPONSE }
    },
    "/v10/projects": {
      get: { operationId: "getProjects", summary: "List projects in a Vercel account or team", parameters: [VERCEL_TEAM, vercelQuery("search"), vercelQuery("limit"), vercelQuery("from")], responses: VERCEL_RESPONSE }
    },
    "/v9/projects/{idOrName}": {
      get: { operationId: "getProject", summary: "Inspect a Vercel project", parameters: [vercelPath("idOrName"), VERCEL_TEAM], responses: VERCEL_RESPONSE }
    },
    "/v9/projects/{idOrName}/domains": {
      get: { operationId: "getProjectDomains", summary: "List project domains", parameters: [vercelPath("idOrName"), VERCEL_TEAM, ...VERCEL_PAGE], responses: VERCEL_RESPONSE }
    },
    "/v5/domains": {
      get: { operationId: "getDomains", summary: "List domains registered for the account or team", parameters: [VERCEL_TEAM, ...VERCEL_PAGE], responses: VERCEL_RESPONSE }
    },
    "/v5/domains/{domain}/records": {
      get: { operationId: "getDnsRecords", summary: "List DNS records for a domain", parameters: [vercelPath("domain"), VERCEL_TEAM, vercelQuery("limit"), vercelQuery("since"), vercelQuery("until")], responses: VERCEL_RESPONSE }
    },
    "/v7/deployments": {
      get: { operationId: "getDeployments", summary: "List deployments and their status", parameters: [VERCEL_TEAM, vercelQuery("projectId"), vercelQuery("target"), vercelQuery("state"), vercelQuery("branch"), ...VERCEL_PAGE], responses: VERCEL_RESPONSE }
    },
    "/v13/deployments/{idOrUrl}": {
      get: { operationId: "getDeployment", summary: "Inspect a deployment", parameters: [vercelPath("idOrUrl"), VERCEL_TEAM], responses: VERCEL_RESPONSE }
    },
    "/v3/deployments/{idOrUrl}/events": {
      get: {
        operationId: "getDeploymentEvents", summary: "Read a bounded page of deployment build logs",
        parameters: [vercelPath("idOrUrl"), VERCEL_TEAM,
          { name: "follow", in: "query", required: true, schema: { type: "integer", enum: [0] }, description: "Always use 0 to return a completed JSON response instead of a live stream." },
          { name: "limit", in: "query", required: true, schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 } },
          { name: "direction", in: "query", schema: { type: "string", enum: ["backward", "forward"] } },
          vercelQuery("since", "integer"), vercelQuery("until", "integer")],
        responses: { "200": { description: "Build log events", content: { "application/json": { schema: { type: "array", items: { type: "object" } } } } } }
      }
    }
  }
});

/**
 * Slack's documented user-token sign-in and the user scopes the plugin asks
 * for: search, history and channel metadata for public channels and the
 * private channels the person belongs to. Direct messages are never asked for.
 * The workspace signs in on a Slack app of its own, so these scopes need no
 * Slack Marketplace review.
 */
export const SLACK_USER_OAUTH = {
  authorizationUrl: "https://slack.com/oauth/v2_user/authorize",
  tokenUrl: "https://slack.com/api/oauth.v2.user.access",
  scopes: ["search:read.public", "search:read.private", "channels:history", "channels:read", "groups:history", "groups:read"]
} as const;

/** The retired hosted MCP definition, recognised only so a workspace that
 * registered it can be moved to the Web API definition. Never registered anew. */
export const SLACK_MCP_ENDPOINT = "https://mcp.slack.com/mcp";

const slackQuery = queryParameter;
const SLACK_PAGE = [slackQuery("cursor", "string", { description: "next_cursor from the previous page" }), slackQuery("limit", "integer")];
const SLACK_RESPONSE = {
  "200": { description: "Slack API result; ok=false carries an error code", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } }
};

/**
 * A bounded, read-only surface of Slack's Web API for channel history. Search
 * is Slack's assistant.search.context: with a user token it needs no action
 * token. It is POST-only, so the registration lists it under
 * `readOnlyOperations`. Its channel types are limited to public and private
 * channels, never direct messages, and Slack only returns private channels the
 * person belongs to. Content types stay at Slack's default, messages.
 */
const SLACK_SPEC = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Slack channel history", version: "1" },
  paths: {
    "/auth.test": {
      get: {
        operationId: "getWorkspaceIdentity",
        summary: "Verify the connected Slack workspace ID without exposing the token",
        responses: SLACK_RESPONSE
      }
    },
    "/assistant.search.context": {
      post: {
        operationId: "searchContext",
        summary: "Search channel messages. Searches public channels unless channel_types also lists private_channel, which covers private channels the person belongs to. sort score is semantic (use a natural-language question); sort timestamp is keyword matching (use topic keywords). Up to 20 results per page with permalinks; pass response_metadata.next_cursor back as cursor for more.",
        requestBody: {
          required: true,
          content: { "application/json": { schema: {
            type: "object",
            required: ["query"],
            additionalProperties: false,
            properties: {
              query: { type: "string", maxLength: 1000 },
              sort: { type: "string", enum: ["score", "timestamp"] },
              sort_dir: { type: "string", enum: ["asc", "desc"] },
              after: { type: "integer", description: "Unix seconds; only messages after this time" },
              before: { type: "integer", description: "Unix seconds; only messages before this time" },
              cursor: { type: "string" },
              limit: { type: "integer", minimum: 1, maximum: 20 },
              include_context_messages: { type: "boolean" },
              context_channel_id: { type: "string" },
              channel_types: { type: "array", items: { type: "string", enum: ["public_channel", "private_channel"] }, uniqueItems: true,
                description: "Defaults to public_channel only" }
            }
          } } }
        },
        responses: SLACK_RESPONSE
      }
    },
    "/conversations.replies": {
      get: {
        operationId: "readThread",
        summary: "Read one channel thread: the root message and its replies, by channel id and the root ts",
        parameters: [slackQuery("channel", "string", { required: true }), slackQuery("ts", "string", { required: true, description: "the thread root ts, such as 1712345678.123456" }),
          slackQuery("oldest"), slackQuery("latest"), slackQuery("inclusive", "boolean"), ...SLACK_PAGE],
        responses: SLACK_RESPONSE
      }
    },
    "/conversations.history": {
      get: {
        operationId: "readChannelHistory",
        summary: "Read recent top-level messages of one public or private channel the person can see",
        parameters: [slackQuery("channel", "string", { required: true }), slackQuery("oldest"), slackQuery("latest"), slackQuery("inclusive", "boolean"), ...SLACK_PAGE],
        responses: SLACK_RESPONSE
      }
    },
    "/conversations.info": {
      get: {
        operationId: "getChannel",
        summary: "Get one channel's name and metadata by id",
        parameters: [slackQuery("channel", "string", { required: true })],
        responses: SLACK_RESPONSE
      }
    },
    "/conversations.list": {
      get: {
        operationId: "listChannels",
        summary: "List channels to resolve a channel name to its id",
        parameters: [slackQuery("types", "string", { description: "public_channel, private_channel, or public_channel,private_channel; defaults to public_channel" }), slackQuery("exclude_archived", "boolean"), ...SLACK_PAGE],
        responses: SLACK_RESPONSE
      }
    }
  }
});

/** The direct Google connectors the managed (Composio) ones replaced. A
 * workspace's saved rows on them are deleted when its executor opens
 * (`removeRetiredGoogleConnectors`); nothing may connect or call them. */
export const RETIRED_GOOGLE_INTEGRATIONS: readonly string[] = ["gmail", "gmail-api", "google-drive", "google-drive-api", "google-calendar", "google-calendar-api"];
export const retiredGoogleIntegration = (slug: string): boolean => RETIRED_GOOGLE_INTEGRATIONS.includes(slug);
/** The managed connector that replaced a retired Google identifier, or the slug unchanged. */
export const currentGoogleIntegration = (slug: string) => retiredGoogleIntegration(slug)
  ? `${slug.replace(/-api$/u, "")}-composio` : slug;

export const OFFICIAL_REGISTRATIONS: readonly OfficialRegistration[] = [
  ...COMPOSIO_GOOGLE.map(entry => ({ slug: entry.slug, name: entry.name,
    kind: "mcp" as const, transport: "remote" as const, endpoint: COMPOSIO_API,
    auth: { kind: "oauth2" as const } })),
  {
    // X publishes its OAuth endpoints but does not expose MCP OAuth discovery
    // or dynamic client registration. Executor owns PKCE and token refresh.
    slug: "x", name: "X (Twitter)", kind: "mcp", transport: "remote", endpoint: "https://api.x.com/mcp",
    auth: { kind: "oauth2", manualClient: { tokenEndpointAuthMethod: "basic" }, managedClient: { env: "X" }, descriptor: {
      slug: "x-oauth", authorizationUrl: "https://x.com/i/oauth2/authorize", tokenUrl: "https://api.x.com/2/oauth2/token", resource: null,
      scopes: ["tweet.read", "tweet.write", "users.read", "follows.read", "like.read", "list.read", "space.read", "bookmark.read", "bookmark.write", "offline.access"]
    } }
  },
  githubInstallationRegistration,
  {
    // Each workspace signs in on a Slack app of its own, an internal app that
    // needs no Marketplace review for its scopes, with Slack's documented
    // user-token OAuth flow, and the Web API is called with that token. Slack
    // publishes no discovery or dynamic client registration for that flow;
    // Executor owns PKCE and the code exchange. There is no platform client.
    slug: "slack", name: "Slack", kind: "openapi",
    spec: { kind: "blob", value: SLACK_SPEC },
    baseUrl: "https://slack.com/api", displayDomain: "slack.com",
    // Slack documents search as POST only; it reads messages and changes
    // nothing, so the generated source declares it a query.
    readOnlyOperations: ["searchContext"],
    // Client credentials travel in the form body, as the messaging bot's
    // install sends them; Basic was rejected at oauth.v2.user.access.
    // One member creates the workspace's Slack app; everyone else reuses it.
    auth: { kind: "oauth2", manualClient: { tokenEndpointAuthMethod: "body" }, workspaceClient: true,
      descriptor: { slug: "slack-user-oauth", ...SLACK_USER_OAUTH, resource: null } },
    // Private channel history belongs only to that channel's members.
    privateContent: true
  },
  {
    slug: "granola",
    name: "Granola",
    kind: "mcp",
    transport: "remote",
    endpoint: "https://mcp.granola.ai/mcp",
    auth: { kind: "oauth2" }
  },
  {
    slug: "linear",
    name: "Linear",
    kind: "mcp",
    transport: "remote",
    endpoint: "https://mcp.linear.app/mcp",
    auth: { kind: "oauth2" }
  },
  {
    slug: "notion",
    name: "Notion",
    kind: "mcp",
    transport: "remote",
    endpoint: "https://mcp.notion.com/mcp",
    auth: { kind: "oauth2" }
  },
  {
    slug: "stripe",
    name: "Stripe",
    kind: "mcp",
    transport: "remote",
    endpoint: "https://mcp.stripe.com",
    auth: { kind: "oauth2" }
  },
  {
    slug: "supabase",
    name: "Supabase",
    kind: "mcp",
    transport: "remote",
    endpoint: "https://mcp.supabase.com/mcp",
    auth: { kind: "oauth2" }
  },
  {
    slug: "vercel",
    name: "Vercel",
    kind: "mcp",
    transport: "remote",
    endpoint: "https://mcp.vercel.com",
    auth: { kind: "oauth2" }
  },
  {
    slug: "vercel-api", name: "Vercel", legacy: true, kind: "openapi",
    spec: { kind: "blob", value: VERCEL_SPEC },
    baseUrl: "https://api.vercel.com", displayDomain: "vercel.com",
    auth: { kind: "apikey", label: "Vercel access token", header: "Authorization", prefix: "Bearer " }
  },
  { slug: "sentry", name: "Sentry", kind: "mcp", transport: "remote", endpoint: "https://mcp.sentry.dev/mcp", auth: { kind: "oauth2" } },
  {
    slug: "trigger-dev", name: "Trigger.dev", kind: "mcp", transport: "stdio",
    command: "npx", args: ["-y", "trigger.dev@4.5.15", "mcp"], envVars: ["TRIGGER_ACCESS_TOKEN"],
    staticEnv: { TRIGGER_TELEMETRY_DISABLED: "1" },
    auth: { kind: "apikey", label: "personal access token", header: "", prefix: "", field: "TRIGGER_ACCESS_TOKEN" }
  },
  langfuseRegistration("eu"),
  { slug: "composio", name: "Composio", kind: "mcp", transport: "remote", endpoint: "https://connect.composio.dev/mcp", auth: { kind: "oauth2" } },
  {
    slug: "hubspot", name: "HubSpot", kind: "mcp", transport: "remote", endpoint: "https://mcp.hubspot.com",
    auth: { kind: "oauth2", manualClient: { tokenEndpointAuthMethod: "body" } }
  },
  { slug: "apify", name: "Apify", kind: "mcp", transport: "remote", endpoint: "https://mcp.apify.com", auth: { kind: "oauth2" } },
  { slug: "firecrawl", name: "Firecrawl", kind: "mcp", transport: "remote", endpoint: "https://mcp.firecrawl.dev/v2/mcp-oauth", auth: { kind: "oauth2" } },
  // Tavily's MCP token grants authorize tool access without an OIDC identity token.
  // Request refresh access explicitly rather than inheriting its advertised openid scope.
  { slug: "tavily", name: "Tavily", kind: "mcp", transport: "remote", endpoint: "https://mcp.tavily.com/mcp", auth: { kind: "oauth2", scopes: ["offline_access"] } },
  {
    slug: "apollo", name: "Apollo", kind: "openapi",
    spec: { kind: "url", url: "https://docs.apollo.io/openapi/apollo-rest-api.json" },
    baseUrl: "https://api.apollo.io/api/v1", displayDomain: "apollo.io",
    auth: { kind: "apikey", label: "API key", header: "x-api-key", prefix: "" }
  },
  {
    slug: "instantly", name: "Instantly", kind: "openapi",
    spec: { kind: "url", url: "https://raw.githubusercontent.com/Instantly-ai/instantly-starter-kit/main/spec/openapi.yaml" },
    displayDomain: "instantly.ai",
    auth: { kind: "apikey", label: "API key", header: "Authorization", prefix: "Bearer " }
  },
  {
    // Late is now Zernio. Keep the stable marketplace slug while using the
    // provider's current name, host and a useful bounded part of its API.
    slug: "late", name: "Zernio", kind: "openapi", spec: { kind: "blob", value: ZERNIO_SPEC },
    baseUrl: "https://zernio.com/api", displayDomain: "zernio.com",
    auth: { kind: "apikey", label: "API key", header: "Authorization", prefix: "Bearer " }
  }
];

/** The registration for one slug, or null for a service that is not ours to register. */
export function officialRegistration(slug: string): OfficialRegistration | null {
  return OFFICIAL_REGISTRATIONS.find((official) => official.slug === slug) ?? null;
}

/** Pin manual X setup to its reviewed definition before saving an app secret. */
export function isOfficialXOAuthConfig(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Record<string, unknown>;
  const expected = officialRegistration("x")!;
  if (expected.kind !== "mcp" || expected.transport !== "remote" || expected.auth.kind !== "oauth2") return false;
  if (config.endpoint !== expected.endpoint) return false;
  if (config.transport != null && config.transport !== "remote") return false;
  for (const key of ["headers", "queryParams"]) {
    if (config[key] != null && (typeof config[key] !== "object" || Array.isArray(config[key]) || Object.keys(config[key] as object).length)) return false;
  }
  const templates = config.authenticationTemplate;
  if (!Array.isArray(templates) || templates.length !== 1) return false;
  const template = templates[0];
  const descriptor = expected.auth.descriptor!;
  return template?.kind === "oauth2" && template.slug === descriptor.slug
    // MCP stores only the method slug and scopes. Public descriptors may expose
    // the MCP endpoint as a discovery hint; we still use our pinned URLs below.
    && (template.authorizationUrl == null || template.authorizationUrl === descriptor.authorizationUrl)
    && (template.tokenUrl == null || template.tokenUrl === descriptor.tokenUrl)
    && template.resource == null && (template.discoveryUrl == null || template.discoveryUrl === expected.endpoint)
    && Array.isArray(template.scopes) && template.scopes.length === descriptor.scopes.length
    && descriptor.scopes.every(scope => template.scopes.includes(scope));
}

/**
 * The arguments the executor's own register-an-MCP-server call takes for one
 * official service. An OAuth service is registered with the provider's own
 * sign-in as its one way in; a keyed service with the one header its key
 * travels in, filled by the single value puffle's own form asks for.
 */
export function registrationArguments(official: OfficialRegistration, options: { delegated?: boolean } = {}): Record<string, unknown> {
  if (options.delegated && official.slug === "github") {
    const base = registrationArguments(official);
    // A fresh delegated definition needs the existing installation-renewal
    // adapter at creation time. Adding it later would replace a saved definition
    // and require an operator. Retain the legacy key template as well.
    return { ...base, headers: { "X-MCP-Toolsets": "default,actions" },
      authenticationTemplate: [...base.authenticationTemplate as unknown[], { slug: "puffle-github-installation", kind: "oauth2", scopes: [] }] };
  }
  const authenticationTemplate = official.auth.kind === "oauth2"
    // v2 discovery metadata is not part of v1's strict addSpec contract.
    ? [{ kind: "oauth2", ...Object.fromEntries(Object.entries(official.auth.descriptor ?? {}).filter(([key]) => key !== "discoveryUrl")) }]
    : official.auth.kind === "basic"
      ? [{
          slug: "basic-auth",
          type: "apiKey",
          label: "Langfuse keys",
          headers: { Authorization: ["Basic ", { type: "variable", name: "value" }] }
        }]
      : official.kind === "mcp" && official.transport === "stdio"
        ? undefined
        : [{
            slug: "api-key",
            type: "apiKey",
            label: official.auth.label,
            headers: {
              ...Object.fromEntries(
                Object.entries(official.auth.staticHeaders ?? {}).map(([header, value]) => [header, [value]])
              ),
              [official.auth.header]: [official.auth.prefix, { type: "variable", name: official.auth.field ?? "value" }]
            }
          }];
  if (official.kind === "mcp") {
    if (official.transport === "stdio") {
      return {
        transport: "stdio", slug: official.slug, name: official.name, command: official.command,
        args: official.args, envVars: official.envVars, ...(official.staticEnv === undefined ? {} : { staticEnv: official.staticEnv })
      };
    }
    return {
      transport: "remote",
      slug: official.slug,
      name: official.name,
      endpoint: official.endpoint,
      ...(authenticationTemplate === undefined ? {} : { authenticationTemplate })
    };
  }
  return {
    slug: official.slug,
    name: official.name,
    spec: official.spec,
    ...(official.baseUrl === undefined ? {} : { baseUrl: official.baseUrl }),
    // displayDomain is catalog metadata, not an Executor addSpec argument.
    // Its strict input schema rejects it before the token form can open.
    ...(authenticationTemplate === undefined ? {} : { authenticationTemplate })
  };
}

const DEFAULT_GITHUB_CONNECTOR = "github/puffle-github-connector";
const DEFAULT_GITHUB_APP_SLUG = "puffle-github-connector";
const GITHUB_STATE_TTL_MS = 10 * 60 * 1000;
const GITHUB_INSTALLATION_ID = /^[A-Za-z0-9_-]{1,160}$/u;
const GITHUB_CONNECTION_STATE = /^[A-Za-z0-9_-]{43}$/u;

interface InstallationRow {
  installation_id: string;
  connection_owner: "org" | "user";
  clerk_user_id: string | null;
  account_label: string | null;
  repository_count: number | null;
  management_url: string | null;
  status: "pending" | "connected";
}

export interface GitHubInstallation {
  installationId: string;
  owner: "org" | "user";
  clerkUserId: string | null;
  accountLabel: string | null;
  repositoryCount: number | null;
  managementUrl: string | null;
  status: "pending" | "connected";
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: number;
  accountLabel: string | null;
}

export interface GitHubInstallationDetails {
  accountLabel: string | null;
  repositoryCount: number;
  managementUrl: string | null;
}

export interface GitHubConnectionAccount extends GitHubInstallationDetails {
  installationId: string;
  owner: "org" | "user";
  member: string | null;
}

/** The verified Puffle audience selected before GitHub opens its install page. */
export type GitHubConnectionAudience =
  | { owner: "org"; clerkUserId: string }
  | { owner: "user"; clerkUserId: string };

/** Legacy workspace rows predate creator tracking, so their creator is unknown. */
type StoredGitHubConnectionAudience =
  | GitHubConnectionAudience
  | { owner: "org"; clerkUserId: null };

export type GitHubConnectionIntent = GitHubConnectionAudience & {
  expectedInstallationId: string | null;
  bindingId?: string;
};

function storedGitHubAudience(installation: GitHubInstallation): StoredGitHubConnectionAudience {
  if (installation.owner === "org") {
    return { owner: "org", clerkUserId: installation.clerkUserId };
  }
  if (installation.clerkUserId === null || installation.clerkUserId.length === 0) {
    throw new Error("personal GitHub installation has no member owner");
  }
  return { owner: "user", clerkUserId: installation.clerkUserId };
}

export interface GitHubConnectionSummary {
  isolation?: "executor";
  accounts: GitHubConnectionAccount[];
  repositoryCount: number;
}

export class GitHubInstallationUnavailableError extends Error {}

/**
 * Vercel Connect returns a 422 third-party error when GitHub says an App
 * installation no longer exists. That is a permanent revocation, not a
 * temporary Connect failure, so the durable installation must not keep the
 * removed account visible or recreate its Executor connection.
 */
export function githubInstallationUnavailable(cause: unknown): boolean {
  if (cause instanceof GitHubInstallationUnavailableError) return true;
  if (typeof cause !== "object" || cause === null) return false;
  const error = cause as {
    code?: unknown;
    name?: unknown;
    vendor?: { status?: unknown };
  };
  const connectError = cause instanceof ConnectError || error.name === "ConnectError";
  return connectError
    && error.code === "third_party_error"
    && error.vendor?.status === 404;
}

function githubConnector(env: NodeJS.ProcessEnv = process.env): string {
  return env.PUFFLE_GITHUB_CONNECTOR?.trim() || DEFAULT_GITHUB_CONNECTOR;
}

export function githubAppSlug(env: NodeJS.ProcessEnv = process.env): string {
  return env.PUFFLE_GITHUB_APP_SLUG?.trim() || DEFAULT_GITHUB_APP_SLUG;
}

/** The GitHub App installation page carrying one opaque, single-use state. */
export function githubInstallUrl(state: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!GITHUB_CONNECTION_STATE.test(state)) throw new Error("invalid GitHub connection state");
  const url = new URL(`https://github.com/apps/${encodeURIComponent(githubAppSlug(env))}/installations/new`);
  url.searchParams.set("state", state);
  return url.toString();
}

function githubConnectionStateHash(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

/** Create an opaque state bound to this verified workspace and Clerk user. */
export async function createGitHubConnectionState(
  orgId: string,
  clerkUserId: string,
  audience: GitHubConnectionAudience = { owner: "org", clerkUserId },
  expectedInstallationId: string | null = null,
  bindingId?: string
): Promise<string> {
  if (expectedInstallationId !== null && !validGitHubInstallationId(expectedInstallationId)) {
    throw new Error("invalid expected GitHub installation id");
  }
  const state = randomBytes(32).toString("base64url");
  await query("DELETE FROM github_connection_states WHERE org_id=$1 AND expires_at <= now()", [orgId]);
  await query(
    `INSERT INTO github_connection_states
       (org_id, state_hash, clerk_user_id, connection_owner, expected_installation_id, expires_at, binding_id)
     VALUES ($1,$2,$3,$4,$5,to_timestamp($6 / 1000.0),$7)`,
    [
      orgId,
      githubConnectionStateHash(state),
      clerkUserId,
      audience.owner,
      expectedInstallationId,
      Date.now() + GITHUB_STATE_TTL_MS,
      bindingId ?? null
    ]
  );
  return state;
}

/** Consume a fresh state once, for the same verified workspace and Clerk user. */
/** The preliminary user-authorization hop may read the intent. Only the final
 * installation callback consumes it, preserving one browser-flow correlation. */
export async function readGitHubConnectionState(
  orgId: string, clerkUserId: string, state: string | null
): Promise<GitHubConnectionIntent | null> {
  if (state === null || !GITHUB_CONNECTION_STATE.test(state)) return null;
  const rows = await query<{ connection_owner: "org" | "user"; expected_installation_id: string | null; binding_id: string | null }>(
    `SELECT connection_owner, expected_installation_id, binding_id FROM github_connection_states
     WHERE org_id=$1 AND state_hash=$2 AND clerk_user_id=$3 AND expires_at > now()`,
    [orgId, githubConnectionStateHash(state), clerkUserId]
  );
  const value = rows[0];
  return value ? { owner: value.connection_owner, clerkUserId, expectedInstallationId: value.expected_installation_id,
    ...(value.binding_id ? { bindingId: value.binding_id } : {}) } : null;
}

export async function consumeGitHubConnectionState(
  orgId: string,
  clerkUserId: string,
  state: string | null
): Promise<GitHubConnectionIntent | null> {
  if (state === null || !GITHUB_CONNECTION_STATE.test(state)) return null;
  const rows = await query<{ connection_owner: "org" | "user"; expected_installation_id: string | null; binding_id: string | null }>(
    `DELETE FROM github_connection_states
      WHERE org_id=$1 AND state_hash=$2 AND clerk_user_id=$3 AND expires_at > now()
      RETURNING connection_owner, expected_installation_id, binding_id`,
    [orgId, githubConnectionStateHash(state), clerkUserId]
  );
  const owner = rows[0]?.connection_owner;
  const expectedInstallationId = rows[0]?.expected_installation_id ?? null;
  return owner === "org" || owner === "user"
    ? { owner, clerkUserId, expectedInstallationId, ...(rows[0]?.binding_id ? { bindingId: rows[0].binding_id } : {}) }
    : null;
}

/** The callback Vercel Connect uses after authorizing the signed-in GitHub user. */
export function githubAuthorizationCallbackUrl(
  explicitOrigin?: string,
  env: NodeJS.ProcessEnv = process.env,
  audience: { owner: "org" | "user"; clerkUserId?: string } = { owner: "org" },
  expectedInstallationId: string | null = null
): string | null {
  const configured = explicitOrigin?.trim() || env.PUFFLE_PUBLIC_URL?.trim();
  const vercel = env.VERCEL_URL?.trim();
  const origin = configured
    ?? (vercel ? `https://${vercel}` : env.NODE_ENV === "production" ? null : "http://localhost:3000");
  if (origin === null) return null;
  try {
    const callback = new URL("/api/connections/github/authorized", new URL(origin).origin);
    // Connect returns here before the GitHub App installation. Keep a personal
    // choice across that detour. Workspace is the historical default, so old
    // registered callback URLs remain valid without a query parameter.
    if (audience.owner === "user") callback.searchParams.set("scope", "personal");
    if (expectedInstallationId !== null) {
      if (!validGitHubInstallationId(expectedInstallationId)) return null;
      callback.searchParams.set("installation", expectedInstallationId);
    }
    return callback.toString();
  } catch {
    return null;
  }
}

async function githubUserToken(clerkUserId: string): Promise<string> {
  const response = await getTokenResponse(
    githubConnector(),
    { subject: { type: "user", id: clerkUserId } },
    { forceRefresh: true }
  );
  return response.token;
}

/**
 * Connect can reconstruct errors across its request boundary. In that case the
 * error keeps its public code but no longer shares this process's prototype.
 */
function connectorInstallationRequired(cause: unknown): boolean {
  if (cause instanceof ConnectorInstallationRequiredError) return true;
  if (typeof cause !== "object" || cause === null) return false;
  const error = cause as { code?: unknown; name?: unknown };
  return error.code === "client_installation_required"
    || error.code === "connector_installation_required"
    || error.name === "ConnectorInstallationRequiredError";
}

/** Authorize the user, then offer their existing installations or a new install. */
export async function githubConnectionUrl(
  orgId: string,
  clerkUserId: string,
  authorizationCallbackUrl: string,
  audience: GitHubConnectionAudience = { owner: "org", clerkUserId },
  expectedInstallationId: string | null = null,
  bindingId?: string,
  onState?: (state: string) => void
): Promise<string> {
  const state = await createGitHubConnectionState(orgId, clerkUserId, audience, expectedInstallationId, bindingId);
  onState?.(state);
  const callback = new URL(authorizationCallbackUrl);
  callback.searchParams.set("puffle_state", state);
  authorizationCallbackUrl = callback.toString();
  try {
    await githubUserToken(clerkUserId);
  } catch (cause) {
    if (connectorInstallationRequired(cause)) {
      // A newly created Connect GitHub connector has no installation yet. Its
      // user-token probe can report that fact before it reports user consent.
      // Continue to GitHub's installation page without relying on Connect's
      // feature-gated experimental installation endpoint.
      return githubInstallUrl(state);
    } else if (!(cause instanceof UserAuthorizationRequiredError) && !(cause instanceof NoValidTokenError)) {
      throw cause;
    } else {
      const authorization = await startAuthorization(
        githubConnector(),
        { subject: { type: "user", id: clerkUserId } },
        { callbackUrl: authorizationCallbackUrl }
      );
      return authorization.url;
    }
  }
  return authorizationCallbackUrl;
}

/** Existing installations of this App available to the verified GitHub user. */
export async function githubUserInstallations(clerkUserId: string): Promise<Array<{ installationId: string; accountLabel: string }>> {
  const token = await githubUserToken(clerkUserId);
  const accounts: Array<{ installationId: string; accountLabel: string }> = [];
  const signal = AbortSignal.timeout(15_000);
  for (let page = 1; page <= 10; page++) {
    const response = await fetch(`https://api.github.com/user/installations?per_page=100&page=${page}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "puffle-github-connector"
      },
      signal
    });
    if (!response.ok) throw new Error("GitHub accounts could not be loaded.");
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("installations" in body) || !Array.isArray(body.installations)) {
      throw new Error("GitHub accounts could not be loaded.");
    }
    for (const value of body.installations) {
      if (typeof value !== "object" || value === null || value.app_slug !== githubAppSlug() || value.suspended_at
        || !Number.isSafeInteger(value.id) || value.id <= 0 || typeof value.account?.login !== "string" || !value.account.login.trim()) continue;
      accounts.push({ installationId: String(value.id), accountLabel: value.account.login.trim().slice(0, 256) });
    }
    if (body.installations.length < 100) return accounts;
  }
  throw new Error("GitHub accounts could not be loaded. Too many installations were returned.");
}

/** Prove the signed-in GitHub user can access this exact App installation. */
export async function githubInstallationAvailableToUser(
  installationId: string,
  clerkUserId: string
): Promise<boolean> {
  if (!validGitHubInstallationId(installationId)) return false;
  const token = await githubUserToken(clerkUserId);
  const response = await fetch(
    `https://api.github.com/user/installations/${encodeURIComponent(installationId)}/repositories?per_page=1`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "puffle-github-connector"
      },
      signal: AbortSignal.timeout(15_000)
    }
  );
  return response.ok;
}

export function validGitHubInstallationId(value: string | null): value is string {
  return value !== null && GITHUB_INSTALLATION_ID.test(value);
}

export async function githubInstallations(orgId: string): Promise<GitHubInstallation[]> {
  const rows = await query<InstallationRow>(
    `SELECT installation_id, connection_owner, clerk_user_id, account_label, repository_count, management_url, status
       FROM github_app_installations
      WHERE org_id=$1
      ORDER BY connected_at, installation_id`,
    [orgId]
  );
  return rows.map((row) => ({
    installationId: row.installation_id,
    owner: row.connection_owner,
    clerkUserId: row.clerk_user_id,
    accountLabel: row.account_label,
    repositoryCount: row.repository_count,
    managementUrl: row.management_url,
    status: row.status
  }));
}

export async function githubInstallation(orgId: string): Promise<GitHubInstallation | null> {
  return (await githubInstallations(orgId))[0] ?? null;
}

/** Whether this saved GitHub installation belongs in the caller's audience. */
export function githubInstallationVisibleTo(
  installation: Pick<GitHubInstallation, "owner" | "clerkUserId">,
  member: string | null
): boolean {
  if (installation.owner === "org") return true;
  return mayUseConnectionScope(
    installation.owner,
    installation.clerkUserId === null ? null : connectionMemberId(installation.clerkUserId),
    member
  );
}

export async function saveGitHubInstallation(
  orgId: string,
  installationId: string,
  details: GitHubInstallationDetails,
  status: "pending" | "connected" = "connected",
  audience: StoredGitHubConnectionAudience
): Promise<void> {
  if (!validGitHubInstallationId(installationId)) throw new Error("invalid GitHub installation id");
  const label = details.accountLabel?.trim().slice(0, 256) || null;
  const count = Math.max(0, Math.floor(details.repositoryCount));
  const managementUrl = safeGitHubManagementUrl(details.managementUrl);
  await query(
    `INSERT INTO github_app_installations
       (org_id, installation_id, connection_owner, clerk_user_id, account_label, repository_count, management_url, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (org_id, installation_id) DO UPDATE
       SET connection_owner=EXCLUDED.connection_owner,
           clerk_user_id=EXCLUDED.clerk_user_id,
           account_label=EXCLUDED.account_label,
           repository_count=EXCLUDED.repository_count,
           management_url=EXCLUDED.management_url,
           status=EXCLUDED.status,
           updated_at=now()`,
    [orgId, installationId, audience.owner, audience.clerkUserId, label, count, managementUrl, status]
  );
}

export async function deleteGitHubInstallation(orgId: string, installationId: string): Promise<boolean> {
  const rows = await query<{ org_id: string }>(
    "DELETE FROM github_app_installations WHERE org_id=$1 AND installation_id=$2 RETURNING org_id",
    [orgId, installationId]
  );
  return rows.length > 0;
}

/** Read the owner and exact private repository grant from GitHub itself. */
export async function githubInstallationDetails(
  installationId: string,
  token: string
): Promise<GitHubInstallationDetails> {
  if (!validGitHubInstallationId(installationId)) throw new Error("invalid GitHub installation id");
  const response = await fetch("https://api.github.com/installation/repositories?per_page=1", {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "puffle-github-connector"
    },
    signal: AbortSignal.timeout(15_000)
  });
  if (response.status === 401 || response.status === 404) {
    throw new GitHubInstallationUnavailableError("GitHub App installation is no longer available.");
  }
  if (!response.ok) throw new Error("GitHub refused the installation repository check.");
  const body = (await response.json()) as {
    total_count?: unknown;
    repositories?: Array<{ owner?: { login?: unknown; type?: unknown } }>;
  };
  const repositoryCount = typeof body.total_count === "number" && Number.isFinite(body.total_count)
    ? Math.max(0, Math.floor(body.total_count))
    : 0;
  const owner = body.repositories?.[0]?.owner;
  const accountLabel = typeof owner?.login === "string" ? owner.login.trim().slice(0, 256) || null : null;
  const managementUrl = accountLabel === null
    ? null
    : owner?.type === "Organization"
      ? `https://github.com/organizations/${encodeURIComponent(accountLabel)}/settings/installations/${encodeURIComponent(installationId)}`
      : `https://github.com/settings/installations/${encodeURIComponent(installationId)}`;
  return { accountLabel, repositoryCount, managementUrl };
}

/** The safe account information the Plugins page may show. */
export async function githubConnectionSummary(orgId: string, member: string | null = null): Promise<GitHubConnectionSummary | null> {
  const installations = (await githubInstallations(orgId))
    .filter((installation) => githubInstallationVisibleTo(installation, member));
  const accounts: GitHubConnectionAccount[] = [];
  for (const installation of installations) {
    try {
      const token = await githubInstallationToken(installation.installationId, { forceRefresh: true });
      const details = await githubInstallationDetails(installation.installationId, token.token);
      const completed = {
        accountLabel: details.accountLabel ?? token.accountLabel ?? installation.accountLabel,
        repositoryCount: details.repositoryCount,
        managementUrl: details.managementUrl
      };
      await saveGitHubInstallation(
        orgId,
        installation.installationId,
        completed,
        installation.status,
        storedGitHubAudience(installation)
      );
      if (installation.status === "connected") {
        accounts.push({
          installationId: installation.installationId,
          owner: installation.owner,
          member: installation.owner === "org" ? null : installation.clerkUserId,
          ...completed
        });
      }
    } catch (cause) {
      if (
        cause instanceof NoValidTokenError ||
        cause instanceof UserAuthorizationRequiredError ||
        githubInstallationUnavailable(cause)
      ) {
        await deleteGitHubInstallation(orgId, installation.installationId);
        continue;
      }
      if (
        installation.status === "connected" && installation.repositoryCount !== null
      ) {
        accounts.push({
          installationId: installation.installationId,
          owner: installation.owner,
          member: installation.owner === "org" ? null : installation.clerkUserId,
          accountLabel: installation.accountLabel,
          repositoryCount: installation.repositoryCount,
          managementUrl: installation.managementUrl
        });
        continue;
      }
      if (installation.status === "pending") continue;
      throw cause;
    }
  }
  return accounts.length === 0
    ? null
    : { accounts, repositoryCount: accounts.reduce((total, account) => total + account.repositoryCount, 0) };
}

function safeGitHubManagementUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com" ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Ask Vercel Connect for this installation's short-lived token. The token is
 * returned only to trusted server code and is never written to Puffle's stores.
 */
export async function githubInstallationToken(
  installationId: string,
  options: { forceRefresh?: boolean; repository?: { owner: string; name: string } } = {}
): Promise<GitHubInstallationToken> {
  if (!validGitHubInstallationId(installationId)) throw new Error("invalid GitHub installation id");
  const connector = githubConnector();
  const connectOptions = options.forceRefresh === true ? { forceRefresh: true } : undefined;
  let response: ConnectTokenResponse;
  let usedDefaultInstallation = false;
  try {
    response = await getTokenResponse(
      connector,
      {
        subject: { type: "app" },
        installationId,
        ...(options.repository === undefined ? {} : {
          authorizationDetails: [{ type: "github_app_installation" as const, org: options.repository.owner, repositories: [options.repository.name] }]
        })
      },
      connectOptions
    );
  } catch (cause) {
    // GitHub installation ids come from GitHub's setup callback. Older Connect
    // GitHub connectors can reject that selector with a 5xx even when their
    // single default installation is healthy. Try that documented default only
    // for this connector failure, then verify its returned id below.
    if (!(cause instanceof ConnectError) || cause.status === undefined || cause.status < 500) throw cause;
    response = await getTokenResponse(connector, { subject: { type: "app" } }, connectOptions);
    usedDefaultInstallation = true;
  }
  if (
    (response.installationId !== undefined && response.installationId !== installationId) ||
    (usedDefaultInstallation && response.installationId !== installationId)
  ) {
    throw new Error("Vercel Connect returned a different GitHub installation.");
  }
  return {
    token: response.token,
    expiresAt: response.expiresAt,
    accountLabel: response.name?.trim().slice(0, 256) || null
  };
}
