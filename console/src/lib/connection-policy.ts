/**
 * How many accounts each plugin may hold, per audience.
 *
 * The rule for every plugin: at most one account for the whole organization,
 * and as many personal accounts as each person wants. A plugin whose provider
 * cannot work that way gets its own entry below, so the limit lives in one
 * place instead of in `slug === ...` checks spread across the pages.
 */

export type ConnectionAudience = "workspace" | "personal";

export interface ConnectionPolicy {
  /** Accounts shared with everyone: at most one, or none at all. */
  workspace: "one" | "none";
  /** Accounts a person connects for themselves: any number, one each, or none. */
  personal: "many" | "one" | "none";
}

export const DEFAULT_CONNECTION_POLICY: ConnectionPolicy = { workspace: "one", personal: "many" };

/**
 * The plugins that differ from the default, and why. Add a plugin here to gate
 * it, e.g. `{ workspace: "one", personal: "none" }` for one that should only
 * ever be connected once, for the organization.
 */
const POLICIES: Readonly<Record<string, ConnectionPolicy>> = {
  // Slack tools use the requesting person's account. Bot messaging lives under Channels.
  slack: { workspace: "none", personal: "many" },
  // A person's own ChatGPT/Codex subscription runs their models: one each, never shared.
  codex: { workspace: "none", personal: "one" }
};

export function connectionPolicy(slug: string): ConnectionPolicy {
  return Object.hasOwn(POLICIES, slug) ? POLICIES[slug] : DEFAULT_CONNECTION_POLICY;
}

/** Whether a plugin connects for this audience at all. */
export function allowsAudience(slug: string, audience: ConnectionAudience): boolean {
  return connectionPolicy(slug)[audience] !== "none";
}

/**
 * Whether one more account may be added for this audience, given how many are
 * already held: the organization's accounts, or the caller's own personal ones.
 */
export function canAddAccount(slug: string, audience: ConnectionAudience, held: number): boolean {
  const limit = connectionPolicy(slug)[audience];
  if (limit === "none") return false;
  if (limit === "one") return held === 0;
  return true;
}
