import type { ChannelContinuationOps, ChannelEventContext, ChannelEvents } from "eve/channels";
import { activeTurn, waiting } from "eve/events";
import { recordConsoleChatCancellation, reportChatRunTransition } from "./console-chat-registration.ts";
import { isCancelledTurn, settledTurnData, turnSequenceOf } from "./turn-stop.ts";

const ACTIVITY = new Set(["turn.started", "turn.paused", "interaction.opened", "model.requested", "model.started",
  "model.settled", "call.requested", "call.started", "call.settled", "content.completed", "task.started", "task.ended", "child.opened"]);

function sequence(ctx: ChannelEventContext, turnId: string): number | undefined {
  return ctx.session.turn?.id === turnId ? ctx.session.turn.sequence : turnSequenceOf(turnId);
}

/** Commit snapshots make partial-answer waits authoritative without repeated status writes. */
export function consoleChatEvents(onStarted: (ctx: ChannelEventContext, sequence: number) => Promise<void>): ChannelEvents<ChannelContinuationOps> {
  return {
    "turn.started": async (event, ctx) => {
      const ordinal = sequence(ctx, event.data.turnId);
      if (ordinal !== undefined) await onStarted(ctx, ordinal);
    },
    "turn.settled": async (event, ctx) => {
      const ordinal = sequence(ctx, event.data.turnId);
      if (ordinal === undefined) return;
      const data = settledTurnData(event.data, ctx.view);
      const stopped = isCancelledTurn(data);
      if (stopped) await recordConsoleChatCancellation(ctx, ordinal);
      const state = stopped ? "cancelled" : data.outcome;
      reportChatRunTransition(ctx, state === "failed" ? "failed" : "done", ordinal, { turnId: event.data.turnId, state });
    },
    committed: (line, ctx) => {
      // An answer alone is not activity: a late answer must not revive a closed turn.
      if (!line.facts.some(event => ACTIVITY.has(event.type))) return;
      const turn = activeTurn(ctx.view);
      if (turn === undefined) return;
      const ordinal = sequence(ctx, turn.turnId);
      if (ordinal !== undefined) reportChatRunTransition(ctx, waiting(ctx.view, turn.turnId)?.on === "interaction" ? "waiting" : "running", ordinal);
    }
  };
}
