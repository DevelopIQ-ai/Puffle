import type { MemberModelSelection } from "./model-choice.ts";

type Memory = typeof import("@puffle/memory");
type Choices = typeof import("./model-choice.ts");
type Links = typeof import("./codex-link.ts");

type Dependencies = Pick<Memory, "isByokModelChoice" | "byokModelProvider" | "isPersonalCodexModelChoice" | "isPersonalClaudeModelChoice" | "personalClaudeModelReasons" | "isReasoningEffort" | "getUserModelConnection" | "firstServingModelAccount" | "resolveUserModelAccount" | "pauseConsoleChatGoalsForMember">
  & Pick<Choices, "memberModelSelection" | "memberModelSelectionForUpdate" | "setMemberModelChoice" | "setMemberCodexConnectionChoice" | "setMemberReasoningEffort">
  & Pick<Links, "codexLinkState" | "userCodexIsLinked" | "userCodexAccountIsLinked" | "codexIsLinked">;

export class MemberModelManagementError extends Error {
  constructor(readonly code: string) { super(code); }
}

export function createMemberModelManager(deps: Dependencies) {
  type Membership = (principalId: string) => Promise<boolean>;
  const fail = (code: string): never => { throw new MemberModelManagementError(code); };
  const byokConnected = async (userId: string, model: string) => {
    if (!deps.isByokModelChoice(model)) return false;
    const connection = await deps.getUserModelConnection(userId, deps.byokModelProvider(model));
    return connection?.status === "active" && connection.secretLocator !== null;
  };

  // Checks the Claude account the member's turns will use, never just any account.
  const claudeConnected = async (orgId: string, userId: string) => {
    const { claudeAccount } = await deps.memberModelSelectionForUpdate(orgId, userId);
    const connection = await deps.resolveUserModelAccount(userId, "claude", claudeAccount);
    return connection?.status === "active" && connection.secretLocator !== null;
  };

  async function effective(orgId: string, userId: string, isMember: Membership, replacing = false) {
    const selection = await (replacing ? deps.memberModelSelectionForUpdate : deps.memberModelSelection)(orgId, userId);
    const owner = deps.isPersonalCodexModelChoice(selection.model) || replacing
      ? selection.connectionPrincipalId ?? userId : userId;
    if (owner === userId) {
      const link = await deps.codexLinkState(orgId, userId);
      // A picked account that was disconnected stays picked and unlinked, so
      // the picker never reports Codex as ready on another account's credits.
      // A saved key names an account of the saved owner, so it only applies
      // when that owner is this member.
      const ownAccount = (selection.connectionPrincipalId ?? userId) === userId ? selection.codexAccount : null;
      const codexLinked = ownAccount
        ? await deps.userCodexAccountIsLinked(userId, ownAccount)
        : link.linked;
      return { ...selection, model: selection.model === null && link.userConnectionExists ? "codex" : selection.model,
        connectionPrincipalId: owner, codexAccount: ownAccount, codexLinked };
    }
    return { ...selection, connectionPrincipalId: owner,
      codexLinked: await isMember(owner) && await deps.userCodexAccountIsLinked(owner, selection.codexAccount ?? null) };
  }

  async function select(orgId: string, userId: string, model: string, isMember: Membership, connectionPrincipalId?: string) {
    if (connectionPrincipalId !== undefined && !deps.isPersonalCodexModelChoice(model)) fail("connection_requires_codex");
    let chosen: string;
    let codexLinked: boolean;
    if (deps.isPersonalCodexModelChoice(model)) {
      const selection = connectionPrincipalId === undefined
        ? await effective(orgId, userId, isMember, true)
        : { connectionPrincipalId, codexAccount: null, codexLinked: connectionPrincipalId === userId
          ? await deps.codexIsLinked(orgId, userId)
          : await isMember(connectionPrincipalId) && await deps.userCodexIsLinked(connectionPrincipalId) };
      if (!selection.codexLinked) fail("codex_not_linked");
      try { chosen = await deps.setMemberCodexConnectionChoice(orgId, userId, model, selection.connectionPrincipalId, selection.codexAccount ?? null); }
      catch (cause) {
        if (cause instanceof Error && ["that Codex model is not available", "that Codex connection owner is not available"].includes(cause.message)) return fail("unsupported_model");
        throw cause;
      }
      codexLinked = true;
    } else {
      if (deps.isPersonalClaudeModelChoice(model)) {
        if (!await claudeConnected(orgId, userId)) fail("claude_not_linked");
      } else if (deps.isByokModelChoice(model) && !await byokConnected(userId, model)) fail("provider_key_not_configured");
      try { chosen = await deps.setMemberModelChoice(orgId, userId, model); }
      catch (cause) {
        if (cause instanceof Error && cause.message === "that model is not available") return fail("unsupported_model");
        throw cause;
      }
      codexLinked = await deps.codexIsLinked(orgId, userId);
    }
    if (!deps.isPersonalCodexModelChoice(chosen)) {
      try { await deps.pauseConsoleChatGoalsForMember({ orgId, ownerClerkUserId: userId, reason: "model_changed" }); }
      catch { console.error("goal pause after model change failed", { orgId, userId }); }
    }
    return { chosen, codexLinked };
  }

  async function reasoning(orgId: string, userId: string, wanted: unknown, isMember: Membership, requireSelectedPersonalModel = false) {
    const effort = wanted === "default" ? null : wanted;
    if (effort !== null && !deps.isReasoningEffort(effort)) return fail("unsupported_reasoning_effort");
    const selection = await effective(orgId, userId, isMember, true);
    const byok = deps.isByokModelChoice(selection.model);
    const claude = deps.isPersonalClaudeModelChoice(selection.model);
    if (requireSelectedPersonalModel && !byok && !claude && !deps.isPersonalCodexModelChoice(selection.model)) fail("reasoning_not_supported_for_selected_model");
    if (deps.isPersonalClaudeModelChoice(selection.model) && !deps.personalClaudeModelReasons(selection.model)) fail("reasoning_not_supported_for_selected_model");
    if (claude && !await claudeConnected(orgId, userId)) fail("claude_not_linked");
    if (!selection.codexLinked && !byok && !claude) fail("codex_not_linked");
    if (byok && !await byokConnected(userId, selection.model!)) fail("provider_key_not_configured");
    const saved = await deps.setMemberReasoningEffort(orgId, userId, effort, selection as MemberModelSelection);
    return { saved, selection };
  }

  return { effective, select, reasoning };
}
