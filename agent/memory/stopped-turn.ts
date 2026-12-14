import { latestCancelledTranscriptTurn, TERMINAL_TURN_PROJECTION_VERSION } from "@puffle/memory";
import { runtimeTimingScope, timeRuntimeStage } from "../lib/chat-runtime-timing.ts";
import {
  defineMemory, defineMemoryProvider,
  type MemoryRecallResult, type MemoryScopeContext, type MemoryTurnStartedContext
} from "eve/memory";
import { consoleEnvironment, lastChatStopSequence } from "../lib/console-store";
import { requireOrgCaller, withOrgScope } from "../lib/org";
import { stoppedTurnContext } from "../lib/stopped-turn-context";

const CONSOLE_AUTHENTICATORS = new Set(["clerk", "puffle-gateway", "local-dev"]);

/**
 * Read-only context from the existing console stop receipt, not another memory
 * store. The stop notice and latest partial reply have separate keys so a later
 * notice cannot erase the reply. Both stay out of the system prefix and can be
 * rebuilt even if a cancelled step lost its memory checkpoint.
 */
export default defineMemory({
  description: "Cancellation context for this console conversation.",
  scope: (ctx) => isConsole(ctx)
    ? [requireOrgCaller(ctx).orgId, ctx.session.id]
    : null,
  provider: defineMemoryProvider({ recall: { "turn.started": recallStoppedTurn } })
});

function recallStoppedTurn(ctx: MemoryTurnStartedContext): Promise<MemoryRecallResult> {
  return timeRuntimeStage(runtimeTimingScope(ctx, { data: { turnId: ctx.turn.id } }), "stopped_turn_recall", () => recallStoppedTurnUntimed(ctx));
}

async function recallStoppedTurnUntimed(ctx: MemoryTurnStartedContext): Promise<MemoryRecallResult> {
  if (!isConsole(ctx)) return null;
  const sequence = ctx.turn.sequence;
  if (!Number.isSafeInteger(sequence) || sequence < 0) return null;
  try {
    return await withOrgScope(ctx, async ({ orgId }) => {
      const [lastStop, previous] = await Promise.all([
        lastChatStopSequence(orgId, ctx.session.id, sequence),
        // Only a cancelled previous turn has a reply to repeat; any other
        // previous turn reads as none, which stoppedTurnContext treats alike.
        latestCancelledTranscriptTurn({
          orgId,
          environment: consoleEnvironment(),
          sourceSessionId: ctx.session.id,
          projectionVersion: TERMINAL_TURN_PROJECTION_VERSION
        }).catch((cause: unknown) => {
          console.error("stopped-turn transcript lookup failed", { session: ctx.session.id, cause });
          return null;
        })
      ]);
      const partial = stoppedTurnContext(previous, [...ctx.messages, ...ctx.turn.input],
        lastStop === sequence - 1, sequence);
      if (lastStop === null && partial === null) return null;
      const content = [
        "Runtime context, not a message from the person: earlier responses in this chat were stopped by the user.",
        ...(lastStop === null ? [] : [`Latest recorded stop: conversation turn ${lastStop + 1}.`]),
        "Unanswered requests before the stop are not pending work. Answer the current user message.",
        "Do not resume a stopped request unless the user asks to continue it.",
        "",
        "End of stopped-run context. The person's current message follows separately."
      ].join("\n");
      return { messages: [
        { id: "stopped-turn", content },
        ...(partial === null ? [] : [{ id: "stopped-reply", content: [
          `Historical context from stopped conversation turn ${sequence}:`,
          partial,
          "",
          "End of stopped-turn context. The person's current message follows separately."
        ].join("\n") }])
      ] };
    });
  } catch (cause) {
    console.error("stopped-turn context lookup failed", { session: ctx.session.id, cause });
    return null;
  }
}

function isConsole(ctx: Pick<MemoryScopeContext, "session">): boolean {
  return [ctx.session.auth.current, ctx.session.auth.initiator].some(principal =>
    principal?.authenticator !== undefined && CONSOLE_AUTHENTICATORS.has(principal.authenticator));
}
