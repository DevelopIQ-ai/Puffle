import { firstServingModelAccount, resolveUserModelAccount } from "@puffle/memory";

/**
 * Whether this member's Claude subscription can serve a turn right now. The
 * credential is a user-global control-plane record keyed by the verified
 * Clerk principal, so no organization is involved in the lookup. Any one of
 * their Claude accounts that can serve counts.
 */
export async function userClaudeIsLinked(principalId: string): Promise<boolean> {
  const connection = await firstServingModelAccount(principalId, "claude");
  return connection?.status === "active" && connection.secretLocator !== null;
}

/**
 * Whether the Claude account a member selected in Models for this organization
 * can serve, read as the router reads it: exactly that account (or their
 * first one with no pick), never a different one.
 */
export async function memberSelectedClaudeIsLinked(orgId: string, principalId: string): Promise<boolean> {
  const { memberModelSelectionForUpdate } = await import("./model-choice.ts");
  const { claudeAccount } = await memberModelSelectionForUpdate(orgId, principalId);
  const connection = await resolveUserModelAccount(principalId, "claude", claudeAccount);
  return connection?.status === "active" && connection.secretLocator !== null;
}
