export const APPROVED_MEMBER_MAPPING = "approved";

export interface ChannelMemberAuth {
  authenticator?: string;
  principalId?: string;
  principalType?: string;
  attributes?: Readonly<Record<string, unknown>>;
}

export interface ResolvedChannelMember {
  provider: string;
  workspaceId: string;
  userId: string;
  /** Provider-sourced display name for transcript attribution. */
  displayName?: string | null;
  clerkUserId: string;
  clerkOrganizationId: string;
  clerkOrganizationRole: string;
  clerkOrganizationPermissions: string[];
}

export interface ChannelMemberAdapter {
  provider: string;
  authenticator: string;
  resolve(input: { orgId: string; auth: ChannelMemberAuth }): Promise<ResolvedChannelMember | null>;
}

const adapters = new Map<string, ChannelMemberAdapter>();

export function registerChannelMemberAdapter(adapter: ChannelMemberAdapter): void {
  adapters.set(adapter.authenticator, adapter);
}

export function memberAuthAttributes(member: ResolvedChannelMember): Record<string, string | string[]> {
  return {
    memberMapping: APPROVED_MEMBER_MAPPING,
    memberProvider: member.provider,
    memberWorkspaceId: member.workspaceId,
    memberUserId: member.userId,
    clerkUserId: member.clerkUserId,
    clerkOrganizationId: member.clerkOrganizationId,
    clerkOrganizationRole: member.clerkOrganizationRole,
    clerkOrganizationPermissions: member.clerkOrganizationPermissions,
    ...(typeof member.displayName === "string" && member.displayName.trim().length > 0
      ? { memberDisplayName: member.displayName.trim() }
      : {})
  };
}

/** Resolves a provider-backed member only through the session's authenticator. */
export async function resolveCurrentChannelMember(
  orgId: string,
  auth: ChannelMemberAuth | null | undefined,
  available = adapters
): Promise<ResolvedChannelMember | null> {
  if (auth?.authenticator === undefined) return null;
  const adapter = available.get(auth.authenticator);
  if (adapter === undefined) return null;
  try {
    const member = await adapter.resolve({ orgId, auth });
    if (member === null || member.provider !== adapter.provider) return null;
    return genericAttributesAgree(auth.attributes, member) ? member : null;
  } catch {
    return null;
  }
}

function genericAttributesAgree(attributes: Readonly<Record<string, unknown>> | undefined, member: ResolvedChannelMember): boolean {
  const values = [
    attributes?.memberMapping,
    attributes?.memberProvider,
    attributes?.memberWorkspaceId,
    attributes?.memberUserId
  ];
  if (values.every((value) => value === undefined)) return true;
  return attributes?.memberMapping === APPROVED_MEMBER_MAPPING
    && attributes.memberProvider === member.provider
    && attributes.memberWorkspaceId === member.workspaceId
    && attributes.memberUserId === member.userId;
}
