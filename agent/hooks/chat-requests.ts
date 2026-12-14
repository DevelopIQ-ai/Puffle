import { defineState } from "eve/context";
import { defineHook, type HookContext } from "eve/hooks";
import { interaction, part, runs } from "eve/events";
import { isChatRequestTurn, observeChatRequest, type ChatRequest } from "../lib/chat-management.ts";
import { withOrgScope, type OrgScopedContext } from "../lib/org.ts";
import { modelMessageText } from "../lib/session-event-text.ts";

const origin = defineState<{ orgId: string; turnId: string; delegated: boolean } | null>("puffle.chat-request-turn", () => null);

async function observe(ctx: OrgScopedContext, turnId: string, status?: ChatRequest["status"], message?: string, started = false) {
  const current = ctx.session.auth.current;
  const orgId = current?.attributes?.orgId;
  const sessionId = ctx.session.id;
  if (typeof orgId !== "string" || !sessionId || !turnId) return;
  let known = origin.get();
  if (known?.orgId !== orgId || known.turnId !== turnId) {
    // A resume from an older checkpoint has no marker, so recover its origin from the ledger.
    const delegated = current?.authenticator === "chat-control" || (!started && await withOrgScope(ctx,
      () => isChatRequestTurn(orgId, sessionId, turnId)));
    const resolved = { orgId, turnId, delegated };
    origin.update(() => resolved);
    known = resolved;
  }
  if (!known.delegated) return;
  await withOrgScope(ctx, () => observeChatRequest(ctx, { turnId, status, message }));
}

function observeReply(ctx: HookContext, turnId: string, runId?: string) {
  return observe(ctx, turnId, "running", modelMessageText(ctx.view, turnId, runId));
}

export default defineHook({ events: {
  "turn.started": (event, ctx) => observe(ctx, event.data.turnId, "running", undefined, true),
  "content.completed": (event, ctx) => {
    if (event.data.kind !== "text" || event.data.runId !== undefined) return;
    const turnId = part(ctx.view, event.data.partId)?.turnId;
    if (turnId === undefined) return;
    return observeReply(ctx, turnId);
  },
  "model.settled": (event, ctx) => {
    const turnId = runs(ctx.view).find(run => run.runId === event.data.runId)?.turnId;
    if (turnId !== undefined) return observeReply(ctx, turnId, event.data.runId);
  },
  "interaction.opened": (event, ctx) => {
    const turnId = interaction(ctx.view, event.data.interactionId)?.turnId;
    if (turnId !== undefined) return observe(ctx, turnId, "waiting");
  },
  "turn.settled": (event, ctx) => observe(ctx, event.data.turnId,
    event.data.outcome === "completed" ? "done" : event.data.outcome)
} });
