/**
 * Runs agents locally. In production Vercel's cron fires the `automations`
 * schedule every minute, and that dispatcher is what starts every scheduled,
 * webhook and mention run. `eve dev` registers no cron at all, so locally an
 * agent is saved and its run queued but nothing ever claims it. This fires the
 * same schedule through eve's development-only dispatch route on the same
 * cadence, for `next dev` only.
 *
 * Set PUFFLE_DEV_AGENT_SCHEDULE=0 to turn it off.
 */

const SCHEDULE_ID = "automations";
const INTERVAL_MS = 60_000;
/** The dispatcher walks every local tenant; a slow pass must not overlap the next. */
const REQUEST_TIMEOUT_MS = 55_000;

const started = Symbol.for("puffle.devAgentSchedule");

export function startDevAgentSchedule(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== "development" || env.VERCEL || env.PUFFLE_DEV_AGENT_SCHEDULE === "0") return;
  const holder = globalThis as { [started]?: true };
  // A reload re-runs instrumentation in the same process; keep one ticker.
  if (holder[started]) return;
  holder[started] = true;

  const url = `http://127.0.0.1:${env.PORT || "3000"}/eve/v1/dev/schedules/${SCHEDULE_ID}`;
  let inFlight = false;
  let reported: string | null = null;
  const report = (line: string) => {
    if (reported === line) return;
    reported = line;
    console.info(`[dev-agent-schedule] ${line}`);
  };

  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      // Until eve has booted the rewrite answers with an error; say so once.
      report(response.ok ? "running agents every minute" : `agent schedule not ready (${response.status})`);
    } catch {
      report("agent schedule not reachable yet");
    } finally {
      inFlight = false;
    }
  };

  setInterval(() => void tick(), INTERVAL_MS).unref();
}
