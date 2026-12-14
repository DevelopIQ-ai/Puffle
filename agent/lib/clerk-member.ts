import { accountDirectoryConfigured, accountMembershipPage } from "./account-directory.ts";
import { authProvider, selfhostClerkPermissions, selfhostClerkRole } from "./auth-provider.ts";

export const MEMBER_LIVE_CHECK_TIMEOUT_MS = 2_000;

export interface ClerkMembership {
  role: string;
  permissions: string[];
}

interface ClerkMembershipPage {
  data: Array<{ organization: { id: string }; role: string; permissions?: string[] }>;
}

export async function findCurrentClerkMembership(
  input: { clerkUserId: string; clerkOrganizationId: string },
  dependencies: {
    list?: (offset: number) => Promise<ClerkMembershipPage>;
    timeoutMs?: number;
  } = {}
): Promise<ClerkMembership | null> {
  if (authProvider() === "selfhost") {
    const { selfhostMember } = await import("@puffle/memory");
    const member = await selfhostMember(input.clerkOrganizationId, input.clerkUserId);
    return member === null ? null : { role: selfhostClerkRole(member.role), permissions: selfhostClerkPermissions(member.role) };
  }
  if (!dependencies.list && !accountDirectoryConfigured()) return null;
  const list = dependencies.list ?? ((offset: number) =>
    accountMembershipPage(input.clerkUserId, offset)
  );
  const timeoutMs = dependencies.timeoutMs ?? MEMBER_LIVE_CHECK_TIMEOUT_MS;
  for (let offset = 0; ; offset += 100) {
    const page = await withTimeout(list(offset), timeoutMs);
    const current = page.data.find((membership) => membership.organization.id === input.clerkOrganizationId);
    if (current !== undefined) return { role: current.role, permissions: current.permissions ?? [] };
    if (page.data.length < 100) return null;
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("clerk_membership_timeout")), timeoutMs);
    void work.then(resolve, reject).finally(() => clearTimeout(timeout));
  });
}
