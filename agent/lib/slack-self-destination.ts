import { listSlackDestinationsForMember, listSlackMemberWorkspaceSnapshots } from "@puffle/memory";
import type { ChannelMemberAuth } from "./channel-member.ts";
import type { OrgCaller } from "./org.ts";
import { syncSlackMemberRegistry, SLACK_MEMBER_SNAPSHOT_MAX_AGE_MS } from "./slack-member-registry.ts";

type Result = { ok: true; target: string; workspace: string }
  | { ok: false; code: string; message: string };

/** Resolves "me" from verified turn auth; no person identifier comes from the model. */
export async function resolveSlackSelfDestination(
  caller: OrgCaller,
  auth: ChannelMemberAuth | null | undefined,
  workspace?: string,
  dependencies: {
    lookup?: typeof listSlackDestinationsForMember;
    workspaces?: typeof listSlackMemberWorkspaceSnapshots;
    sync?: typeof syncSlackMemberRegistry;
    now?: () => number;
  } = {}
): Promise<Result> {
  const failed = (code: string, message: string): Result => ({ ok: false, code, message });
  if (caller.principalType !== "user" || auth?.principalType !== "user") {
    return failed("slack_self_requires_person", "Sending to yourself requires a signed-in person.");
  }
  // A verified Slack turn already identifies its sender and installation.
  const slack = auth.authenticator === "slack-webhook" ? /^slack:([^:]+):(U[A-Z0-9]{5,})$/u.exec(caller.principalId) : null;
  if (slack && (workspace === undefined || workspace.trim().toLowerCase() === slack[1]!.toLowerCase())) {
    return { ok: true, target: slack[2]!, workspace: slack[1]! };
  }
  if (auth.authenticator !== "clerk" || !caller.clerkUserId || !caller.clerkOrganizationId
    || caller.principalId !== `clerk:${caller.clerkUserId}`) {
    return failed("slack_self_identity_unavailable", "This turn has no verified web account linked to a Slack recipient. Use web chat or message Puffle in Slack.");
  }
  const lookup = dependencies.lookup ?? listSlackDestinationsForMember;
  const workspaces = dependencies.workspaces ?? listSlackMemberWorkspaceSnapshots;
  const sync = dependencies.sync ?? syncSlackMemberRegistry;
  const now = dependencies.now ?? Date.now;
  try {
    const select = <T extends { workspaceId: string }>(rows: T[]) => rows.filter(row =>
      workspace === undefined || row.workspaceId.toLowerCase() === workspace.trim().toLowerCase());
    const stale = (version: number | null) => version === null || now() - version > SLACK_MEMBER_SNAPSHOT_MAX_AGE_MS;
    const read = async () => {
      const [snapshots, destinations] = await Promise.all([
        workspaces(caller.orgId, caller.clerkOrganizationId!),
        lookup(caller.orgId, caller.clerkOrganizationId!, caller.clerkUserId!)
      ]);
      const selected = select(snapshots);
      return {
        snapshots: selected,
        matches: select(destinations).filter(row => selected.some(snapshot => snapshot.workspaceId.toLowerCase() === row.workspaceId.toLowerCase()))
      };
    };
    let { snapshots, matches } = await read();
    // Discover installations independently of successful member matches. A new,
    // unmatched or revoked account may become deliverable after one refresh.
    const refresh = snapshots.filter(snapshot => {
      const members = matches.filter(row => row.workspaceId.toLowerCase() === snapshot.workspaceId.toLowerCase());
      return snapshot.state !== "complete" || stale(snapshot.sourceVersion)
        || members.length !== 1 || members.some(row => stale(row.sourceVersion));
    });
    if (refresh.length > 0) {
      for (const { workspaceId: teamId } of refresh) {
        await sync({ tenantId: caller.orgId, teamId, clerkOrganizationId: caller.clerkOrganizationId });
      }
      ({ snapshots, matches } = await read());
      if (snapshots.some(row => row.state !== "complete" || stale(row.sourceVersion)) || matches.some(row => stale(row.sourceVersion))) {
        return failed("slack_member_registry_unavailable", "Your Slack account link could not be refreshed. Try again shortly.");
      }
    }
    if (matches.length === 0) {
      return failed("slack_self_not_linked", "No active Slack account is linked to your signed-in account in this workspace. Check that your verified Puffle email matches your Slack email and that Slack has finished syncing.");
    }
    if (new Set(matches.map(row => row.workspaceId.toUpperCase())).size !== matches.length) {
      return failed("slack_member_registry_unavailable", "Your Slack workspace has conflicting account links. Its directory needs to be reconciled before sending.");
    }
    if (matches.length > 1) {
      return failed("multiple_slack_workspaces", `Your account is linked in several Slack workspaces. Choose a workspace: ${matches.map(row => row.workspaceId).join(", ")}.`);
    }
    return { ok: true, target: matches[0]!.userId, workspace: matches[0]!.workspaceId };
  } catch {
    return failed("slack_member_registry_unavailable", "Your Slack account link could not be checked. Try again shortly.");
  }
}
