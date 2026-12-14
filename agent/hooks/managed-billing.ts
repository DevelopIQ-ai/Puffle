import { defineHook, type HookContext } from "eve/hooks";
import { requireOrgCaller, type OrgScopedContext } from "../lib/org.ts";
import { settleManagedBilling } from "../lib/managed-billing-recovery.ts";

async function settle(_event: unknown, ctx: HookContext): Promise<void> {
  if (typeof ctx.session.auth.current?.attributes?.orgId !== "string") return;
  let orgId: string;
  try { orgId = requireOrgCaller(ctx as OrgScopedContext).orgId; }
  catch { return; }
  await settleManagedBilling(orgId, ctx.session.id);
}

// The reply is already recorded; retain only this session's final billing work.
export default defineHook({
  events: {
    "turn.settled": settle,
    "session.ended": settle
  }
});
