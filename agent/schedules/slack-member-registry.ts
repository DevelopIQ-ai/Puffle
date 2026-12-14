import {
  assertPreviewSlackSlotAdmission,
  listSlackMemberRegistrySyncs,
  type SlackMemberRegistrySync
} from "@puffle/memory";
import { defineSchedule } from "eve/schedules";
import { syncSlackMemberRegistry } from "../lib/slack-member-registry.ts";
import type { SlackChannelIdentity } from "../lib/slack-workspace.ts";
import { bounded, DEFAULT_TENANT_SWEEP_DEADLINE_MS } from "../lib/tenant-sweep.ts";

const JOB = "slack-member-registry";

type QueuedSlackMemberSync = SlackMemberRegistrySync & { tenantId: string; teamId: string };

function queuedIdentity(sync: QueuedSlackMemberSync): SlackChannelIdentity | undefined {
  if (sync.previewSlotId === null
    && sync.previewEnvironmentId === null
    && sync.previewGeneration === null
    && sync.previewDeploymentId === null) {
    return { kind: "generic", tenantId: sync.tenantId, teamId: sync.teamId };
  }
  if (sync.previewSlotId === null
    || sync.previewEnvironmentId === null
    || sync.previewGeneration === null
    || sync.previewDeploymentId === null) return undefined;
  return {
    kind: "preview-slot",
    slotId: sync.previewSlotId,
    tenantId: sync.tenantId,
    teamId: sync.teamId,
    environmentId: sync.previewEnvironmentId,
    generation: sync.previewGeneration,
    deploymentId: sync.previewDeploymentId
  };
}

export async function runSlackMemberRegistrySchedule(dependencies: {
  list?: typeof listSlackMemberRegistrySyncs;
  admitPreview?: typeof assertPreviewSlackSlotAdmission;
  sync?: typeof syncSlackMemberRegistry;
  deadlineMs?: number;
  log?: (line: string) => void;
} = {}): Promise<void> {
  const list = dependencies.list ?? listSlackMemberRegistrySyncs;
  const admitPreview = dependencies.admitPreview ?? assertPreviewSlackSlotAdmission;
  const syncMemberRegistry = dependencies.sync ?? syncSlackMemberRegistry;
  const deadlineMs = dependencies.deadlineMs ?? DEFAULT_TENANT_SWEEP_DEADLINE_MS;
  const log = dependencies.log ?? console.error;
  for (const queued of await list()) {
    // One queued item is the unit of work: a stall in admission or the sync
    // must not hold every item behind it for the rest of the invocation.
    const outcome = await bounded(async () => {
      const identity = queuedIdentity(queued);
      if (identity === undefined) return;
      if (identity.kind === "preview-slot") {
        let admitted = false;
        try {
          admitted = await admitPreview(identity);
        } catch {
          admitted = false;
        }
        if (!admitted) return;
      }
      // The queued version describes the old snapshot, not this new fetch.
      await syncMemberRegistry({
        identity,
        tenantId: queued.tenantId,
        teamId: queued.teamId,
        clerkOrganizationId: queued.clerkOrganizationId
      });
    }, deadlineMs);
    if (outcome === "timeout") {
      log(`${JOB}: tenant ${queued.tenantId} team ${queued.teamId} skipped timeout after ${Math.round(deadlineMs / 1000)}s`);
    }
  }
}

export default defineSchedule({
  cron: "* * * * *",
  async run() {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and this line names the schedule that was running when it died.
    console.error(`${JOB}: schedule started`);
    try {
      await runSlackMemberRegistrySchedule();
    } finally {
      console.error(`${JOB}: schedule finished`);
    }
  }
});
