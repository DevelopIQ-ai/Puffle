import { defineHook } from "eve/hooks";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { recordAutomationDefinitionRunUsage, withActiveTenant, withTenant } from "@puffle/memory";
import { isAutomationPrincipal } from "../lib/automation-run-auth.ts";

/**
 * Adds each finished model call of an agent run to that run's record, so run
 * history can say how much model work a run took. Only the run's own turns
 * count (the principal names the run), and a failed write never touches the
 * turn: this is bookkeeping, not part of the work.
 */
export default defineHook({
  events: {
    "usage.recorded": async (event, ctx) => {
      const principal = ctx.session.auth.current;
      if (!isAutomationPrincipal(principal)) return;
      const owner = event.data.owner;
      if (event.data.kind !== "model" || !owner || !("runId" in owner)) return;
      const row = sessionTables(ctx.view).runs[owner.runId];
      if (!row || !("turnId" in row.owner) || row.owner.turnId !== ctx.session.turn.id) return;
      const model = row.modelId;
      const orgId = principal?.attributes?.orgId;
      const runId = principal?.attributes?.runId;
      if (typeof orgId !== "string" || typeof runId !== "string" || !event.data.usage) return;
      const usage = event.data.usage;
      try {
        await withActiveTenant(orgId, tenant => withTenant(tenant, () => recordAutomationDefinitionRunUsage({
          orgId, runId, sessionId: ctx.session.id, ...(model ? { model } : {}),
          ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
          ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
          ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
          ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd })
        })));
      } catch (cause) {
        console.warn(JSON.stringify({ event: "automation_run_usage_failed", runId, reason: cause instanceof Error ? cause.message.slice(0, 120) : "unknown" }));
      }
    }
  }
});
