import { dismissMemberTourHints, memberTourHints } from "@puffle/memory";

import { canManageOrgConfig, type ConsoleCaller } from "./console";

export interface ProductTourState {
  /** Whether this member also gets the tips for setting up the workspace. */
  canManage: boolean;
  /** The tips this member has already closed in this workspace. */
  dismissed: string[];
}

/**
 * The role decides which tips a member is shown, never what they may do: every
 * page still checks the verified caller on its own. It is read here, from the
 * same Clerk claims the rest of the console trusts, so the browser is not
 * asked to work out who is an admin.
 */
export async function productTourState(caller: ConsoleCaller): Promise<ProductTourState> {
  return {
    canManage: canManageOrgConfig(caller),
    dismissed: await memberTourHints(caller.orgId, caller.userId)
  };
}

export async function dismissProductTourHints(
  caller: ConsoleCaller,
  hintIds: readonly string[]
): Promise<ProductTourState> {
  return {
    canManage: canManageOrgConfig(caller),
    dismissed: await dismissMemberTourHints(caller.orgId, caller.userId, hintIds)
  };
}
