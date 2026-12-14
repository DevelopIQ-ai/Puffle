import { listActiveTenants, withTenant, type Tenant } from "@puffle/memory";
import { defineSchedule } from "eve/schedules";
import { reportAutomationFailures } from "../lib/automation-error-reporting.ts";
import { bounded, DEFAULT_TENANT_SWEEP_DEADLINE_MS, tenantSweepFailureMetadata } from "../lib/tenant-sweep.ts";

const JOB = "automation-error-reporting";

/** Durable failure reporting has its own workers so it cannot delay customer runs. */
export async function runAutomationErrorReportingSchedule(dependencies: {
  list?: typeof listActiveTenants;
  reportTenant?: (tenant: Tenant) => Promise<void>;
  deadlineMs?: number;
  log?: (line: string) => void;
} = {}): Promise<void> {
  const tenants = await (dependencies.list ?? listActiveTenants)();
  const reportTenant = dependencies.reportTenant ?? (tenant =>
    withTenant(tenant, () => reportAutomationFailures(tenant.tenantId)));
  const deadlineMs = dependencies.deadlineMs ?? DEFAULT_TENANT_SWEEP_DEADLINE_MS;
  const log = dependencies.log ?? console.error;
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, tenants.length) }, async () => {
    while (cursor < tenants.length) {
      const tenant = tenants[cursor++]!;
      try {
        const outcome = await bounded(() => reportTenant(tenant), deadlineMs);
        if (outcome === "timeout") {
          log(`${JOB}: tenant ${tenant.tenantId} skipped timeout after ${Math.round(deadlineMs / 1000)}s ${JSON.stringify(tenantSweepFailureMetadata(undefined, tenant.postgresUrl))}`);
        }
      }
      catch { /* Leave durable failures unacknowledged for the next sweep. */ }
    }
  }));
}

export default defineSchedule({
  cron: "* * * * *",
  async run() {
    console.info(`${JOB}: schedule started`);
    try {
      await runAutomationErrorReportingSchedule();
    } finally {
      console.info(`${JOB}: schedule finished`);
    }
  }
});
