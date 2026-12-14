import { defineHook, type HookContext } from "eve/hooks";
import { delivery, part, runs } from "eve/events";
import {
  forgetTitle,
  recordOpeningLine,
  rememberTitleScope,
  settleTitle,
  startTitling
} from "../lib/chat-title";
import { localOrgFallbackEnabled } from "../lib/org";
import { isRuntimeAuthoredMessage } from "../lib/message-provenance";
import { modelMessageText, userMessageText } from "../lib/session-event-text.ts";

function completeReply(ctx: HookContext, turnId: string, runId?: string) {
  const message = modelMessageText(ctx.view, turnId, runId);
  if (ctx.session.turn?.sequence === 0 && ctx.session.turn.id === turnId && message !== undefined) {
    recordOpeningLine(ctx.session.id, "assistant", message);
  }
  startTitling(ctx.session.id);
}

/**
 * Watches each session's own event stream for its opening exchange, and once
 * the first reply has completed, asks the model for a title that says what the
 * chat is about. Hooks observe events after eve has recorded them, so the
 * reply is already on its way to the person and a slow or failed naming costs
 * the turn nothing. The request host or long-lived local process retains naming
 * so it does not delay the next turn. Vercel without background-task support
 * keeps the bounded wait at settling events to protect an unfinished title write.
 */
export default defineHook({
  events: {
    "*": (_event, ctx) => {
      const verified = ctx.session.auth.current?.attributes?.orgId;
      const orgId = typeof verified === "string" && verified.length > 0
        ? verified
        : localOrgFallbackEnabled()
          ? "org-zero"
          : null;
      if (orgId !== null) rememberTitleScope(ctx.session.id, orgId);
    },
    // The chat is named after its opening exchange, and the sequence says which
    // exchange this is: a runtime that restarted mid-conversation sees only
    // later sequences and has no opening of its own to name the chat after.
    "delivery.consumed": (event, ctx) => {
      const turn = ctx.session.turn;
      const input = delivery(ctx.view, event.data.deliveryId);
      if (turn?.sequence !== 0 || turn.id !== event.data.turnId || input === undefined || isRuntimeAuthoredMessage(input)) return;
      recordOpeningLine(ctx.session.id, "user", userMessageText(event.data.parts));
    },
    // A later reply names the chat only when an earlier naming got nothing back
    // from the model: the chat is still nameable then, and it is still named
    // after the opening exchange the session began with, never after this reply.
    // A chat that already has its name finds nothing left to do here.
    "content.completed": (event, ctx) => {
      if (event.data.kind !== "text" || event.data.runId !== undefined) return;
      const turnId = part(ctx.view, event.data.partId)?.turnId;
      if (turnId === undefined) return;
      completeReply(ctx, turnId);
    },
    "model.settled": (event, ctx) => {
      const turnId = runs(ctx.view).find(run => run.runId === event.data.runId)?.turnId;
      if (turnId !== undefined) completeReply(ctx, turnId, event.data.runId);
    },
    "turn.settled": (_event, ctx) => settleTitle(ctx.session.id),
    "turn.paused": (_event, ctx) => settleTitle(ctx.session.id),
    "session.ended": async (_event, ctx) => {
      await settleTitle(ctx.session.id);
      forgetTitle(ctx.session.id);
    }
  }
});
