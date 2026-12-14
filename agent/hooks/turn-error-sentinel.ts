import { defineHook } from "eve/hooks";
import { requireOrgCaller, type OrgScopedContext } from "../lib/org.ts";
import { sessionEventIdentity } from "../lib/posthog-events.ts";
import { telemetryAuthForOrganization } from "../lib/posthog-telemetry-identity.ts";
import {
  observeSentinelEvent,
  postToSlack,
  reportFailedTurn,
  sentinelConfig,
  settleReports,
  startReport
} from "../lib/turn-error-sentinel";

/** Missing or inconsistent verified auth must never collect tenant content. */
export function verifiedSentinelOrg(ctx: OrgScopedContext): string | undefined {
  const currentOrg = ctx.session.auth.current?.attributes?.orgId;
  const initiatorOrg = ctx.session.auth.initiator?.attributes?.orgId;
  if (typeof currentOrg !== "string" || currentOrg.length === 0) return undefined;
  if (initiatorOrg !== undefined && initiatorOrg !== currentOrg) return undefined;
  try {
    return requireOrgCaller(ctx).orgId;
  } catch {
    return undefined;
  }
}

/** Preserve the verified person independently of analytics configuration. */
export function verifiedSentinelUser(ctx: OrgScopedContext, orgId: string): string | undefined {
  const principal = telemetryAuthForOrganization(orgId, ctx.session.auth.current, ctx.session.auth.initiator);
  return principal?.principalType === "user" ? principal.principalId : undefined;
}

/**
 * Reports terminal runtime failures with verified ownership and recorded codes.
 * Completed replies and intermediate tool errors are not interpreted. Session
 * settlement retains in-flight notifications without collecting conversation text.
 */
export default defineHook({
  events: {
    "*": (event, ctx) => {
      if (sentinelConfig() === undefined) return;
      const orgId = verifiedSentinelOrg(ctx);
      if (orgId === undefined) return;
      // The durable automation run ledger owns terminal failure reporting,
      // including startup and delivery failures which have no completed turn.
      if (ctx.session.auth.current?.attributes?.automationRevisionId === "direct") return;
      const outcome = observeSentinelEvent(orgId, ctx.session.id, { ...event, meta: { at: ctx.now.toISOString() } },
        event.type === "turn.settled" || event.type === "session.ended" ? ctx.session.turn : undefined);
      if (outcome === undefined) return;
      const identity = sessionEventIdentity(ctx.session);
      const ownerUserId = verifiedSentinelUser(ctx, orgId);
      const post: typeof postToSlack = (config, report) => postToSlack(config, { ...report, ownerUserId }, { identity });
      startReport(orgId, ctx.session.id, reportFailedTurn(outcome.report, undefined, post));
    },
    "turn.settled": (_event, ctx) => {
      const orgId = verifiedSentinelOrg(ctx);
      if (orgId !== undefined) return settleReports(orgId, ctx.session.id);
    },
    "turn.paused": (_event, ctx) => {
      const orgId = verifiedSentinelOrg(ctx);
      if (orgId !== undefined) return settleReports(orgId, ctx.session.id);
    },
    "session.ended": async (_event, ctx) => {
      const orgId = verifiedSentinelOrg(ctx);
      if (orgId === undefined) return;
      await settleReports(orgId, ctx.session.id);
    }
  }
});
