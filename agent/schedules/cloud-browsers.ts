import { listTenants, withTenant } from "@puffle/memory";
import { defineSchedule } from "eve/schedules";
import { cloudBrowserConfigured, stopIdleCloudBrowsers } from "../lib/browser-cloud.ts";
import { sweepTenants } from "../lib/tenant-sweep.ts";

/**
 * A sweep over every workspace can spend most of the invocation's runtime
 * limit, so the whole sweep is bounded and the rest of the list is deferred
 * to the next tick. Deferring is safe: an idle browser the sweep never
 * reached simply keeps billing until it is stopped two minutes later, and a
 * claimed stop is generation-fenced so a re-visit cannot stop it twice.
 */
const CLOUD_BROWSER_SWEEP_BUDGET_MS = 120_000;

/** Remote browsers bill the provider while they sit open, so an idle one is stopped. Runs whenever the deployment still holds the key, so flipping the backend off cannot strand live browsers. Every workspace is swept, suspended included: suspension gates requests, not provider billing. */
export default defineSchedule({
  cron: "*/2 * * * *",
  async run() {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and the missing "finished" names the schedule that died.
    console.error("cloud-browsers: schedule started");
    try {
      if (!cloudBrowserConfigured()) return;
      await sweepTenants("cloud-browser-idle", await listTenants(), (tenant) =>
        withTenant(tenant, async () => {
          await stopIdleCloudBrowsers(tenant.tenantId);
        }), { budgetMs: CLOUD_BROWSER_SWEEP_BUDGET_MS });
    } finally {
      console.error("cloud-browsers: schedule finished");
    }
  }
});
