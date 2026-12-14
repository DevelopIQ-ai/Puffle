import { defineHook, type HookContext, type HookEvent } from "eve/hooks";
import type { SessionContext } from "eve/context";
import { ChatTurnScorecards, chatTurnProperties, type TurnStartContext } from "../lib/chat-turn-scorecard";
import { captureSessionEvent, sessionEventIdentity } from "../lib/posthog-events";
import { COLD_RUNTIME_AGE_MS, RUNTIME_BOOT_MS, RUNTIME_LOAD_MS, RUNTIME_STARTED_AT, sendArrivedAt, sendRequestId } from "../lib/turn-arrival";
import { chatRuntimeTimings } from "../lib/chat-runtime-timing.ts";
import { forgetTurnModelSelection, forgetTurnModelSelections, sessionOrganizationId, turnModelSelections } from "../lib/turn-model-selection.ts";
import { summarizeQueries } from "@puffle/memory";
import { maxEventLoopLag, startEventLoopLagSampler } from "../lib/event-loop-lag.ts";
import { captureChatTrace } from "../lib/chat-trace.ts";
import { CHAT_TRACE_EVENT_TYPES, chatTraceCards } from "../lib/chat-trace-contract.ts";

// Sampling starts with the runtime, so a process's first turn records its stalls too.
startEventLoopLagSampler();

const scorecards = new ChatTurnScorecards(
  (from, to) => ({ ...summarizeQueries(from, to), loopLagMaxMs: maxEventLoopLag(from, to) }), turnModelSelections,
  (orgId, sessionId, turnId) => chatRuntimeTimings.snapshot(orgId, sessionId, turnId));

/** The send that started this turn, stamped on the speaker eve recorded for it. */
function turnStart(session: SessionContext["session"]): TurnStartContext {
  const arrivedAt = sendArrivedAt(session.auth.current ?? session.auth.initiator);
  const organizationId = sessionOrganizationId(session);
  const runtimeAgeMs = Date.now() - RUNTIME_STARTED_AT;
  return {
    sequence: session.turn?.sequence,
    runtimeAgeMs,
    ...(runtimeAgeMs < COLD_RUNTIME_AGE_MS ? { runtimeLoadMs: RUNTIME_LOAD_MS, ...(RUNTIME_BOOT_MS === undefined ? {} : { runtimeBootMs: RUNTIME_BOOT_MS }) } : {}),
    requestId: sendRequestId(session.auth.current ?? session.auth.initiator),
    ...(organizationId === undefined ? {} : { organizationId }),
    ...(arrivedAt === undefined ? {} : { arrivedAt })
  };
}

/**
 * Turns each finished reply into one `chat_turn` PostHog event and one JSON
 * log line: how long the person waited for the first word and for the whole
 * reply, and how much overlaps Eve model-step intervals, authored runtime
 * stages, tools, or approvals. Hooks observe recorded events; capture remains
 * best effort and never awaits a telemetry network request.
 */
export default defineHook({
  events: {
    "content.delta": (event, ctx) => {
      scorecards.observe(ctx.session.id, event, {}, ctx.view, new Date());
    },
    "*": (event, ctx) => {
      traceEvent(event, ctx);
      if (event.type === "turn.started") {
        const orgId = sessionOrganizationId(ctx.session);
        if (orgId !== undefined) chatRuntimeTimings.start(orgId, ctx.session.id, event.data.turnId);
      }
      const card = scorecards.observe(ctx.session.id, event, event.type === "turn.started" ? turnStart(ctx.session) : {}, ctx.view, ctx.now);
      if (card === undefined) {
        // A terminal event for a turn this process never scored (it saw no
        // turn.started, or the turn was already closed) still ends the turn:
        // its resolver records can go too.
        if (event.type === "turn.settled") {
          const orgId = sessionOrganizationId(ctx.session);
          if (orgId !== undefined) {
            forgetTurnModelSelection(orgId, ctx.session.id, event.data.turnId);
            chatRuntimeTimings.forget(orgId, ctx.session.id, event.data.turnId);
          }
        }
        return;
      }
      // The turn is closed; its resolver records can be dropped rather than
      // held until the session ends.
      const orgId = sessionOrganizationId(ctx.session);
      if (orgId !== undefined) {
        forgetTurnModelSelection(orgId, ctx.session.id, card.turnId);
        chatRuntimeTimings.forget(orgId, ctx.session.id, card.turnId);
      }
      const properties = chatTurnProperties(card);
      const identity = sessionEventIdentity(ctx.session);
      console.info(JSON.stringify({
        event: "chat_turn",
        ...(identity === undefined ? {} : { orgId: identity.organization }),
        sessionId: ctx.session.id,
        ...properties
      }));
      if (identity !== undefined) captureSessionEvent(identity, "chat_turn", properties);
    },
    "session.ended": (_event, ctx) => {
      scorecards.forget(ctx.session.id);
      const orgId = sessionOrganizationId(ctx.session);
      if (orgId !== undefined) {
        forgetTurnModelSelections(orgId, ctx.session.id);
        chatRuntimeTimings.forget(orgId, ctx.session.id);
      }
    }
  }
});

function traceEvent(event: HookEvent, ctx: HookContext): void {
  if (!(CHAT_TRACE_EVENT_TYPES as readonly string[]).includes(event.type)) return;
  const data = event.data;
  const turnId = "turnId" in data ? data.turnId : event.scope?.turnId;
  const sequence = ctx.session.turn?.id === turnId ? ctx.session.turn.sequence : undefined;
  const eventId = `line:${ctx.position.line}:${ctx.position.index}`;
  const deliveryId = "deliveryId" in data ? data.deliveryId : "cause" in data && data.cause !== undefined && "deliveryId" in data.cause ? data.cause.deliveryId : undefined;
  const requestId = sendRequestId(ctx.session.auth.current ?? ctx.session.auth.initiator);
  captureChatTrace(ctx.session, { phase: event.type.startsWith("interaction.") || event.type.startsWith("response.") ? "card" : "stream",
    event_type: event.type, event_id: eventId, ...(turnId === undefined ? {} : { turn_id: turnId }),
    ...(sequence === undefined ? {} : { event_sequence: sequence }), ...(deliveryId === undefined ? {} : { delivery_id: deliveryId }),
    ...(requestId === undefined ? {} : { request_id: requestId }) });
  for (const card of chatTraceCards(event.type, data)) {
    captureChatTrace(ctx.session, { phase: "card", ...card, event_type: event.type, event_id: eventId,
      ...(turnId === undefined ? {} : { turn_id: turnId }) });
  }
}
