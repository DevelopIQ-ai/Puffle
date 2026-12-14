import { sessionComputerCutoverActive } from "@puffle/memory";
import { withTenantBillingScope } from "./tenant-billing";

/**
 * How long one organization's active cutover is trusted without asking its
 * database again. The flag only ever turns on in production, so this bounds a
 * re-provisioned tenant rather than a flag turning off.
 */
export const CUTOVER_ACTIVE_TTL_MS = 5 * 60 * 1_000;

const activeUntil = new Map<string, number>();

/**
 * Whether the organization's keyed session-computer schema is live.
 *
 * The sandbox asks this before every attach and before every file read, write
 * and command, which made it a tenant query on each of them. Only an active
 * answer is kept: an inactive or failed read is asked again next time, so a
 * tenant whose cutover lands is admitted on its next attach.
 */
export async function sessionComputerCutoverActiveFor(
  orgId: string,
  read: (orgId: string) => Promise<boolean> = (id) => withTenantBillingScope(id, sessionComputerCutoverActive),
  now: () => number = Date.now
): Promise<boolean> {
  const until = activeUntil.get(orgId);
  if (until !== undefined && until > now()) return true;
  activeUntil.delete(orgId);
  const active = await read(orgId);
  if (active) activeUntil.set(orgId, now() + CUTOVER_ACTIVE_TTL_MS);
  return active;
}

/** Test seam: forget every cached answer. */
export function clearSessionComputerCutoverCache(): void {
  activeUntil.clear();
}
