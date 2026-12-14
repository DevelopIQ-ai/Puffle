import { randomUUID } from "node:crypto";
import { DELETE, GET, POST, defineChannel } from "eve/channels";
import type { RouteHandlerArgs } from "eve/channels";
import { createUnauthorizedResponse, ForbiddenError, routeAuth, withAuthChallenges } from "eve/channels/auth";
import type { AuthFn } from "eve/channels/auth";
import type { SessionAuthContext, SessionContext } from "eve/context";
import { assertPreviewOrganization, TERMINAL_TURN_PROJECTION_VERSION, terminalTranscriptTurnStartIndex } from "@puffle/memory";
import { chatOriginAuthAttributes, chatOriginFromAuth } from "../lib/chat-origin.ts";
import { registerConsoleChatTurn } from "../lib/console-chat-registration.ts";
import { consoleChatEvents } from "../lib/console-chat-events.ts";
import { reportSessionChatRunStatus } from "../lib/console-run-status.ts";
import { consoleEnvironment, getConsoleChatSummary, listChats, recordChatMessage } from "../lib/console-store.ts";
import { withoutOpenUiBlocks } from "../lib/openui-reply.ts";
import { loadChatArtifact } from "../lib/chat-artifacts.ts";
import { loadChatImage } from "../lib/chat-images.ts";
import { executorConnectionState } from "../lib/executor.ts";
import { usablePluginConnection } from "../lib/plugin-connection-usability.ts";
import { selectWorkspaceModel, workspaceModelsView } from "../tools/workspace.ts";
import { MCP_PROTECTED_RESOURCE_METADATA_PATH, MCP_ROUTE, MCP_SCOPE, mcpAccessIdentity, mcpIssuer } from "../lib/mcp-oauth.ts";
import { handleMcpPost } from "../lib/mcp-server.ts";
import { mcpChatSession } from "../lib/mcp-native-session.ts";
import { memberOrgContext, requireOrgCaller, withOrgScope } from "../lib/org.ts";
import { clerkOrganizationAttributesForAdmission, clerkUserAttributes } from "../lib/support-access";

/**
 * Puffle as an MCP server. Another assistant connects with a Puffle MCP
 * access token from the console's OAuth flow and acts as the approving person
 * in the workspace they approved, with the same identity a console turn has.
 * Its chats are ordinary Puffle chats: they appear in the console, and the
 * tools in lib/mcp-server.ts start, continue, read and answer them.
 */
const mcpAuth: AuthFn<Request> = withAuthChallenges(
  async (request) => {
    const identity = await mcpAccessIdentity(request.headers.get("authorization"));
    if (identity === null) return null;
    if (!identity.orgId) throw new ForbiddenError({ code: "no_organization", message: "this account is in no organization yet" });
    try {
      assertPreviewOrganization(identity.clerkOrganizationId, process.env);
    } catch {
      throw new ForbiddenError({ code: "preview_access_denied", message: "this caller cannot use this preview" });
    }
    return {
      attributes: {
        orgId: identity.orgId,
        clerkUserId: identity.userId,
        clerkOrganizationId: identity.clerkOrganizationId,
        clerkOrganizationRole: identity.clerkOrganizationRole,
        clerkOrganizationPermissions: identity.clerkOrganizationPermissions,
        ...(identity.clerkOrganizationSlug === null ? {} : { clerkOrganizationSlug: identity.clerkOrganizationSlug }),
        ...(identity.clientName === undefined ? {} : { mcpClientName: identity.clientName }),
        ...(identity.clientSite === undefined ? {} : { mcpClientSite: identity.clientSite }),
        ...await clerkUserAttributes(identity.userId),
        ...clerkOrganizationAttributesForAdmission(identity.clerkOrganizationId)
      },
      authenticator: "clerk",
      principalId: `clerk:${identity.userId}`,
      principalType: "user"
    };
  },
  [{ scheme: "Bearer" }]
);

/** Points an unauthenticated client at the metadata that starts sign-in (RFC 9728). */
function withResourceChallenge(response: Response): Response {
  if (response.status !== 401) return response;
  const headers = new Headers(response.headers);
  const challenge = createUnauthorizedResponse({ challenges: [{ scheme: "Bearer", parameters: {
    resource_metadata: `${mcpIssuer()}${MCP_PROTECTED_RESOURCE_METADATA_PATH}`, scope: MCP_SCOPE
  } }] }).headers.get("www-authenticate")!;
  const metadata = challenge.replace(/^Bearer\s+/i, "");
  const existing = headers.get("www-authenticate")?.trim() ?? "";
  headers.set("www-authenticate", /^bearer\b/i.test(existing)
    ? existing.length > "Bearer".length ? `${existing}, ${metadata}` : `Bearer ${metadata}`
    : `Bearer ${metadata}`);
  return new Response(response.body, { status: 401, statusText: response.statusText, headers });
}

function firstTurnAuth(caller: SessionAuthContext, message: string): SessionAuthContext {
  const app = caller.attributes.mcpClientName;
  const site = caller.attributes.mcpClientSite;
  return {
    ...caller,
    attributes: {
      ...caller.attributes,
      ...chatOriginAuthAttributes({
        channel: "mcp",
        label: typeof app === "string" ? app : null,
        site: typeof site === "string" ? site : null,
        title: message.replace(/\s+/g, " ").trim().slice(0, 80)
      })
    }
  };
}

async function serve(request: Request, args: RouteHandlerArgs): Promise<Response> {
  const caller = await routeAuth(request, mcpAuth);
  if (caller instanceof Response) return withResourceChallenge(caller);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const orgId = String(caller.attributes.orgId);
  const userId = String(caller.attributes.clerkUserId);
  const issuer = mcpIssuer();
  const inWorkspace = <T>(work: () => Promise<T>) => withOrgScope(memberOrgContext(orgId, userId), work);
  return await handleMcpPost(request, {
    auth: caller,
    origin: new URL(issuer).origin,
    chatUrl: (id) => `${issuer}/chats/${encodeURIComponent(id)}`,
    // The address only has to be new: it is scoped to this caller and never reused.
    // Eve accepts the first message as a delivery; the chat is the session that delivery names.
    startChat: async (message) => mcpChatSession(args.attachSession(
      (await args.from(`mcp:${orgId}:${userId}:${randomUUID()}`).send(message, { auth: firstTurnAuth(caller, message) })).sessionId)),
    // Saved turns record where each began, so a read folds the recent turns, not the whole chat.
    attach: (id) => mcpChatSession(args.attachSession(id), {
      historyStart: (turnsBack) => inWorkspace(() => terminalTranscriptTurnStartIndex({ orgId, environment: consoleEnvironment(),
        sourceSessionId: id, projectionVersion: TERMINAL_TURN_PROJECTION_VERSION, turnsBack }))
    }),
    noteMessage: (id, message) => inWorkspace(() => recordChatMessage(orgId, id, message.trim(), false)),
    ownChat: (id) => inWorkspace(async () => {
      const chat = await getConsoleChatSummary(orgId, id);
      return chat !== null && chat.ownerId === userId ? chat : null;
    }),
    listChats: ({ search, limit }) => inWorkspace(() => listChats(orgId, { search, limit, principalId: userId })),
    // The verified MCP caller carries the Clerk organization that membership checks need.
    models: () => withOrgScope({ session: { auth: { current: caller } } }, (member) => workspaceModelsView(member)),
    selectModel: (model) => withOrgScope({ session: { auth: { current: caller } } }, (member) => selectWorkspaceModel(member, model)),
    connectedAccounts: async () => {
      const { inventory } = await executorConnectionState({ session: { auth: { current: caller } } }, { summary: true });
      return inventory.status !== "ready" ? [] : inventory.integrations.flatMap((integration) => integration.connections
        .filter((connection) => usablePluginConnection(integration, connection) && (connection.owner === "org" || connection.owner === "user"))
        .map((connection) => ({ service: integration.slug, scope: connection.owner === "org" ? "workspace" as const : "personal" as const, accountId: `${connection.owner}.${connection.name}` })));
    },
    readFile: (chatId, turnId, callId) => inWorkspace(async () => {
      const identity = { orgId, environment: consoleEnvironment(), sourceSessionId: chatId, turnId, callId };
      const image = await loadChatImage(identity).catch(() => null);
      if (image !== null) return { bytes: image.bytes, mediaType: image.mediaType };
      const artifact = await loadChatArtifact(identity).catch(() => null);
      return artifact === null ? null : { bytes: artifact.body, mediaType: artifact.mediaType, filename: artifact.filename };
    })
  });
}

/** The console's browser writes a chat's preview and search text when it replays one; an MCP chat may never be opened there. */
function recordMessage(ctx: SessionContext, message: unknown, reply: boolean): void {
  const text = typeof message === "string" ? (reply ? withoutOpenUiBlocks(message) : message).trim() : "";
  if (text.length === 0 || !ctx.session.id) return;
  const { orgId } = requireOrgCaller(ctx);
  // Queued behind the turn's registration, so the chat's row exists before the write.
  reportSessionChatRunStatus(ctx.session.id, () => withOrgScope(ctx, () => recordChatMessage(orgId, ctx.session.id, text, reply)));
}

export default defineChannel({
  routes: [GET(MCP_ROUTE, serve), POST(MCP_ROUTE, serve), DELETE(MCP_ROUTE, serve)],
  events: {
    ...consoleChatEvents(async (ctx, sequence) => {
      const origin = chatOriginFromAuth(ctx.session.auth.initiator ?? ctx.session.auth.current) ?? { channel: "mcp", label: null };
      await registerConsoleChatTurn(ctx, sequence, origin);
    }),
    "content.completed": (event, ctx) => {
      if (event.data.kind === "text") recordMessage(ctx, event.data.value, true);
    }
  }
});
