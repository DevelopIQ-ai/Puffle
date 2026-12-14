// Self-host keeps its accounts in its own database, and every caller reads them
// before it would ever reach a hosted account directory. Replaces
// account-directory.ts in the self-host copy.

import type { AccountEmail, AccountMembershipPage, AccountUser, OrganizationAdmin, OrganizationMembershipPage } from "./account-directory-types.ts";

export type { AccountEmail, AccountMembershipPage, AccountUser, OrganizationAdmin, OrganizationMembershipPage } from "./account-directory-types.ts";

function unavailable(): never {
  throw new Error("account_directory_unavailable");
}

export function accountDirectoryConfigured(): boolean {
  return false;
}

export async function accountUser(_userId: string): Promise<AccountUser> {
  return unavailable();
}

export async function accountOrganizationName(_organizationId: string): Promise<string> {
  return unavailable();
}

export async function accountMembershipPage(_userId: string, _offset: number): Promise<AccountMembershipPage> {
  return unavailable();
}

export async function organizationMembershipPage(_organizationId: string, _offset: number): Promise<OrganizationMembershipPage> {
  return unavailable();
}

export function organizationAdmin(): OrganizationAdmin {
  return unavailable();
}
