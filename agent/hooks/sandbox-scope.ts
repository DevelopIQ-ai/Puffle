import { defineHook } from "eve/hooks";
import { recordSandboxOwnerAtSessionStart, rememberSandboxScope, rememberUnverifiedSandboxScope } from "../lib/sandbox-scope";
import { rememberComputerEnvScope } from "../lib/computer-env";
import { memberId } from "../lib/org";
import { runtimeTimingScope, timeRuntimeStage } from "../lib/chat-runtime-timing.ts";

/**
 * The sandbox backend opens a session's computer partway through a turn, long
 * after the route that verified the caller returned. The provider initializes
 * identity before opening, and every event of every turn also copies
 * the org out of the session's verified auth. The backend combines that org
 * with the exact session and durable owner generation before it may select a
 * persistent computer.
 *
 * A session with no verified org, an internal schedule for instance, is
 * recorded explicitly so old metadata cannot reopen somebody else's computer.
 *
 * The person speaking is recorded too, so the computer's commands get their
 * own environment variables and nobody else's. A service or an unattended
 * run gets the organization's only.
 */
export default defineHook({
  events: {
    "session.started": async (event, ctx) => {
      await timeRuntimeStage(runtimeTimingScope(ctx, event), "session_owner_registration",
        () => recordSandboxOwnerAtSessionStart(ctx));
    },
    "*": (_event, ctx) => {
      const current = ctx.session.auth.current;
      const orgId = current?.attributes?.orgId;
      if (typeof orgId === "string" && orgId.length > 0) {
        rememberSandboxScope(ctx.session.id, orgId);
        const clerkUserId = current?.attributes?.clerkUserId;
        const speaker = current !== null && current !== undefined && current.principalType !== "service"
          ? memberId({ principalId: current.principalId, ...(typeof clerkUserId === "string" ? { clerkUserId } : {}) })
          : null;
        rememberComputerEnvScope(ctx.session.id, { orgId, memberId: speaker });
      } else {
        rememberUnverifiedSandboxScope(ctx.session.id);
      }
    }
  }
});
