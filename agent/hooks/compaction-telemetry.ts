import { defineHook } from "eve/hooks";
import { COMPACTION_EVENT, CompactionTelemetry } from "../lib/compaction-telemetry.ts";
import { captureSessionEvent, sessionEventIdentity } from "../lib/posthog-events.ts";

const compactions = new CompactionTelemetry();

/** One `eve_compaction` PostHog event per compaction pass; best effort, never awaited. */
export default defineHook({
  events: {
    "*": (event, ctx) => {
      if (!event.type.startsWith("context.") && event.type !== "model.started" && !event.type.startsWith("turn.") && !event.type.startsWith("session.")) return;
      const passes = compactions.observe(ctx.session.id, event);
      if (passes.length === 0) return;
      const identity = sessionEventIdentity(ctx.session);
      if (identity === undefined) return;
      for (const properties of passes) captureSessionEvent(identity, COMPACTION_EVENT, properties);
    }
  }
});
