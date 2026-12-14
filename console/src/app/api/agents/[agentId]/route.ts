import { AGENT_AVATAR_SHAPES, AGENT_AVATAR_TONES, AutomationAdmissionFrozenError, AutomationWebhookFilterError, listAutomationDefinitionHeldWrites } from "@puffle/memory";
import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { AutomationDefinitionOwnershipError, AutomationDefinitionStaleError, automationDefinitionOwnedBy, automationDefinitionVisibleTo, deleteDirectAutomationDefinition, getDirectAutomationDefinition, renameAutomationDefinitionForMember, setAutomationDefinitionAvatarForMember, type AgentAvatarChange, setAutomationDefinitionEnabledForMember, shareAutomationDefinitionForMember } from "../../../../../../agent/lib/automation-definition-authoring";
import { projectDirectAgent, projectHeldChanges } from "@/lib/server/direct-agents";
import { organizationMembers } from "@/lib/server/organization";
import { NativeSlackDirectoryUnavailableError } from "@/lib/server/slack-channels";
import { configureDefaultManagedModelBilling } from "../../../../../../agent/lib/model-metering";
import { AUTOMATION_NAME_LIMIT } from "../../../../../../agent/lib/system-catalog";
import { z } from "zod";

configureDefaultManagedModelBilling();

type Context = { params: Promise<{ agentId: string }> };
const missing = () => NextResponse.json({ ok: false, error: "agent_not_found" }, { status: 404 });
const sharingInput = z.object({
  editors: z.array(z.string()).max(200).default([]),
  orgWide: z.boolean().default(false)
}).strict();
const enabledInput = z.object({ enabled: z.boolean() }).strict();
const nameInput = z.object({ name: z.string().trim().min(1).max(AUTOMATION_NAME_LIMIT) }).strict();
const avatarInput = z.object({ avatarTone: z.enum(AGENT_AVATAR_TONES).optional(), avatarShape: z.enum(AGENT_AVATAR_SHAPES).optional() })
  .strict().refine(look => look.avatarTone !== undefined || look.avatarShape !== undefined);
const avatarKeys = new Set(["avatarTone", "avatarShape"]);

export async function GET(_request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const id = (await context.params).agentId;
    const definition = await getDirectAutomationDefinition(orgId, id);
    if (!definition
      || !automationDefinitionVisibleTo(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })) return missing();
    const owner = automationDefinitionOwnedBy(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId });
    const canRun = owner && definition.enabled && definition.health?.status !== "needs_attention";
    const projected = agentFor(definition, caller);
    if (owner) return NextResponse.json({ ok: true, canRun, agent: { ...projected,
      heldChanges: projectHeldChanges(await listAutomationDefinitionHeldWrites({ orgId, automationId: id })) } });
    return NextResponse.json({ ok: true, agent: projected, canRun });
  }, "/api/agents/[agentId]");
}

/** The agent as this caller may see it: only the owner sees the private browser problem. */
function agentFor(definition: Parameters<typeof projectDirectAgent>[0], caller: { userId: string; clerkOrgId: string }) {
  const projected = projectDirectAgent(definition);
  if (!projected.health?.browserSession
    || automationDefinitionOwnedBy(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })) return projected;
  return { ...projected, health: { ...projected.health, message: "This agent needs attention from its owner.", browserSession: null } };
}

/**
 * Replaces who beyond the owner may edit this automation. Only the owner
 * shares, and every named editor must be a current member of the org.
 * `{ enabled }` alone turns it on or off, `{ name }` alone renames it, and
 * `{ avatarTone, avatarShape }`, either or both, change its colour and character; each leaves every other setting as saved.
 */
export async function PATCH(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await request.json().catch(() => null);
    const toggle = enabledInput.safeParse(body);
    if (toggle.success) return saveStored(orgId, caller, (await context.params).agentId, { enabled: toggle.data.enabled });
    const rename = nameInput.safeParse(body);
    if (rename.success) return saveStored(orgId, caller, (await context.params).agentId, { name: rename.data.name });
    const look = avatarInput.safeParse(body);
    if (look.success) return saveStored(orgId, caller, (await context.params).agentId, { avatar: look.data });
    if (body !== null && typeof body === "object" && Object.keys(body).length > 0 && Object.keys(body).every(key => avatarKeys.has(key))) {
      return NextResponse.json({ ok: false, error: "invalid_agent_avatar" }, { status: 400 });
    }
    if (body !== null && typeof body === "object" && Object.keys(body).length === 1 && "name" in body) {
      return NextResponse.json({ ok: false, error: "invalid_agent_definition" }, { status: 400 });
    }
    const parsed = sharingInput.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "invalid_agent_sharing", fieldErrors: parsed.error.flatten().fieldErrors }, { status: 400 });
    }
    const memberIds = new Set((await organizationMembers(caller)).map(member => member.userId));
    if (parsed.data.editors.some(editor => !memberIds.has(editor))) {
      return NextResponse.json({ ok: false, error: "agent_editor_not_member" }, { status: 400 });
    }
    try {
      const automation = await shareAutomationDefinitionForMember({
        orgId,
        principalId: `clerk:${caller.userId}`,
        clerkUserId: caller.userId,
        clerkOrganizationId: caller.clerkOrgId
      }, { automationId: (await context.params).agentId, ...parsed.data });
      return NextResponse.json({ ok: true, agent: projectDirectAgent(automation) });
    } catch (cause) {
      if (cause instanceof AutomationAdmissionFrozenError) return NextResponse.json({ ok: false, error: "agent_temporarily_unavailable" }, { status: 503, headers: { "retry-after": "60" } });
      if (cause instanceof AutomationWebhookFilterError) return NextResponse.json({ ok: false, error: cause.message }, { status: 400 });
      if (cause instanceof AutomationDefinitionOwnershipError) {
        return NextResponse.json({ ok: false, error: "agent_owner_required" }, { status: 403 });
      }
      const message = cause instanceof Error ? cause.message : "agent_not_found";
      if (message.includes("not found") || message.includes("unavailable")) return missing();
      return NextResponse.json({ ok: false, error: message }, { status: 500 });
    }
  }, "/api/agents/[agentId]");
}

async function saveStored(orgId: string, caller: { userId: string; clerkOrgId: string }, automationId: string,
  change: { enabled: boolean } | { name: string } | { avatar: AgentAvatarChange }) {
  try {
    const member = {
      orgId,
      principalId: `clerk:${caller.userId}`,
      clerkUserId: caller.userId,
      clerkOrganizationId: caller.clerkOrgId
    };
    const automation = "name" in change
      ? await renameAutomationDefinitionForMember(member, { automationId, name: change.name })
      : "avatar" in change
        ? await setAutomationDefinitionAvatarForMember(member, { automationId, ...change.avatar })
        : await setAutomationDefinitionEnabledForMember(member, { automationId, enabled: change.enabled });
    return NextResponse.json({ ok: true, agent: agentFor(automation, caller) });
  } catch (cause) {
    if (cause instanceof AutomationAdmissionFrozenError) return NextResponse.json({ ok: false, error: "agent_temporarily_unavailable" }, { status: 503, headers: { "retry-after": "60" } });
    if (cause instanceof AutomationDefinitionOwnershipError) return NextResponse.json({ ok: false, error: "agent_owner_required" }, { status: 403 });
    if (cause instanceof NativeSlackDirectoryUnavailableError) return NextResponse.json({ ok: false, error: cause.code }, { status: 503 });
    if (cause instanceof AutomationDefinitionStaleError) return NextResponse.json({ ok: false, error: "agent_changed" }, { status: 409 });
    const message = cause instanceof Error ? cause.message : "agent_not_found";
    if (message.includes("not found")) return missing();
    return NextResponse.json({ ok: false, error: message }, { status: 400 });
  }
}

export async function DELETE(_request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const automationId = (await context.params).agentId;
      const existing = await getDirectAutomationDefinition(orgId, automationId);
      if (!existing) return missing();
      if (!automationDefinitionOwnedBy(existing, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })) {
        return NextResponse.json({ ok: false, error: "agent_owner_required" }, { status: 403 });
      }
      const deletedDirect = await deleteDirectAutomationDefinition(orgId, automationId);
      if (!deletedDirect) return missing();
      return NextResponse.json({ ok: true });
    } catch (cause) {
      if (cause instanceof AutomationAdmissionFrozenError) return NextResponse.json({ ok: false, error: "agent_temporarily_unavailable" }, { status: 503, headers: { "retry-after": "60" } });
      const message = cause instanceof Error ? cause.message : "agent_not_found";
      if (message.includes("not found") || message.includes("unavailable")) return missing();
      return NextResponse.json({ ok: false, error: message }, { status: 500 });
    }
  }, "/api/agents/[agentId]");
}
