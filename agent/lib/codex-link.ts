import * as memory from "@puffle/memory";

const { firstServingModelAccount, getModelConnection, getUserModelConnection, resolveUserModelAccount } = memory;

/** A person's Codex connection, read as their first account that can serve. */
const userCodexAccount: typeof getUserModelConnection = (principalId) => firstServingModelAccount(principalId, "codex");

/** A local Console may use the developer's already signed-in Codex account. */
export function localCodexDevEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "production" && env.PUFFLE_LOCAL_CODEX_DEV === "1";
}

/**
 * Whether a member's own Codex account can serve a turn right now. A connection
 * that is interrupted, revoking, or disconnected is not one Puffle may spend on
 * their behalf, so both the router and the console decide this the same way:
 * the console must not offer `codex` as a choice the router would then refuse.
 */
export function codexConnectionIsActive(
  connection: { status: string; secretLocator?: string | null; externalConnectionId?: string | null; adapter?: string } | null
): boolean {
  return (
    connection !== null &&
    (connection.adapter === undefined || connection.adapter === "codex_account") &&
    (connection.status === "active" || connection.status === "replacing") &&
    (connection.secretLocator ?? connection.externalConnectionId ?? "").length > 0
  );
}

export async function codexLinkState(orgId: string, principalId: string): Promise<{
  linked: boolean;
  userConnectionExists: boolean;
}> {
  if (localCodexDevEnabled()) return { linked: true, userConnectionExists: true };
  const [userConn, orgConn] = await Promise.all([
    userCodexAccount(principalId, "codex"),
    getModelConnection(orgId, principalId, "codex")
  ]);
  return {
    linked: codexConnectionIsActive(userConn) || codexConnectionIsActive(orgConn),
    userConnectionExists: userConn !== null
  };
}

export async function codexIsLinked(orgId: string, principalId: string): Promise<boolean> {
  return (await codexLinkState(orgId, principalId)).linked;
}

/** Global status seam for the direct personal route. Routing migrates in U5. */
export async function userCodexIsLinked(principalId: string): Promise<boolean> {
  if (localCodexDevEnabled()) return true;
  return codexConnectionIsActive(await userCodexAccount(principalId, "codex"));
}

/**
 * Whether one exact Codex account of a person can serve. A null key is their
 * first account, read the way a person with one account always was.
 */
export async function userCodexAccountIsLinked(principalId: string, accountKey: string | null): Promise<boolean> {
  if (accountKey === null) return userCodexIsLinked(principalId);
  if (localCodexDevEnabled()) return true;
  return codexConnectionIsActive(await resolveUserModelAccount(principalId, "codex", accountKey));
}

interface SelectedCodexAccount {
  /** Null means the member's own account. */
  connectionPrincipalId: string | null;
  /** Null means that person's first account. */
  codexAccount: string | null;
}

/** The Codex account a member selected in Models, read as the router reads it. */
async function selectedCodexAccount(orgId: string, principalId: string): Promise<SelectedCodexAccount> {
  const { memberModelSelectionForUpdate } = await import("./model-choice.ts");
  const selection = await memberModelSelectionForUpdate(orgId, principalId);
  return { connectionPrincipalId: selection.connectionPrincipalId, codexAccount: selection.codexAccount };
}

const selectedCodexConnection = (principalId: string, account: string | null) =>
  resolveUserModelAccount(principalId, "codex", account);

/**
 * Whether the Codex account a member selected in Models can serve their Goal:
 * their own, or a teammate's while that teammate still belongs to the
 * organization. Goal turns route through that same selected account.
 */
export async function memberSelectedCodexIsLinked(
  principalId: string,
  member: { orgId: string; clerkOrganizationId: string },
  dependencies?: {
    authorize: typeof import("./automation-run-auth.ts").authorizeAutomationMemberOrganization;
    connection: typeof selectedCodexConnection;
    connectionOwner: typeof selectedCodexAccount;
  }
): Promise<boolean> {
  if (localCodexDevEnabled()) return true;
  const selected = await (dependencies?.connectionOwner ?? selectedCodexAccount)(member.orgId, principalId);
  const credentialPrincipalId = selected.connectionPrincipalId ?? principalId;
  if (credentialPrincipalId !== principalId) {
    const authorize = dependencies?.authorize ?? (await import("./automation-run-auth.ts")).authorizeAutomationMemberOrganization;
    try {
      await authorize(member.orgId, { clerkUserId: credentialPrincipalId, clerkOrganizationId: member.clerkOrganizationId });
    } catch {
      return false;
    }
  }
  return codexConnectionIsActive(await (dependencies?.connection ?? selectedCodexConnection)(credentialPrincipalId, selected.codexAccount));
}

/**
 * Agents spend the Codex account their verified owner selected in Models: the
 * owner's own user-global account, or a teammate's while that teammate still
 * belongs to the organization. The router decides the same way.
 */
export async function automationCodexIsLinked(
  orgId: string,
  owner: { principalId: string; clerkOrganizationId: string },
  dependencies?: Partial<{
    authorize: typeof import("./automation-run-auth.ts").authorizeAutomationMemberOrganization;
    connection: typeof selectedCodexConnection;
    connectionOwner: typeof selectedCodexAccount;
  }>
): Promise<boolean> {
  const { authorizeAutomationMemberOrganization, AutomationEmailAuthorizationUnavailableError } = await import("./automation-run-auth.ts");
  const authorize = dependencies?.authorize ?? authorizeAutomationMemberOrganization;
  await authorize(orgId, { clerkUserId: owner.principalId, clerkOrganizationId: owner.clerkOrganizationId });
  const selected = await (dependencies?.connectionOwner ?? selectedCodexAccount)(orgId, owner.principalId);
  const credentialPrincipalId = selected.connectionPrincipalId ?? owner.principalId;
  if (credentialPrincipalId !== owner.principalId) {
    try {
      await authorize(orgId, { clerkUserId: credentialPrincipalId, clerkOrganizationId: owner.clerkOrganizationId });
    } catch (cause) {
      if (cause instanceof AutomationEmailAuthorizationUnavailableError) throw cause;
      return false;
    }
  }
  const connection = await (dependencies?.connection ?? selectedCodexConnection)(credentialPrincipalId, selected.codexAccount);
  return codexConnectionIsActive(connection) && Boolean(connection?.secretLocator);
}
