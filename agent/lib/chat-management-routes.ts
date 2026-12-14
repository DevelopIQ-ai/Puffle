import { getTenant, withTenantDatabase } from "@puffle/memory";
import { POST, type RouteDefinition, type RouteHandlerArgs } from "eve/channels";
import { assertPreviewTenant } from "./org.ts";
import { currentGoalDispatchMembership } from "./runtime-auth.ts";
import { chatDispatchGrant, claimChatRequest, chatRequestMessage, chatRequestResult, getChatRequest, ownedWebChat, recordChatDispatch } from "./chat-management.ts";

const defaults = {
  authenticate: chatDispatchGrant, getTenant, withTenantDatabase,
  getRequest: getChatRequest, claim: claimChatRequest, record: recordChatDispatch,
  ownedChat: ownedWebChat, membership: currentGoalDispatchMembership, assertPreviewTenant
};

export type ChatManagementRouteDependencies = typeof defaults;

export async function dispatchChatRequest(
  request: Request,
  args: Pick<RouteHandlerArgs, "attachSession" | "params">,
  dependencies: ChatManagementRouteDependencies = defaults
): Promise<Response> {
  const grant = dependencies.authenticate(request);
  if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { orgId } = grant;
  const requestId = args.params.id;
  if (typeof requestId !== "string" || requestId !== grant.requestId || !/^[a-f0-9]{64}$/u.test(requestId)) return Response.json({ error: "not_found" }, { status: 404 });
  dependencies.assertPreviewTenant(orgId);
  const tenant = await dependencies.getTenant(orgId);
  if (!tenant) return Response.json({ error: "not_found" }, { status: 404 });
  return dependencies.withTenantDatabase(tenant.postgresUrl, async () => {
    const row = await dependencies.getRequest(orgId, requestId);
    if (!row) return Response.json({ error: "not_found" }, { status: 404 });
    const [source, target, membership] = await Promise.all([
      dependencies.ownedChat(orgId, row.member_id, row.source_session_id),
      dependencies.ownedChat(orgId, row.member_id, row.target_session_id),
      dependencies.membership(orgId, { clerkUserId: row.member_id, clerkOrganizationId: row.clerk_organization_id })
    ]);
    if (!source || !target || !membership) {
      await dependencies.record(orgId, requestId, "failed");
      return Response.json({ error: "not_available" }, { status: 403 });
    }
    const claimed = await dependencies.claim(orgId, requestId);
    if (!claimed) return Response.json(chatRequestResult(row));
    // The ledger deduplicates dispatch; Eve's idempotencyKey hides input as a task notification.
    try {
      await args.attachSession(row.target_session_id).send(chatRequestMessage(row), {
        turnPolicy: "queue",
        // A delegation cannot answer another turn's held human input.
        auth: { authenticator: "chat-control", issuer: `puffle:chat-request:${requestId}`,
          principalId: `clerk:${row.member_id}`, principalType: "user",
          attributes: { orgId, clerkUserId: row.member_id, clerkOrganizationId: row.clerk_organization_id,
            chatRequestId: requestId, chatRequestSource: row.source_session_id,
            chatOriginChannel: "web" } }
      });
      await dependencies.record(orgId, requestId, "accepted");
    } catch {
      await dependencies.record(orgId, requestId, "dispatch_unknown");
    }
    const latest = await dependencies.getRequest(orgId, requestId);
    return Response.json(chatRequestResult(latest ?? claimed));
  });
}

export function chatManagementRoutes(): RouteDefinition[] {
  return [POST("/eve/v1/chat-requests/:id", (request, args) => dispatchChatRequest(request, args))];
}
