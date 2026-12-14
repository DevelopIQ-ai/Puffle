/** Rough token estimate: ~4 bytes per token for English prose and common code. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(new TextEncoder().encode(text).length / 4));
}

/** Budget applied to the org instructions block. Warn at 80%; the runtime does not truncate. */
export const ORG_INSTRUCTIONS_TOKEN_BUDGET = 4_000;

/**
 * Maximum total tokens of org-skill bodies one session loads through `skill`
 * action load. Installed skills are always announced by name and description;
 * the budget bounds only the bodies pulled into the transcript, so a workspace
 * may enable more skills than one session can read at once.
 */
export const LOADED_SKILLS_TOKEN_BUDGET = 8_000;

/**
 * Maximum tokens the Workspace skills announcement spends listing enabled
 * skills (one "- name: description" line each). Over the cap the list is
 * truncated and the rest stay loadable by name.
 */
export const SKILLS_INDEX_TOKEN_BUDGET = 2_000;

/** True when tokens are within the warning threshold of the budget. */
export function nearTokenBudget(tokens: number, budget: number): boolean {
  return tokens >= budget * 0.8 && tokens < budget;
}

/** True when tokens meet or exceed the budget. */
export function overTokenBudget(tokens: number, budget: number): boolean {
  return tokens >= budget;
}
