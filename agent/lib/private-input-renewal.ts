import * as memory from "@puffle/memory";
import { sessionComputerAdmissionEnabled } from "./computer.ts";
import { assertSessionComputerAdmission, withBilledBrowser } from "./direct-computer-billing.ts";
import { openSavedBrowserForOwner } from "./browser-saved-logins.ts";
import { sessionComputerIdentity } from "./sandbox-scope.ts";
import { withTenantBillingScope } from "./tenant-billing.ts";

export async function renewPrivateInputCard(input: { orgId: string; sessionId: string; principalId: string; endedId: string;
  memberCountry: string | null }): Promise<memory.PrivateInputRequest | null> {
  const { orgId, sessionId, principalId, endedId, memberCountry } = input;
  const owner = await memory.sessionComputerOwner(sessionId);
  if (owner === null || owner.tenantId !== orgId || !sessionComputerAdmissionEnabled()) return null;
  const identity = sessionComputerIdentity(orgId, sessionId, owner.generation);
  await assertSessionComputerAdmission(identity);
  const opened = await withBilledBrowser(identity, () => withTenantBillingScope(orgId, () =>
    openSavedBrowserForOwner({ orgId, sessionId, principalId }, memberCountry)));
  return memory.renewPrivateInput(orgId, sessionId, principalId, endedId, opened.browser.generation);
}
