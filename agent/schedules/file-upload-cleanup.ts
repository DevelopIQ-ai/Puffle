import { listTenants, withTenant } from "@puffle/memory";
import { defineSchedule } from "eve/schedules";
import { sweepTenants } from "../lib/tenant-sweep.ts";
import { sweepFileUploadCleanup } from "../lib/file-upload-storage.ts";

export async function runFileUploadCleanupSchedule(dependencies: {
  readonly tenants?: typeof listTenants;
  readonly sweep?: typeof sweepFileUploadCleanup;
  readonly now?: () => number;
} = {}): Promise<void> {
  const now = dependencies.now ?? Date.now;
  const deadline = now() + 60_000;
  const tenants = await (dependencies.tenants ?? listTenants)();
  await sweepTenants("file-upload-cleanup", tenants, tenant => withTenant(tenant, async () => {
    const remaining = deadline - now();
    if (remaining <= 0) return;
    await (dependencies.sweep ?? sweepFileUploadCleanup)({ orgId: tenant.tenantId, limit: 100, budgetMs: remaining, now });
  }));
}

export default defineSchedule({
  cron: "*/5 * * * *",
  async run() {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and the missing "finished" names the schedule that died.
    console.error("file-upload-cleanup: schedule started");
    try {
      await runFileUploadCleanupSchedule();
    } finally {
      console.error("file-upload-cleanup: schedule finished");
    }
  }
});
