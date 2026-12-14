import { defineSchedule } from "eve/schedules";
import { sendPendingWorkflowRequestAlerts } from "../lib/workflow-platform-alerts.ts";

/** Recovery checks keep working even when no further drain batch arrives. */
export default defineSchedule({
  cron: "* * * * *",
  async run() {
    await sendPendingWorkflowRequestAlerts();
  }
});
