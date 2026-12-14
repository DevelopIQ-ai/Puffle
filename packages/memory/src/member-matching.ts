export interface TrustedDirectoryMember {
  externalUserId: string;
  displayName?: string | null;
  email?: string | null;
  active: boolean;
}

export interface ClerkMemberCandidate {
  clerkUserId: string;
  clerkOrganizationId: string;
  email: string;
  role: string;
  permissions: string[];
  active: boolean;
}

export interface TrustedDirectoryMatch {
  externalUserId: string;
  displayName: string | null;
  email: string | null;
  active: boolean;
  clerkMember?: ClerkMemberCandidate;
}

/**
 * Matches trusted provider directory entries to one bound Clerk organization.
 * Both sides need exactly one active member for an email before a caller can
 * receive a persisted approval.
 */
export function matchTrustedDirectoryMembers(input: {
  clerkOrganizationId: string;
  members: readonly TrustedDirectoryMember[];
  clerkMembers: readonly ClerkMemberCandidate[];
}): TrustedDirectoryMatch[] {
  const clerkOrganizationId = requiredId(input.clerkOrganizationId, "clerkOrganizationId");
  const membersByEmail = new Map<string, number>();
  const clerkByEmail = new Map<string, ClerkMemberCandidate[]>();
  const memberIds = new Set<string>();

  for (const member of input.members) {
    const externalUserId = requiredId(member.externalUserId, "externalUserId");
    if (memberIds.has(externalUserId)) throw new Error("members contains a duplicate externalUserId");
    memberIds.add(externalUserId);
    const email = normalizedEmail(member.email);
    if (member.active && email !== null) membersByEmail.set(email, (membersByEmail.get(email) ?? 0) + 1);
  }

  for (const member of input.clerkMembers) {
    if (member.clerkOrganizationId !== clerkOrganizationId) {
      throw new Error("Clerk member does not match the verified organization");
    }
    const email = normalizedEmail(member.email);
    if (!member.active || email === null) continue;
    const matches = clerkByEmail.get(email) ?? [];
    matches.push(member);
    clerkByEmail.set(email, matches);
  }

  return input.members.map((member) => {
    const externalUserId = requiredId(member.externalUserId, "externalUserId");
    const email = normalizedEmail(member.email);
    const matches = email === null || membersByEmail.get(email) !== 1 ? [] : clerkByEmail.get(email) ?? [];
    const clerkMember = member.active && matches.length === 1 ? matches[0] : undefined;
    return {
      externalUserId,
      displayName: member.displayName?.trim() || null,
      email,
      active: member.active,
      ...(clerkMember === undefined ? {} : { clerkMember })
    };
  });
}

function requiredId(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 255) throw new Error(`${label} is required`);
  return normalized;
}

function normalizedEmail(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? "";
  return normalized.length > 0 ? normalized : null;
}
