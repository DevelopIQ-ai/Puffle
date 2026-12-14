import { accountDirectoryConfigured, accountUser, organizationMembershipPage } from "./account-directory.ts";
import {
  channelSecret,
  recordSlackMemberCandidates,
  recordSlackMemberDirectory,
  recordSlackMemberRegistrySync,
  tenantForBinding,
  updateSlackMemberClerkSnapshot,
  type ClerkOrganizationMember,
  type SlackDirectoryMember,
  type SlackMemberSummary
} from "@puffle/memory";
import { verifiedPrimaryEmail } from "./internal-access.ts";
import { findCurrentClerkMembership } from "./clerk-member.ts";
import { authProvider, selfhostClerkPermissions, selfhostClerkRole } from "./auth-provider.ts";
import { slackApi } from "./slack-api.ts";
import {
  genericSlackTokenForIdentity,
  slackTokenForIdentity,
  type SlackChannelIdentity
} from "./slack-workspace.ts";

export const SLACK_MEMBER_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;

interface SlackUsersPage {
  ok?: boolean;
  error?: string;
  needed?: string;
  members?: Array<{ id?: string; name?: string; real_name?: string; deleted?: boolean; is_bot?: boolean; is_admin?: boolean; is_owner?: boolean; is_primary_owner?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean; profile?: { email?: string; display_name?: string; real_name?: string } }>;
  response_metadata?: { next_cursor?: string };
}

interface SlackMemberSyncDependencies {
  genericToken?: (identity: Extract<SlackChannelIdentity, { kind: "generic" }>) => Promise<string>;
  previewToken?: (identity: Extract<SlackChannelIdentity, { kind: "preview-slot" }>) => Promise<string>;
  resolveGenericTenant?: typeof tenantForBinding;
  genericChannelSecret?: typeof channelSecret;
  api?: typeof slackApi;
  recordSync?: typeof recordSlackMemberRegistrySync;
  recordCandidates?: typeof recordSlackMemberCandidates;
  recordDirectory?: typeof recordSlackMemberDirectory;
}

type SlackMemberSyncInput = {
  identity?: SlackChannelIdentity;
  tenantId: string;
  teamId: string;
  clerkOrganizationId: string | null | undefined;
  sourceVersion?: number;
};

function syncIdentity(input: SlackMemberSyncInput): SlackChannelIdentity {
  if (input.identity !== undefined
    && (input.identity.tenantId !== input.tenantId || input.identity.teamId !== input.teamId)) {
    throw new Error("Slack member sync identity does not match its queue record");
  }
  return input.identity ?? { kind: "generic", tenantId: input.tenantId, teamId: input.teamId };
}

function previewSyncFields(identity: SlackChannelIdentity): {
  previewSlotId?: Extract<SlackChannelIdentity, { kind: "preview-slot" }>["slotId"];
  previewEnvironmentId?: string;
  previewGeneration?: number;
  previewDeploymentId?: string;
} {
  return identity.kind === "preview-slot" ? {
    previewSlotId: identity.slotId,
    previewEnvironmentId: identity.environmentId,
    previewGeneration: identity.generation,
    previewDeploymentId: identity.deploymentId
  } : {};
}

/** Revalidates a stale approved mapping against Clerk before it reaches a tool. */
export async function refreshSlackMemberSnapshot(input: {
  tenantId: string;
  clerkUserId: string;
  clerkOrganizationId: string;
}): Promise<{ role: string; permissions: string[] } | null> {
  try {
    const current = await findCurrentClerkMembership(input);
    if (current === null) {
      await updateSlackMemberClerkSnapshot({ ...input, role: "org:member", permissions: [], active: false, sourceVersion: Date.now() });
      return null;
    }
    await updateSlackMemberClerkSnapshot({ ...input, ...current, active: true, sourceVersion: Date.now() });
    return current;
  } catch {
    return null;
  }
}

/** Refreshes one bound workspace without making installation or inbound Slack wait. */
export async function syncSlackMemberRegistry(
  input: SlackMemberSyncInput,
  dependencies: SlackMemberSyncDependencies = {}
): Promise<void> {
  const identity = syncIdentity(input);
  const version = input.sourceVersion ?? Date.now();
  const recordSync = dependencies.recordSync ?? recordSlackMemberRegistrySync;
  const recordCandidates = dependencies.recordCandidates ?? recordSlackMemberCandidates;
  const identityFields = previewSyncFields(identity);
  try {
    const token = await slackTokenForIdentity(identity, {
      genericToken: dependencies.genericToken ?? (generic => genericSlackTokenForIdentity(generic, {
        tenantForBinding: dependencies.resolveGenericTenant ?? tenantForBinding,
        channelSecret: dependencies.genericChannelSecret ?? channelSecret
      })),
      previewToken: dependencies.previewToken ?? (async preview => {
        const { previewSlackTokenForIdentity } = await import("../channels/slack.ts");
        return previewSlackTokenForIdentity(preview);
      })
    });
    const request = dependencies.api ?? slackApi;
    const slackMembers: SlackDirectoryMember[] = [];
    const activeHumans = new Map<string, SlackMemberSummary>();
    let missingEmail = false;
    for (let cursor: string | undefined; ; ) {
      const page = await request<SlackUsersPage>(token, "users.list", { limit: 200, ...(cursor ? { cursor } : {}) });
      if (page.ok !== true || !Array.isArray(page.members)) {
        throw new Error(page.error === "missing_scope" ? "slack_users_list_missing_scope" : "slack_users_list_failed");
      }
      for (const user of page.members ?? []) {
        // The public directory includes guests without granting them a Clerk mapping.
        if (user.id && user.id !== "USLACKBOT" && !user.is_bot && user.deleted !== true) {
          activeHumans.set(user.id, {
            slackUserId: user.id,
            displayName: (user.profile?.display_name?.trim() || user.real_name?.trim() || user.profile?.real_name?.trim() || user.name?.trim() || user.id).slice(0, 200),
            realName: (user.real_name?.trim() || user.profile?.real_name?.trim() || "").slice(0, 200) || null,
            isGuest: user.is_restricted === true || user.is_ultra_restricted === true,
            isAdmin: typeof user.is_admin === "boolean" ? user.is_admin : null,
            isOwner: typeof user.is_owner === "boolean" ? user.is_owner : null,
            isPrimaryOwner: typeof user.is_primary_owner === "boolean" ? user.is_primary_owner : null
          });
        }
        if (!user.id || user.id === "USLACKBOT" || user.is_bot || user.is_restricted || user.is_ultra_restricted) continue;
        const email = user.profile?.email?.trim() || null;
        if (user.deleted !== true && email === null) missingEmail = true;
        slackMembers.push({ slackUserId: user.id, displayName: user.real_name ?? null, email, active: user.deleted !== true });
      }
      cursor = page.response_metadata?.next_cursor?.trim() || undefined;
      if (!cursor) break;
    }
    // Publish only after every Slack page succeeds. Clerk/email matching cannot hide this snapshot.
    await (dependencies.recordDirectory ?? recordSlackMemberDirectory)({
      tenantId: identity.tenantId, teamId: identity.teamId, clerkOrganizationId: input.clerkOrganizationId ?? undefined,
      sourceVersion: version, members: [...activeHumans.values()].sort((a, b) => a.slackUserId.localeCompare(b.slackUserId)),
      ...identityFields
    });
    if (!input.clerkOrganizationId) throw new Error("missing_clerk_organization");
    if (missingEmail) throw new Error("missing_users_read_email_scope");
    const clerkMembers: ClerkOrganizationMember[] = [];
    if (authProvider() === "selfhost") {
      const { selfhostOrganizationMembers } = await import("@puffle/memory");
      for (const member of await selfhostOrganizationMembers(input.clerkOrganizationId)) {
        if (!member.emailVerified) continue;
        clerkMembers.push({ clerkUserId: member.userId, clerkOrganizationId: input.clerkOrganizationId, email: member.email,
          role: selfhostClerkRole(member.role), permissions: selfhostClerkPermissions(member.role), active: true });
      }
    } else {
      if (!accountDirectoryConfigured()) throw new Error("missing_clerk_secret");
      for (let offset = 0; ; offset += 100) {
        const page = await organizationMembershipPage(input.clerkOrganizationId, offset);
        for (const membership of page.data) {
          const clerkUserId = membership.publicUserData?.userId;
          if (!clerkUserId) continue;
          const user = await accountUser(clerkUserId);
          const email = verifiedPrimaryEmail(user);
          if (email === null) continue;
          clerkMembers.push({ clerkUserId, clerkOrganizationId: input.clerkOrganizationId, email, role: membership.role, permissions: membership.permissions ?? [], active: true });
        }
        if (page.data.length < 100) break;
      }
    }
    await recordCandidates({
      tenantId: identity.tenantId,
      teamId: identity.teamId,
      clerkOrganizationId: input.clerkOrganizationId,
      sourceVersion: version,
      slackMembers,
      clerkMembers,
      ...identityFields
    });
  } catch (cause) {
    await recordSync({
      tenantId: identity.tenantId, teamId: identity.teamId, clerkOrganizationId: input.clerkOrganizationId ?? undefined,
      state: "failed", sourceVersion: version,
      failureCode: cause instanceof Error ? cause.message.slice(0, 120) : "sync_failed",
      ...identityFields
    });
  }
}
