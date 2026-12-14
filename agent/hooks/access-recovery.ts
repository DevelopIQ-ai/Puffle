import { defineHook } from "eve/hooks";
import { interaction } from "eve/events";
import { listAutomationDefinitionInputWaits } from "@puffle/memory";
import { cancelInputWaits, settleInputWait } from "../lib/input-wait.ts";
import { bindAccessRequest, cancelAccessRequests, recordNativeAccessApproval, recordNativeAccessDecline, recordNativeAccessExpiry } from "../lib/access-recovery.ts";
import { inputWaitResolutions, interactionResponder, isFirstInteractionSettlement } from "../lib/session-interactions.ts";
import { withOrgScope } from "../lib/org.ts";
import { isCancelledTurn } from "../lib/turn-stop.ts";

export default defineHook({
  events: {
    "interaction.opened": async (event, ctx) => {
      if (event.data.request.kind !== "approval" || event.data.origin !== undefined) return;
      const request = interaction(ctx.view, event.data.interactionId);
      if (request?.call === undefined) return;
      await bindAccessRequest(ctx, { requestId: request.interactionId,
        action: { callId: request.call.callId, toolName: request.call.name } });
    },
    "interaction.settled": async (event, ctx) => {
      const requestId = event.data.interactionId;
      const request = interaction(ctx.view, requestId);
      const responder = interactionResponder(ctx.view, requestId);
      if (request?.request.kind === "approval" && responder !== undefined) {
        if (event.data.outcome === "accepted") await recordNativeAccessApproval(ctx, requestId, responder);
        else await recordNativeAccessDecline(ctx, requestId, responder);
      } else if (request?.request.kind === "approval" && event.data.outcome === "expired") {
        await recordNativeAccessExpiry(ctx, requestId);
      }
      if (!isFirstInteractionSettlement(ctx.view, requestId, ctx.position.line)) return;
      await withOrgScope(ctx, async caller => {
        for (const wait of await listAutomationDefinitionInputWaits(caller.orgId, ctx.session.id)) {
          const resolutions = inputWaitResolutions(ctx.view, wait.requestIds);
          if (resolutions !== undefined) await settleInputWait(ctx, resolutions, wait.runId);
        }
      });
    },
    "turn.settled": async (event, ctx) => {
      if (!isCancelledTurn(event.data)) return;
      await cancelAccessRequests(ctx, event.data.turnId);
      await cancelInputWaits(ctx);
    }
  }
});
