import { defineSchedule } from "eve/schedules";
import { sendErrorQualityDigest } from "../lib/error-quality-digest.ts";

// Hourly retries after restarts; the durable receipt allows one previous-day
// digest per environment and UTC date. Empty days produce no Slack message.
export default defineSchedule({
  cron: "10 * * * *",
  async run() {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and the missing "finished" names the schedule that died.
    console.error("error-quality-digest: schedule started");
    try {
      await sendErrorQualityDigest();
    } finally {
      console.error("error-quality-digest: schedule finished");
    }
  }
});
