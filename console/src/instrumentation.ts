import type { Instrumentation } from "next";

/** Locally, starts the minute schedule that runs agents; production uses Vercel's cron. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NODE_ENV === "development") {
    const { startDevAgentSchedule } = await import("./lib/server/dev-agent-schedule");
    startDevAgentSchedule();
  }
}

/**
 * Catches errors the per-request observer cannot see: server component
 * renders, server actions, proxy crashes, and handlers outside
 * withConsoleOrg. Errors the observer already reported are marked on the
 * error itself, so each failure still produces exactly one incident.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { reportRequestErrorIncident } = await import("./lib/server/request-error-incident");
      await reportRequestErrorIncident(error, request, context);
    } catch {
      // Reporting must never throw inside the server's own error hook.
    }
  }
};
