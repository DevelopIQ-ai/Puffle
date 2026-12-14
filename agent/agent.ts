import { defineAgent, defineDynamic } from "eve";
import { sessionModelStep } from "./lib/session-model-step.ts";
import { requireControlPlaneConfigured } from "@puffle/memory";
import { connectionStepModel, observeConnectionStep } from "./lib/connection-model-gate.ts";
import { recordTurnModelSelection, sessionOrganizationId } from "./lib/turn-model-selection.ts";
import { configureDefaultManagedModelBilling } from "./lib/model-metering";
import { configureWorkflowDelivery } from "./lib/workflow-delivery";
import { automationStepModel, resolveAutomationStepModel } from "./lib/automation-recovery.ts";
import { failAutomationModelStep } from "./automations/lifecycle.ts";
import { browserLoginContinuationModel } from "./lib/browser-login-continuation.ts";
import { sessionUsageLimit } from "./lib/session-usage-limit.ts";
import { authProvider } from "./lib/auth-provider.ts";
import { codingBenchModel } from "./lib/coding-bench.ts";

requireControlPlaneConfigured();
authProvider();

// Before eve creates its world: a turn is a queued step, and the queue's
// transport must wait for a turn rather than redeliver it as a dead request.
configureWorkflowDelivery();

/**
 * Model callbacks run after the resolver has returned, so every ledger
 * command re-selects the database for the verified organization selected by eve.
 * Provider work is refused when there is no funded balance or a dispute pause.
 */
configureDefaultManagedModelBilling();

// Provider configuration is validated only after the verified member route is
// known. Requiring Pattystack at process startup would make a member's Codex
// account depend on Puffle's managed provider, which is the boundary this router
// is responsible for keeping separate.

export default defineAgent({
  // The Daytona sdk loads its object storage half through an import relative to
  // its own file, so bundling it into the compiled artifact module map leaves
  // that import pointing at nothing. It ships beside the server instead.
  // Keep our prebuilt packages external too. Eve otherwise bundles and loads
  // another copy for each authored module, exhausting Preview build memory.
  // Nitro traces these packages into the deployed server.
  build: { externalDependencies: ["@daytonaio/sdk", "@puffle/executor", "@puffle/memory"] },
  model: defineDynamic(async ctx => {
    const context = Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(ctx),
      messages: { enumerable: true, value: await ctx.messages() }
    }) as Omit<typeof ctx, "messages"> & { messages: Awaited<ReturnType<typeof ctx.messages>> };
    const turn = ctx.session.turn;
    const stepIndex = sessionModelStep(ctx.view, turn?.id);
    const event = { data: { compaction: ctx.compaction === true, turnId: turn?.id, sequence: turn?.sequence, stepIndex } };

    // A manual summary runs between turns. Resolve the same verified model,
    // but do not resume the previous run or apply its tool-continuation rules.
    const data = typeof event === "object" && event !== null && "data" in event ? event.data : undefined;
    const compaction = typeof data === "object" && data !== null && "compaction" in data && data.compaction === true;
    // The gate's reads do not depend on the resolved model, and both paths
    // share the step's read scope, so their point reads run together and a
    // repeated one (the tenant row above all) is read once.
    const [resolved, observation] = await Promise.all([
      resolveAutomationStepModel(event, context, failAutomationModelStep),
      compaction ? undefined : observeConnectionStep(event, context)
    ]);
    const { selection, ...modelSelection } = resolved;
    if (compaction) return { ...modelSelection, model: codingBenchModel(modelSelection.model) };
    // The scorecard hook learns what the model was from `model.started`
    // itself, but the route and effort are only known here.
    const turnId = typeof data === "object" && data !== null && "turnId" in data ? data.turnId : undefined;
    const orgId = sessionOrganizationId(ctx.session);
    if (orgId !== undefined && selection !== undefined && typeof turnId === "string") {
      recordTurnModelSelection(orgId, ctx.session.id, turnId, selection);
    }
    return { ...modelSelection, model: codingBenchModel(browserLoginContinuationModel(automationStepModel(connectionStepModel(modelSelection.model, context, observation), event, context, failAutomationModelStep), context)) };
  }),
  // Compaction fires at 80% of the served window so the summary call itself
  // still fits the route's real limit instead of arriving already oversized.
  compaction: { threshold: 0.8 },
  limits: { sessionUsage: sessionUsageLimit },
  // One model call per durable step. A batch of several long coding calls can
  // outlast the function's time limit, and an interrupted batch reruns every
  // call in it, so long jobs replayed until their retries ran out. Batching
  // saved under a second per call in measured long chats.
  experimental: {
    workflow: {
      modelCallsPerStep: 1,
      ...(process.env.EVE_WORKFLOW_WORLD ? { world: process.env.EVE_WORKFLOW_WORLD } : {})
    }
  }
  // Durable workflow storage. Self-hosted production servers set
  // EVE_WORKFLOW_WORLD=@workflow/world-postgres (with WORKFLOW_POSTGRES_URL
  // at runtime) so session state outlives the machine's disk. When unset, eve
  // picks world-local on self-hosted servers and world-vercel on Vercel.
  // Mock and managed Pattystack models carry no gateway metadata, so the
  // context window is stated with each selection the resolver makes: eve takes
  // it from the dynamic result rather than from the definition.
});
