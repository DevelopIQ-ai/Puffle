import { listActiveTenants, releaseTenant, withActiveTenant, withTenant } from "@puffle/memory";
import { defineSchedule, type ScheduleRunHandler } from "eve/schedules";
import { dreamTenant, type DreamReport } from "../lib/memory-dreamer.ts";
import { retryPendingMemoryExtraction } from "../lib/memory-extractor.ts";

interface SweepSummary {
  processed: number;
  skipped: number;
  failed: number;
  changed: number;
}

/** Failure messages can contain credentials, so logs use a fixed category instead. */
function safeErrorCode(_error: unknown): string {
  return "error";
}

function describe(report: DreamReport): string {
  return `${report.package} files=${report.files} proposed=${report.proposed} written=${report.written.length} unchanged=${report.unchanged.length} conflicts=${report.conflicts.length} refused=${report.refused.length}`;
}

/**
 * The nightly dreamer. The control plane decides which tenant databases are
 * eligible; each review then runs entirely in that tenant's own scope, one
 * package at a time. The active-tenant lock closes the suspension and
 * reconfiguration race from the discovery snapshot.
 */
export const runMemorySweep: ScheduleRunHandler = async () => {
  const summary: SweepSummary = { processed: 0, skipped: 0, failed: 0, changed: 0 };
  const tenants = await listActiveTenants();

  for (const snapshot of tenants) {
    try {
      await retryPendingMemoryExtraction(snapshot.tenantId).catch(() => {
        console.error(`memory-sweep: tenant ${snapshot.tenantId} extraction retry deferred`);
      });
      const reports = await withActiveTenant(snapshot.tenantId, async (tenant) =>
        withTenant(tenant, async () => dreamTenant(tenant.tenantId))
      );
      if (reports === null) {
        summary.skipped += 1;
        console.log(`memory-sweep: tenant ${snapshot.tenantId} skipped`);
        continue;
      }
      summary.processed += 1;
      const changed = reports.filter((report) => report.written.length > 0);
      if (changed.length > 0) summary.changed += 1;
      for (const report of reports) {
        if (report.skipped) continue;
        console.log(`memory-sweep: tenant ${snapshot.tenantId} ${describe(report)}`);
      }
    } catch (error) {
      summary.failed += 1;
      console.error(`memory-sweep: tenant ${snapshot.tenantId} failed (${safeErrorCode(error)})`);
    } finally {
      await releaseTenant(snapshot);
    }
  }

  console.log(
    `memory-sweep: completed processed=${summary.processed} skipped=${summary.skipped} failed=${summary.failed} changed=${summary.changed}`
  );
};

export default defineSchedule({
  cron: "10 2 * * *",
  async run(args) {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and the missing "finished" names the schedule that died.
    console.error("memory-sweep: schedule started");
    try {
      await runMemorySweep(args);
    } finally {
      console.error("memory-sweep: schedule finished");
    }
  }
});
