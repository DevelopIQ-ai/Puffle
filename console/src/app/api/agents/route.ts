import { AutomationAdmissionFrozenError, listAutomationDefinitionConversations, listAutomationDefinitionHeldWrites, listAutomationDefinitionAvatarStates } from "@puffle/memory";
import { NextResponse } from "next/server";
import { AutomationDefinitionOwnershipError, ConnectionTargetsNotSavedError, automationGitHubTargetsInput, automationConnectionTargetSelectionsInput, directAutomationTriggerInput, listDirectAutomationDefinitions, saveAutomationDefinitionForMember, type DirectAutomationDefinitionInput } from "../../../../../agent/lib/automation-definition-authoring";
import { withConsoleOrg } from "@/lib/server/console";
import { projectDirectAgent, projectHeldChanges } from "@/lib/server/direct-agents";
import { NativeSlackDirectoryUnavailableError } from "@/lib/server/slack-channels";
import { z } from "zod";
import { configureDefaultManagedModelBilling } from "../../../../../agent/lib/model-metering";
import { automationDefinitionOwnedBy, automationDefinitionVisibleTo } from "../../../../../agent/lib/automation-definition-authoring";

configureDefaultManagedModelBilling();

const adapter = z.object({ type: z.string(), version: z.number().int().positive(), config: z.unknown() }).strict();
const definitionInput = z.object({
  agentId: z.string().uuid().optional(),
  enabled: z.boolean().optional(),
  name: z.string(),
  description: z.string().trim().min(1).max(160).optional(),
  standingInstructions: z.string(),
  githubTargets: automationGitHubTargetsInput.optional(),
  connectionTargets: automationConnectionTargetSelectionsInput.optional(),
  trigger: directAutomationTriggerInput,
  destinations: z.array(adapter.extend({ destinationId: z.string() }).strict()),
  model: z.string(),
  titleGuidance: z.string(),
  memory: z.string()
}).strict();

function projectDefinition(automation: Awaited<ReturnType<typeof saveAutomationDefinitionForMember>>, origin?: string) {
  const endpoint = automation.webhookEndpoint;
  return {
    ...projectDirectAgent(automation),
    ...(endpoint === undefined ? {} : {
      webhook: {
        endpointId: endpoint.endpointId,
        generation: endpoint.generation,
        signatureScheme: endpoint.signatureScheme,
        signingRequired: endpoint.signingRequired,
        state: endpoint.state,
        url: origin === undefined ? `/eve/v1/automations/webhooks/${endpoint.publicRouteId}` : new URL(`/eve/v1/automations/webhooks/${endpoint.publicRouteId}`, origin).toString()
      }
    })
  };
}

export async function GET() {
  return withConsoleOrg(async (orgId, caller) => {
    const [direct, conversations] = await Promise.all([
      listDirectAutomationDefinitions(orgId),
      listAutomationDefinitionConversations(orgId)
    ]);
    // An agent is private to its owner until they share it.
    const visible = direct.filter(definition =>
      automationDefinitionVisibleTo(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId }));
    const owned = new Set(visible.filter(definition => automationDefinitionOwnedBy(definition,
      { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })).map(definition => definition.automationId));
    const held = await listAutomationDefinitionHeldWrites({ orgId, automationId: [...owned] });
    const byAgent = new Map<string, typeof held>();
    for (const change of held) {
      const changes = byAgent.get(change.automationId) ?? [];
      changes.push(change);
      byAgent.set(change.automationId, changes);
    }
    const avatarStates = await listAutomationDefinitionAvatarStates(orgId, visible.map(definition => definition.automationId));
    return NextResponse.json({ ok: true, agents: visible.map(definition => {
      const conversation = conversations.get(definition.automationId);
      const projected = {
        ...projectDirectAgent(definition),
        avatarState: avatarStates.get(definition.automationId) ?? "idle",
        conversationId: conversation?.sessionId ?? null,
        lastMessageAt: conversation?.lastMessageAt ?? null,
        lastMessagePreview: conversation?.lastMessagePreview ?? null
      };
      if (owned.has(definition.automationId)) return { ...projected, heldChanges: projectHeldChanges(byAgent.get(definition.automationId) ?? []) };
      if (!projected.health?.browserSession) return projected;
      return { ...projected, health: { ...projected.health, message: "This agent needs attention from its owner.", browserSession: null } };
    }) });
  }, "/api/agents");
}

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const parsed = definitionInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "invalid_agent_definition", fieldErrors: parsed.error.flatten().fieldErrors }, { status: 400 });
    }
    try {
      const { agentId, ...definition } = parsed.data;
      const automation = await saveAutomationDefinitionForMember({
        orgId,
        principalId: `clerk:${caller.userId}`,
        clerkUserId: caller.userId,
        clerkOrganizationId: caller.clerkOrgId
      }, { ...definition, ...(agentId === undefined ? {} : { automationId: agentId }) } as DirectAutomationDefinitionInput);
      return NextResponse.json({ ok: true, agent: projectDefinition(automation, request.url) });
    } catch (cause) {
      if (cause instanceof ConnectionTargetsNotSavedError) return NextResponse.json({ ok: false, error: "connection_target_unverified" }, { status: 400 });
      if (cause instanceof AutomationAdmissionFrozenError) return NextResponse.json({ ok: false, error: "agent_temporarily_unavailable" }, { status: 503, headers: { "retry-after": "60" } });
      if (cause instanceof NativeSlackDirectoryUnavailableError) {
        return NextResponse.json({ ok: false, error: cause.code }, { status: 503 });
      }
      if (cause instanceof AutomationDefinitionOwnershipError) {
        return NextResponse.json({ ok: false, error: "agent_owner_required" }, { status: 403 });
      }
      if (cause instanceof Error && /^(?:agent|automation) definition not found$/.test(cause.message)) {
        return NextResponse.json({ ok: false, error: "agent_not_found" }, { status: 404 });
      }
      return NextResponse.json({ ok: false, error: cause instanceof Error ? cause.message : "agent_definition_save_failed" }, { status: 400 });
    }
  }, "/api/agents");
}
