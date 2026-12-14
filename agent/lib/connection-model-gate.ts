import { wrapLanguageModel, type LanguageModel, type ModelMessage } from "ai";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { memberId, withOrgScope, type OrgScopedContext } from "./org.ts";
import { observeConnectionModelStep, type ConnectionModelStepGate } from "./connection-recovery-store.ts";
import { connectionTurnIntent } from "./connection-turn-intent.ts";
import { runtimeTimingScope, timeRuntimeStage } from "./chat-runtime-timing.ts";

export function connectionBrowserParameters(params: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  if (params.toolChoice?.type === "none") return params;
  return { ...params, tools: params.tools?.filter(tool => !/^(?:browser|computer)$/iu.test(tool.name)),
    toolChoice: { type: "auto" }, prompt: [...params.prompt, { role: "system", content:
      "Browser and Computer are paused while the person signs in. Do not capture, inspect, or operate that browser through any tool. Other authorized work may continue. The person can cancel the sign-in or close the browser, or confirm they are ready to continue." }] };
}

export interface ConnectionStepObservation { readonly gate: ConnectionModelStepGate }

/** Read only the private sign-in boundary. Route selection stays with the model. */
export async function observeConnectionStep(event: unknown,
  ctx: OrgScopedContext & { messages: readonly ModelMessage[] }): Promise<ConnectionStepObservation | undefined> {
  if (ctx.session.auth.current?.principalType !== "user" || !ctx.session.id) return undefined;
  const data = (event as { data?: { turnId?: string; stepIndex?: number } })?.data;
  if (!data?.turnId || !Number.isSafeInteger(data.stepIndex)) return undefined;
  return withOrgScope(ctx, async caller => {
    const scope = { orgId: caller.orgId, memberId: memberId(caller), sessionId: ctx.session.id! };
    const step = { stepId: `${data.turnId}:${data.stepIndex}`, turnId: data.turnId! };
    let gate = await observeConnectionModelStep(scope, step);
    if ("intentRequired" in gate) {
      const intent = await timeRuntimeStage(runtimeTimingScope({ session: { ...ctx.session, id: ctx.session.id! } }, event),
        "connection_classification", () => connectionTurnIntent(ctx.messages));
      gate = await observeConnectionModelStep(scope, { ...step, continuation: intent.continuation, cancelBrowser: intent.cancelBrowser });
    }
    return { gate };
  });
}

export function connectionStepModel(model: LanguageModel,
  _ctx: OrgScopedContext & { messages: readonly ModelMessage[] }, observation: ConnectionStepObservation | undefined): LanguageModel {
  if (!observation?.gate.browserPaused || typeof model === "string") return model;
  return wrapLanguageModel({ model, middleware: { specificationVersion: "v4",
    transformParams: async ({ params }) => connectionBrowserParameters(params) } });
}
