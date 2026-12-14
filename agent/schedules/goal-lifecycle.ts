import {
  claimTranscriptProjectionRecovery,
  listActiveTenants,
  recoverConsoleChatGoalDispatches,
  recoverConsoleChatGoalEvaluations,
  rescheduleTranscriptProjectionRecovery,
  TERMINAL_TURN_PROJECTION_VERSION,
  withTenant,
  type Tenant,
  type TranscriptProjectionRecoveryClaim
} from "@puffle/memory";
import { defineSchedule } from "eve/schedules";
import { drainGoalLifecycleInbox } from "../hooks/goal-lifecycle.ts";
import { consoleEnvironment } from "../lib/console-store.ts";
import { eveInternalHost } from "../lib/eve-internal-connection.ts";
import { sweepTenants } from "../lib/tenant-sweep.ts";
import { recoverTranscriptProjectionClaim, transcriptHistorySourceOwned } from "../lib/transcript-projection-recovery.ts";

export const MAX_TRANSCRIPT_RECOVERIES_PER_RUN = 2;
const TRANSCRIPT_RECOVERY_LEASE_SECONDS = 3 * 60;

type ClaimedRecovery = Tenant & { readonly claim: TranscriptProjectionRecoveryClaim };

/** Rotates the first tenant each minute so a small global cap cannot starve later tenants. */
export function rotateTenantsForMinute<T>(tenants: readonly T[], now = new Date()): T[] {
  if (tenants.length < 2) return [...tenants];
  const offset = Math.floor(now.getTime() / 60_000) % tenants.length;
  return [...tenants.slice(offset), ...tenants.slice(0, offset)];
}

/** Recovery entrypoint for startup/scheduled invocation. Leased inbox work is safe to repeat. */
export async function recoverGoalLifecycleEvents(limitPerTenant = 100): Promise<number> {
  let drained = 0;
  const host = eveInternalHost();
  const transcriptClaims: ClaimedRecovery[] = [];
  const tenants = rotateTenantsForMinute(await listActiveTenants());
  await sweepTenants("goal-lifecycle", tenants, async (tenant) => {
    drained += await withTenant(tenant, async () => {
      const inbox = await drainGoalLifecycleInbox(tenant.tenantId, limitPerTenant);
      const dispatches = await recoverConsoleChatGoalDispatches({ limit: limitPerTenant });
      const evaluations = await recoverConsoleChatGoalEvaluations({ limit: limitPerTenant });
      if (host !== null && transcriptClaims.length < MAX_TRANSCRIPT_RECOVERIES_PER_RUN) {
        const claim = await claimTranscriptProjectionRecovery({
          orgId: tenant.tenantId,
          environment: consoleEnvironment(),
          projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
          leaseSeconds: TRANSCRIPT_RECOVERY_LEASE_SECONDS
        });
        if (claim !== null) {
          if (await transcriptHistorySourceOwned(claim)) transcriptClaims.push({ ...tenant, claim });
          else {
            await rescheduleTranscriptProjectionRecovery({ ...claim, retryAfterSeconds: 30 * 60, failed: true });
            console.warn("transcript-recovery: source ownership unavailable");
          }
        }
      }
      return inbox + dispatches + evaluations;
    });
  }, { log: console.warn });
  if (host !== null && transcriptClaims.length > 0) {
    const outcomes = { cleared: 0, deferred: 0, progressed: 0 };
    await sweepTenants("transcript-recovery", transcriptClaims, async (item) => {
      const outcome = await withTenant(item, () => recoverTranscriptProjectionClaim(item.claim, { host }));
      outcomes[outcome] += 1;
    }, { log: console.warn });
    console.info(
      `transcript-recovery: completed claimed=${transcriptClaims.length} progressed=${outcomes.progressed} deferred=${outcomes.deferred} cleared=${outcomes.cleared}`
    );
  }
  return drained;
}

export default defineSchedule({
  cron: "* * * * *",
  async run() {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and this line names the schedule that was running when it died.
    console.error("goal-lifecycle: schedule started");
    try {
      await recoverGoalLifecycleEvents();
    } finally {
      console.error("goal-lifecycle: schedule finished");
    }
  }
});
