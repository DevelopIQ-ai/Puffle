// Self-host keeps its organization in the local account store. Replaces organization.ts in the self-host copy.
import type { ConsoleCaller, ConsolePerson } from "./console";
import { OrgDirectoryError } from "./clerk-errors";
import { sortMembers, type OrgDirectory, type OrgInvitation, type OrgMember, type OrgMemberRole } from "./organization-directory";
import type { UsageMemberIdentity } from "../../../../agent/lib/organization-management";

export { OrgDirectoryError } from "./clerk-errors";
export { roleLabel, parseRole, parseEmail, describeMember, describeInvitation, sortMembers, parseOrgName, clerkErrorMessage } from "./organization-directory";
export type { OrgMemberRole, OrgMember, OrgInvitation, OrgDirectory } from "./organization-directory";
export type { UsageMemberIdentity } from "../../../../agent/lib/organization-management";

function unsupported(): never {
  throw new OrgDirectoryError("unsupported", 403);
}

async function directory(caller: ConsoleCaller, includeInvitations = true): Promise<OrgDirectory> {
  return (await import("./selfhost/organization")).selfhostDirectoryData(caller, includeInvitations);
}

export async function pendingInvitations(caller: ConsoleCaller, canManage: boolean): Promise<OrgInvitation[]> {
  return canManage ? (await directory(caller)).invitations : [];
}

// The local store holds no cached copy, so a fresh read is the same read.
export async function orgDirectory(caller: ConsoleCaller, canManage: boolean, _options: { fresh?: boolean } = {}): Promise<OrgDirectory> {
  return directory(caller, canManage);
}

export async function organizationMembers(caller: ConsoleCaller, _options: { fresh?: boolean } = {}): Promise<OrgMember[]> {
  return sortMembers((await directory(caller, false)).members);
}

export async function usageMemberIdentities(caller: ConsoleCaller, includeAllMembers: boolean): Promise<UsageMemberIdentity[]> {
  return (await organizationMembers(caller))
    .filter(member => includeAllMembers || member.userId === caller.userId)
    .filter(member => member.userId.length > 0)
    .map(({ userId, name }) => ({ userId, name }));
}

export async function organizationMemberUserIds(caller: ConsoleCaller): Promise<string[]> {
  return (await organizationMembers(caller)).map(member => member.userId);
}

export async function inviteMember(_caller: ConsoleCaller, _email: string, _role: OrgMemberRole): Promise<void> {
  unsupported();
}

export async function revokeInvitation(_caller: ConsoleCaller, _invitationId: string): Promise<void> {
  unsupported();
}

export async function removeMember(_caller: ConsoleCaller, _userId: string): Promise<void> {
  unsupported();
}

export async function companyOrganizationForPerson(person: ConsolePerson): Promise<string | null> {
  return person.clerkOrgId ?? null;
}

export async function createOrganizationForPerson(_person: ConsolePerson, _name: string): Promise<string> {
  return unsupported();
}

export async function ensureOrganizationLogo(_caller: ConsoleCaller): Promise<boolean> {
  return false;
}

export async function ensureProfilePicture(_userId: string): Promise<boolean> {
  return false;
}

export async function renameOrganization(_caller: ConsoleCaller, _name: string): Promise<void> {
  unsupported();
}

export async function setOrganizationLogo(_caller: ConsoleCaller, _file: File): Promise<void> {
  unsupported();
}

export async function removeOrganizationLogo(_caller: ConsoleCaller): Promise<void> {
  unsupported();
}

export async function deleteOrganization(_caller: ConsoleCaller, _confirmation: unknown, _tenantId: string): Promise<void> {
  unsupported();
}
