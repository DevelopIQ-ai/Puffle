import { resolveApprovedSlackMember } from "@puffle/memory";
import {
  APPROVED_MEMBER_MAPPING,
  registerChannelMemberAdapter,
  type ChannelMemberAdapter,
  type ChannelMemberAuth,
  type ResolvedChannelMember
} from "./channel-member.ts";
import { refreshSlackMemberSnapshot, SLACK_MEMBER_SNAPSHOT_MAX_AGE_MS } from "./slack-member-registry.ts";

function slackIdentity(auth: ChannelMemberAuth): { workspaceId: string; userId: string } | null {
  if (auth.authenticator !== "slack-webhook" || typeof auth.principalId !== "string") return null;
  const match = /^slack:([^:]+):([^:]+)$/u.exec(auth.principalId);
  return match === null ? null : { workspaceId: match[1]!, userId: match[2]! };
}

function slackAttributesAgree(attributes: Readonly<Record<string, unknown>> | undefined, identity: { workspaceId: string; userId: string }): boolean {
  const hasLegacy = attributes?.slackMemberMapping !== undefined || attributes?.slackMemberTeamId !== undefined;
  if (!hasLegacy) return true;
  return (attributes?.slackMemberMapping === true || attributes?.slackMemberMapping === APPROVED_MEMBER_MAPPING)
    && attributes?.slackMemberTeamId === identity.workspaceId;
}

export function createSlackMemberAdapter(dependencies: {
  resolve?: typeof resolveApprovedSlackMember;
  refresh?: typeof refreshSlackMemberSnapshot;
  now?: () => number;
} = {}): ChannelMemberAdapter {
  const resolve = dependencies.resolve ?? resolveApprovedSlackMember;
  const refresh = dependencies.refresh ?? refreshSlackMemberSnapshot;
  const now = dependencies.now ?? Date.now;
  return {
    provider: "slack",
    authenticator: "slack-webhook",
    async resolve(input) {
      const identity = slackIdentity(input.auth);
      if (identity === null || !slackAttributesAgree(input.auth.attributes, identity)) return null;
      const member = await resolve(input.orgId, identity.workspaceId, identity.userId);
      if (member === null || member.clerkUserId === null || member.clerkOrganizationId === null || member.clerkRole === null) return null;
      const stale = now() - member.clerkSourceVersion > SLACK_MEMBER_SNAPSHOT_MAX_AGE_MS;
      const current = stale
        ? await refresh({ tenantId: input.orgId, clerkUserId: member.clerkUserId, clerkOrganizationId: member.clerkOrganizationId })
        : { role: member.clerkRole, permissions: member.clerkPermissions };
      if (current === null) return null;
      return {
        provider: "slack",
        workspaceId: identity.workspaceId,
        userId: identity.userId,
        displayName: member.displayName,
        clerkUserId: member.clerkUserId,
        clerkOrganizationId: member.clerkOrganizationId,
        clerkOrganizationRole: current.role,
        clerkOrganizationPermissions: current.permissions
      } satisfies ResolvedChannelMember;
    }
  };
}

export const slackMemberAdapter = createSlackMemberAdapter();
registerChannelMemberAdapter(slackMemberAdapter);
