import type { assertPreviewSlackSlotAdmission, listBindings, slackMemberRegistrySync } from "@puffle/memory";
import type { SlackChannelIdentity } from "./slack-workspace.ts";

export interface SlackMemberListInput {
  workspaceId?: string;
  cursor?: string;
  pageSize?: number;
  query?: string;
}

interface DirectoryCursor {
  workspaceId: string;
  sourceVersion: number;
  offset: number;
  query?: string;
}

function readCursor(value: string): DirectoryCursor | null {
  if (value.length > 1024) return null;
  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as DirectoryCursor;
    return cursor && typeof cursor.workspaceId === "string" && cursor.workspaceId.trim().length > 0 && cursor.workspaceId.length <= 255
      && (cursor.query === undefined || (typeof cursor.query === "string" && cursor.query.length <= 200))
      && Number.isSafeInteger(cursor.sourceVersion) && cursor.sourceVersion >= 0
      && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && cursor.offset <= 2_147_483_647 ? cursor : null;
  } catch {
    return null;
  }
}

/** Reads a bounded public directory page. It cannot create an identity mapping. */
export async function readSlackMembers(
  orgId: string,
  input: SlackMemberListInput,
  identity: SlackChannelIdentity | undefined,
  dependencies: {
    bindings?: typeof listBindings;
    snapshot?: typeof slackMemberRegistrySync;
    admitPreview?: typeof assertPreviewSlackSlotAdmission;
    now?: () => number;
  } = {}
) {
  const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
  const cursor = input.cursor === undefined ? undefined : readCursor(input.cursor);
  const limit = input.pageSize ?? 100;
  if (cursor === null || !Number.isInteger(limit) || limit < 1 || limit > 100) return unavailable("invalid_page");
  if (input.query !== undefined && (typeof input.query !== "string" || input.query.length > 200)) return unavailable("invalid_query");
  const query = (input.query ?? cursor?.query ?? "").trim().toLowerCase();
  if (cursor && query !== (cursor.query ?? "")) return unavailable("cursor_query_mismatch");
  const requested = input.workspaceId?.trim().toUpperCase() ?? cursor?.workspaceId.toUpperCase();
  if (cursor && requested !== cursor.workspaceId.toUpperCase()) return unavailable("cursor_workspace_mismatch");
  if (identity && (identity.tenantId !== orgId || (requested && requested !== identity.teamId.toUpperCase()))) {
    return unavailable("workspace_mismatch");
  }
  try {
    const memory = await import("@puffle/memory");
    let workspaceId: string;
    let workspaceName: string | null;
    if (identity?.kind === "preview-slot") {
      if (!await (dependencies.admitPreview ?? memory.assertPreviewSlackSlotAdmission)(identity)) return unavailable("workspace_unavailable");
      workspaceId = identity.teamId.toUpperCase();
      workspaceName = null;
    } else {
      const bindings = (await (dependencies.bindings ?? memory.listBindings)(orgId)).filter(binding => binding.channel === "slack");
      const wanted = identity?.teamId.toUpperCase() ?? requested;
      if (!wanted && bindings.length > 1) {
        return { status: "needs_selection" as const, workspaces: bindings.map(binding => ({ workspaceId: binding.externalId.toUpperCase(), workspaceName: binding.displayName ?? null })) };
      }
      const binding = wanted ? bindings.find(binding => binding.externalId.toUpperCase() === wanted) : bindings[0];
      if (!binding) return unavailable("workspace_unavailable");
      workspaceId = binding.externalId.toUpperCase();
      workspaceName = binding.displayName ?? null;
    }
    const offset = cursor?.offset ?? 0;
    const snapshot = await (dependencies.snapshot ?? memory.slackMemberRegistrySync)(orgId, workspaceId, { offset, limit, ...(query ? { query } : {}) });
    if (!snapshot) return unavailable("no_snapshot");
    if (identity?.kind === "preview-slot") {
      if (snapshot.previewSlotId !== identity.slotId || snapshot.previewEnvironmentId !== identity.environmentId
        || snapshot.previewGeneration !== identity.generation || snapshot.previewDeploymentId !== identity.deploymentId) return unavailable("workspace_unavailable");
    } else if (snapshot.previewSlotId !== null || snapshot.previewEnvironmentId !== null
      || snapshot.previewGeneration !== null || snapshot.previewDeploymentId !== null) return unavailable("workspace_unavailable");
    if (snapshot.directoryCompletedAt == null && snapshot.state !== "complete") {
      return unavailable(snapshot.failureCode === "slack_users_list_missing_scope" ? snapshot.failureCode
        : snapshot.failureCode === "missing_users_read_email_scope" ? "member_email_unavailable" : `sync_${snapshot.state}`);
    }
    if (cursor && cursor.sourceVersion !== snapshot.directorySourceVersion) return unavailable("snapshot_changed_restart_from_first_page");
    if (snapshot.members == null || snapshot.activeHumanCount === null || snapshot.directoryCompletedAt == null || snapshot.directorySourceVersion == null) return unavailable("no_directory_snapshot");
    const age = (dependencies.now ?? Date.now)() - snapshot.directoryCompletedAt.getTime();
    if (age < 0 || age > 5 * 60_000) return unavailable("stale_snapshot");
    const members = snapshot.members.map(member => ({
      slackUserId: member.slackUserId, displayName: member.displayName, realName: member.realName ?? null, isGuest: member.isGuest,
      isAdmin: typeof member.isAdmin === "boolean" ? member.isAdmin : null,
      isOwner: typeof member.isOwner === "boolean" ? member.isOwner : null,
      isPrimaryOwner: typeof member.isPrimaryOwner === "boolean" ? member.isPrimaryOwner : null
    }));
    const matchingMemberCount = snapshot.matchingMemberCount;
    if (matchingMemberCount == null || snapshot.breakdown == null) return unavailable("no_directory_summary");
    const nextOffset = offset + members.length;
    if (offset > matchingMemberCount || (members.length === 0 && nextOffset < matchingMemberCount)) return unavailable("invalid_page");
    return {
      status: "available" as const, workspaceId, workspaceName,
      activeHumanCount: snapshot.activeHumanCount, asOf: snapshot.directoryCompletedAt.toISOString(),
      definition: "Non-deactivated human Slack accounts, including guests and invited accounts; excludes bots and Slackbot.",
      query: query || null, matchingMemberCount, breakdown: snapshot.breakdown,
      members,
      nextCursor: nextOffset < matchingMemberCount
        ? Buffer.from(JSON.stringify({ workspaceId, sourceVersion: snapshot.directorySourceVersion, offset: nextOffset, query })).toString("base64url") : null
    };
  } catch {
    return unavailable("lookup_failed");
  }
}
