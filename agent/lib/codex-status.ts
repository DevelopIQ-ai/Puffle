import { isPersonalCodexModelChoice, resolveUserModelAccount } from "@puffle/memory";
import { authorizeAutomationMemberOrganization } from "./automation-run-auth.ts";
import { codexConnectionIsActive } from "./codex-link.ts";
import { memberModelSelection } from "./model-choice.ts";
import { memberId, type OrgCaller } from "./org.ts";
import { authProvider } from "./auth-provider.ts";
import { accountDirectoryConfigured, accountUser } from "./account-directory.ts";

interface AccountSummary {
  status: string;
  planType: string | null;
  updatedAt: Date;
}

export function projectModelAccountStatus(connection: AccountSummary | null, choice: string | null) {
  const status = connection?.status ?? "unlinked";
  const active = status === "active" || status === "replacing";
  return {
    status,
    planType: connection?.planType ?? null,
    lastTransitionAt: connection?.updatedAt.toISOString() ?? null,
    currentWorkspaceUsesCodex: active && (choice === null || isPersonalCodexModelChoice(choice)),
    nextActions: active
      ? ["use_codex", "choose_managed_model_in_console"]
      : ["choose_connection_in_models", "choose_managed_model_in_console"]
  };
}

const dependencies = {
  selection: memberModelSelection,
  connection: (principalId: string, account: string | null) => resolveUserModelAccount(principalId, "codex", account),
  authorizeOwner: authorizeAutomationMemberOrganization,
  async ownerName(principalId: string): Promise<string | null> {
    if (authProvider() === "selfhost") {
      const { selfhostUser } = await import("@puffle/memory");
      return (await selfhostUser(principalId))?.name ?? null;
    }
    if (!accountDirectoryConfigured()) return null;
    const user = await accountUser(principalId);
    return [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || null;
  }
};

/** Read-only, model-safe projection of the same saved owner used by inference. */
export async function readCodexStatus(caller: OrgCaller, deps = dependencies) {
  const principalId = memberId(caller);
  const selection = await deps.selection(caller.orgId, principalId);
  const personal = isPersonalCodexModelChoice(selection.model);
  const ownerId = personal ? selection.connectionPrincipalId ?? principalId : principalId;
  const shared = ownerId !== principalId;
  // Membership must be checked before reading another member's global record
  // or identity. No lookup may fall back to the caller's disconnected account.
  if (shared) {
    if (!caller.clerkOrganizationId) throw new Error("selected connection membership unavailable");
    await deps.authorizeOwner(caller.orgId, {
      clerkUserId: ownerId,
      clerkOrganizationId: caller.clerkOrganizationId
    });
  }
  const connection = await deps.connection(ownerId, personal ? selection.codexAccount ?? null : null);
  const selected = personal || (selection.model === null && connection !== null);
  const active = codexConnectionIsActive(connection);
  const summary = connection && !active && ["active", "replacing"].includes(connection.status)
    ? { ...connection, status: "unavailable" }
    : connection;
  const status = projectModelAccountStatus(summary, selection.model);
  const name = shared ? await deps.ownerName(ownerId).catch(() => null) : null;
  return {
    ...status,
    // This is the member's saved route for this organization, not a claim
    // about historical messages or an unrelated background model call.
    scope: "your_selected_connection_in_this_organization",
    selectedModel: selection.model,
    selectedConnection: selected ? {
      owner: shared ? "organization_member" : "you",
      name,
      status: status.status
    } : null,
    message: !selected
      ? "You selected a managed model, or have no Codex connection selected."
      : !active
        ? "Your selected Codex connection is unavailable. Choose a connection in Models settings or a managed model in chat."
        : shared
          ? `You are using ${name ? `${name}'s` : "the selected organization member's"} Codex connection, not your own account. Your own account can be disconnected without changing this selection.`
          : "You are using your own Codex connection."
  };
}
