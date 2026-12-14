import { byokModelProvider, isByokModelChoice, isPersonalClaudeModelChoice, isPersonalCodexModelChoice, normalizePuffleModel, type ByokProvider } from "@puffle/memory";

export type GoalModeModelEligibility = "eligible" | "model_changed" | "codex_unavailable";

/** Goal uses the member's existing model path; personal connections must be live. */
export async function goalModeModelEligibility(input: {
  orgId: string;
  clerkUserId: string;
  clerkOrganizationId: string;
  memberModelChoice(orgId: string, clerkUserId: string): Promise<string | null>;
  /** Whether the Codex account this member selected in Models can serve them. */
  userCodexIsLinked(clerkUserId: string, member: { orgId: string; clerkOrganizationId: string }): Promise<boolean>;
  userClaudeIsLinked(clerkUserId: string): Promise<boolean>;
  memberByokProviders(clerkUserId: string): Promise<ByokProvider[]>;
}): Promise<GoalModeModelEligibility> {
  const choice = await input.memberModelChoice(input.orgId, input.clerkUserId);
  if (isPersonalCodexModelChoice(choice)) {
    return await input.userCodexIsLinked(input.clerkUserId, { orgId: input.orgId, clerkOrganizationId: input.clerkOrganizationId }) ? "eligible" : "codex_unavailable";
  }
  // A Claude subscription serves Goal turns like any member connection; once
  // it is disconnected the member has to choose a model again.
  if (isPersonalClaudeModelChoice(choice)) {
    return await input.userClaudeIsLinked(input.clerkUserId) ? "eligible" : "model_changed";
  }
  if (isByokModelChoice(choice)) {
    return (await input.memberByokProviders(input.clerkUserId)).includes(byokModelProvider(choice)) ? "eligible" : "model_changed";
  }
  return choice === null || normalizePuffleModel(choice) !== undefined ? "eligible" : "model_changed";
}
