import type { ExecutorProfile } from "@puffle/executor";

/** The first account id selected on a profile. */
export function selectedAccountId(profile: Pick<ExecutorProfile, "accounts">): string | null {
  for (const selection of Object.values(profile.accounts)) {
    const value = typeof selection === "string" ? selection : selection[0];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/**
 * The identity of one saved connection: its profile and the account selected
 * on it. A replaced connection, or the same profile switched to another
 * account, has a different identity. The inventory and restarted approvals
 * build it here so their comparison reads the same shape.
 */
export function executorConnectionIdentity(profileId: string, accountId: string): string {
  return `${profileId}:${accountId}`;
}
