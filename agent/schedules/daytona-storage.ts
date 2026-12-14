import { defineSchedule } from "eve/schedules";
import { errorAlertEnvironment } from "../lib/error-alert-routing.ts";
import {
  checkDaytonaStorageAlert,
  daytonaStorageMonitorConfigured,
  deliverDaytonaStorageAlert
} from "../lib/daytona-storage-alerts.ts";

export default defineSchedule({
  cron: "17 */2 * * *",
  async run() {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and the missing "finished" names the schedule that died.
    console.error("daytona-storage: schedule started");
    try {
      if (!daytonaStorageMonitorConfigured()) return;
      const alert = await checkDaytonaStorageAlert();
      if (!alert) return;
      await deliverDaytonaStorageAlert({
        environment: errorAlertEnvironment(),
        alert
      });
    } finally {
      console.error("daytona-storage: schedule finished");
    }
  }
});
