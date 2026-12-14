import { listTenants, withTenant } from "@puffle/memory";
import { defineSchedule } from "eve/schedules";
import { recoverWaitingAccessRequests } from "../lib/access-recovery.ts";
import { recoverInputWaitDecisions } from "../lib/input-wait.ts";
import { sweepConnectionWaits } from "../lib/connection-waits.ts";
import { assertPreviewTenant } from "../lib/org.ts";
import { bounded, DEFAULT_TENANT_SWEEP_DEADLINE_MS } from "../lib/tenant-sweep.ts";

export default defineSchedule({
  cron: "* * * * *",
  async run() {
    const tenants = (await listTenants()).filter(tenant => tenant.status === "active");
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, tenants.length) }, async () => {
      while (cursor < tenants.length) {
        const tenant = tenants[cursor++]!;
        try {
          assertPreviewTenant(tenant.tenantId);
          const outcome = await bounded(() => withTenant(tenant, async () => {
            await recoverWaitingAccessRequests(tenant.tenantId);
            await recoverInputWaitDecisions(tenant.tenantId);
            await sweepConnectionWaits(tenant.tenantId);
          }), DEFAULT_TENANT_SWEEP_DEADLINE_MS);
          if (outcome === "timeout") console.warn(JSON.stringify({ event: "access_recovery_timeout" }));
        } catch {
          console.warn(JSON.stringify({ event: "access_recovery_deferred" }));
        }
      }
    }));
  }
});
