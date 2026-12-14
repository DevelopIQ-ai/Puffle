import { getTenant, withTenantDatabase } from "@puffle/memory";
import { defineHook } from "eve/hooks";
import { endConnectionTurn } from "../lib/connection-recovery-store.ts";

function orgId(ctx: { session: { auth: { current: unknown; initiator?: unknown } } }): string | null {
  const current = ctx.session.auth.initiator ?? ctx.session.auth.current;
  if (!current || typeof current !== "object") return null;
  const attributes = (current as { attributes?: unknown }).attributes;
  if (!attributes || typeof attributes !== "object") return null;
  const value = (attributes as Record<string, unknown>).orgId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Record turn completion without cancelling a pending sign-in or key card.
 * Explicit cancellation still ends that turn's person actions. */
export default defineHook({
  events: {
    "turn.settled": (event, ctx) => settle(ctx, event.data.turnId, event.data.outcome === "cancelled")
  }
});

async function settle(ctx: { session: { id: string; auth: { current: unknown; initiator?: unknown } } },
  turnId: string, cancelled: boolean): Promise<void> {
  const org = orgId(ctx);
  if (org === null || !ctx.session.id || !turnId) return;
  const tenant = await getTenant(org);
  if (tenant === null) return;
  await withTenantDatabase(tenant.postgresUrl, () => endConnectionTurn({
    orgId: org, sessionId: ctx.session.id, turnId, cancelled
  })).catch(() => {});
}
