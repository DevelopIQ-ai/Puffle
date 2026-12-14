import { NextResponse } from "next/server";
import { goalModeEnabled } from "../../../../../agent/lib/goal-mode-flag";
import * as memory from "@puffle/memory";
import {
  SavedModelChoiceUnavailableError,
  codexIsLinked,
  codexLinkState,
  memberModelSelection,
  memberModelSelectionForUpdate,
  modelInfo,
  pauseConsoleChatGoalsForMember,
  setMemberCodexConnectionChoice,
  setMemberModelChoice,
  setMemberReasoningEffort,
  userCodexIsLinked,
  userCodexAccountIsLinked,
  withConsoleOrg,
  type ConsoleCaller
} from "@/lib/server/console";
import { organizationMembers } from "@/lib/server/organization";
import { memberByokProviders } from "@/lib/server/console";
import { createMemberModelManager, MemberModelManagementError } from "../../../../../agent/lib/member-model-management";

const {
  verifiedEmailInternalAccess,
  firstServingModelAccount
} = memory;

const memberModels = createMemberModelManager({ ...memory, memberModelSelection, memberModelSelectionForUpdate,
  setMemberModelChoice, setMemberCodexConnectionChoice, setMemberReasoningEffort, codexIsLinked, codexLinkState,
  userCodexIsLinked, userCodexAccountIsLinked, pauseConsoleChatGoalsForMember });

/**
 * Whether this member's verified staff email grants internal access, which is
 * what makes a staff-only model selectable for them. A failed read hides the
 * internal rows rather than blocking the rest of the picker.
 */
async function memberInternalAccess(userId: string): Promise<boolean> {
  return verifiedEmailInternalAccess(userId).catch(() => false);
}

async function claudeConnected(userId: string): Promise<boolean> {
  const connection = await firstServingModelAccount(userId, "claude");
  return connection?.status === "active" && connection.secretLocator !== null;
}

/**
 * Whether a teammate still belongs to the caller's organization. A write that
 * decides whose account may be spent asks Clerk now (`live`); a read that only
 * labels the picker uses the cached roster, a couple of minutes old at most.
 */
function rosterMember(caller: ConsoleCaller, freshness: "live" | "display") {
  return async (userId: string): Promise<boolean> =>
    (await organizationMembers(caller, { fresh: freshness === "live" })).some((member) => member.userId === userId);
}

/** An agent's owner check for the picker only; an agent run authorizes its owner against Clerk live. */
function displayMembership(caller: ConsoleCaller) {
  const isMember = rosterMember(caller, "display");
  return async (_orgId: string, authorization: { clerkUserId: string; clerkOrganizationId: string }): Promise<void> => {
    if (authorization.clerkOrganizationId !== caller.clerkOrgId || !await isMember(authorization.clerkUserId)) throw new Error("not_a_member");
  };
}

async function effectiveCodexSelection(orgId: string, caller: ConsoleCaller, replacingModel = false, freshness: "live" | "display" = "live") {
  return memberModels.effective(orgId, caller.userId, rosterMember(caller, freshness), replacingModel);
}

export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const query = new URL(request.url).searchParams;
    if (query?.get("scope") === "agent") {
      const [{ automationCodexIsLinked }, { memberSelectedClaudeIsLinked }, { getDirectAutomationDefinition }] = await Promise.all([
        import("../../../../../agent/lib/codex-link"), import("../../../../../agent/lib/claude-link"),
        import("../../../../../agent/lib/automation-definition-authoring")
      ]);
      const agentId = query.get("agentId");
      const definition = agentId ? await getDirectAutomationDefinition(orgId, agentId) : null;
      if (agentId && !definition) return response({ ok: false, error: "agent_not_found" }, 404);
      const owner = definition?.owner ?? { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId };
      const [codexLinked, byokProviders, internalAccess, claudeLinked] = await Promise.all([
        automationCodexIsLinked(orgId, owner, { authorize: displayMembership(caller) }).catch(() => false),
        memberByokProviders(owner.principalId), memberInternalAccess(owner.principalId),
        memberSelectedClaudeIsLinked(orgId, owner.principalId).catch(() => false)
      ]);
      return response({ ok: true, model: modelInfo(null, codexLinked, null, null, byokProviders, internalAccess, claudeLinked) });
    }
    try {
      const selection = await effectiveCodexSelection(orgId, caller, false, "display");
      const [byokProviders, internalAccess, claudeLinked] = await Promise.all([
        memberByokProviders(caller.userId),
        memberInternalAccess(caller.userId),
        claudeConnected(caller.userId)
      ]);
      return response({
        ok: true,
        model: {
          ...modelInfo(selection.model, selection.codexLinked, null, selection.reasoningEffort, byokProviders, internalAccess, claudeLinked),
          goalModeEnabled: goalModeEnabled()
        }
      });
    } catch (cause) {
      if (cause instanceof SavedModelChoiceUnavailableError) {
        const codexLinked = await codexIsLinked(orgId, caller.userId);
        return response({
          ok: true,
          model: { ...modelInfo(null, codexLinked, "selected_model_unavailable"), goalModeEnabled: goalModeEnabled() }
        });
      }
      throw cause;
    }
  }, "/api/model");
}

/**
 * Saves the model this member wants their turns to run on. The choice is state
 * like any other, so it is stored under the verified org and this member rather
 * than sent with each message: the model plane then reads it for every turn,
 * including one started from another tab or after a reload.
 *
 * Personal Codex choices keep the organization connection selected in the
 * Plugins pane. A shared owner is checked against the current Clerk roster on
 * every read and write, so a stale picker cannot preserve a departed member.
 */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    const fields = typeof body === "object" && body !== null
      ? (body as { model?: unknown; reasoningEffort?: unknown })
      : {};
    if (fields.model === undefined && fields.reasoningEffort !== undefined) {
      return chooseReasoningEffort(orgId, caller, fields.reasoningEffort);
    }
    const wanted = fields.model;
    if (typeof wanted !== "string") {
      return response({ ok: false, error: "model_required" }, 400);
    }
    let chosen: string;
    let codexLinked: boolean;
    try {
      ({ chosen, codexLinked } = await memberModels.select(orgId, caller.userId, wanted,
        rosterMember(caller, "live")));
    } catch (cause) {
      return response({ ok: false, error: cause instanceof MemberModelManagementError ? cause.code : "unsupported_model" }, 400);
    }
    const [selection, byokProviders, internalAccess, claudeLinked] = await Promise.all([
      memberModelSelection(orgId, caller.userId).catch(() => null),
      memberByokProviders(caller.userId),
      memberInternalAccess(caller.userId),
      claudeConnected(caller.userId)
    ]);
    return response({
      ok: true,
      model: {
        ...modelInfo(chosen, codexLinked, null, selection?.reasoningEffort ?? null, byokProviders, internalAccess, claudeLinked),
        goalModeEnabled: goalModeEnabled()
      }
    });
  }, "/api/model");
}

/**
 * Saves how hard the member's personal Codex model should think. The setting
 * rides beside the model choice, so it survives switching between personal
 * models and is ignored while a managed lane is selected. `"default"` clears it.
 */
async function chooseReasoningEffort(orgId: string, caller: ConsoleCaller, wanted: unknown): Promise<NextResponse> {
  let result: Awaited<ReturnType<typeof memberModels.reasoning>>;
  try {
    result = await memberModels.reasoning(orgId, caller.userId, wanted,
      rosterMember(caller, "live"));
  } catch (cause) {
    if (cause instanceof MemberModelManagementError) return response({ ok: false, error: cause.code }, 400);
    throw cause;
  }
  const { saved, selection } = result;
  const [byokProviders, internalAccess, claudeLinked] = await Promise.all([
    memberByokProviders(caller.userId),
    memberInternalAccess(caller.userId),
    claudeConnected(caller.userId)
  ]);
  return response({
    ok: true,
    model: {
      ...modelInfo(selection.model, selection.codexLinked, null, saved, byokProviders, internalAccess, claudeLinked),
      goalModeEnabled: goalModeEnabled()
    }
  });
}

function response(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "private, no-store" } });
}
