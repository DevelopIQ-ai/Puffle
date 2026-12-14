import {
  enqueueConsoleChatGoalLifecycleEvent,
  finishConsoleChatGoalLifecycleEvent,
  getConsoleChatGoalLifecycleMembership,
  getTenant,
  leaseConsoleChatGoalLifecycleEvents,
  withTenantDatabase
} from "@puffle/memory";
import { defineHook, type HookContext } from "eve/hooks";
import { call, interaction, interactions } from "eve/events";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { modelMessageText } from "../lib/session-event-text.ts";
import { isCancelledTurn, settledTurnData, turnSequenceOf } from "../lib/turn-stop.ts";
import { createGoalOrchestrator, type GoalLifecycleEvent } from "../lib/goal-orchestrator.ts";
import { logGoalOperationalEvent, logGoalOperationalFailure } from "../lib/goal-observability.ts";
import { safeToolDisplay } from "../lib/transcript-turn-projection.ts";
import { runtimeTimingScope, timeRuntimeStage } from "../lib/chat-runtime-timing.ts";
import type { SessionEventScope } from "../lib/posthog-events.ts";

const orchestrator = createGoalOrchestrator();

/** Admission proof keeps attachment races on the durable path even before a binding is visible. */
function hasGoalAdmission(session: SessionEventScope): boolean {
  return [session.auth.current, session.auth.initiator].some(principal =>
    principal?.authenticator === "goal"
    || principal?.attributes?.goalStartVerified === "1"
    || typeof principal?.attributes?.goalDispatchId === "string"
  );
}

function orgId(ctx: { session: { auth: { current?: unknown; initiator?: unknown } } }): string | null {
  const current = ctx.session.auth.initiator ?? ctx.session.auth.current;
  if (!current || typeof current !== "object") return null;
  const attributes = (current as { attributes?: unknown }).attributes;
  if (!attributes || typeof attributes !== "object") return null;
  const value = (attributes as Record<string, unknown>).orgId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Drains durable inbox rows. A crash leaves leased rows recoverable after the lease. */
export async function drainGoalLifecycleInbox(orgId: string, limit = 32): Promise<number> {
  let processed = 0;
  logGoalOperationalEvent({ phase: "lifecycle.drain.started", orgId, outcome: String(limit) });
  while (processed < limit) {
    const leased = await leaseConsoleChatGoalLifecycleEvents(Math.min(limit - processed, 8));
    if (leased.length === 0) {
      logGoalOperationalEvent({ phase: "lifecycle.drain.empty", orgId, outcome: String(processed) });
      break;
    }
    for (const row of leased) {
      const event = row.payload as GoalLifecycleEvent;
      const startedAt = Date.now();
      const scope = { orgId, sessionId: row.sessionId, eventId: row.eveEventId, eventType: event.type };
      logGoalOperationalEvent({ phase: "lifecycle.lease.acquired", ...scope });
      try {
        await orchestrator.observe(orgId, row.sessionId, event);
      } catch (error) {
        logGoalOperationalFailure({ phase: "lifecycle.orchestrator.failed", durationMs: Date.now() - startedAt, ...scope }, error);
        throw error;
      }
      logGoalOperationalEvent({ phase: "lifecycle.orchestrator.succeeded", durationMs: Date.now() - startedAt, ...scope });
      try {
        await finishConsoleChatGoalLifecycleEvent({ orgId, eveEventId: row.eveEventId });
      } catch (error) {
        logGoalOperationalFailure({ phase: "lifecycle.finish.failed", ...scope }, error);
        throw error;
      }
      logGoalOperationalEvent({ phase: "lifecycle.finish.succeeded", ...scope });
      processed += 1;
    }
  }
  logGoalOperationalEvent({ phase: "lifecycle.drain.finished", orgId, outcome: String(processed) });
  return processed;
}

async function observe(
  ctx: { session: SessionEventScope },
  event: GoalLifecycleEvent,
  sequence: number | null
): Promise<void> {
  return timeRuntimeStage(runtimeTimingScope(ctx, {
    data: { turnId: "turnId" in event ? event.turnId : undefined }, meta: { id: event.eventId }
  }), "goal_hook", () => observeGoalLifecycle(ctx, event, sequence));
}

async function observeGoalLifecycle(ctx: { session: SessionEventScope }, event: GoalLifecycleEvent, sequence: number | null): Promise<void> {
  const org = orgId(ctx);
  if (!org) {
    logGoalOperationalEvent({ phase: "lifecycle.observe.skipped", sessionId: ctx.session.id, eventId: event.eventId, eventType: event.type, outcome: "org_missing" });
    return;
  }
  const tenant = await getTenant(org);
  if (!tenant) {
    logGoalOperationalEvent({ phase: "lifecycle.observe.skipped", orgId: org, sessionId: ctx.session.id, eventId: event.eventId, eventType: event.type, outcome: "tenant_missing" });
    return;
  }
  const startedAt = Date.now();
  const scope = { orgId: org, sessionId: ctx.session.id, eventId: event.eventId, eventType: event.type, sequence };
  try {
    await withTenantDatabase(tenant.postgresUrl, async () => {
      // Turn evidence belongs to an accepted dispatch or claimed kickoff. A
      // future binding cannot make an ordinary turn eligible retroactively.
      // Session terminal has no turn identity: a Goal can attach after a
      // negative read, so keep its existing durable ingestion and drain.
      const terminal = event.type === "session.completed" || event.type === "session.failed";
      if (!terminal && !hasGoalAdmission(ctx.session) && await getConsoleChatGoalLifecycleMembership(org, ctx.session.id) === "ordinary") {
        logGoalOperationalEvent({ phase: "lifecycle.observe.skipped", ...scope, outcome: "goal_missing" });
        return;
      }
      logGoalOperationalEvent({ phase: "lifecycle.enqueue.started", ...scope });
      await enqueueConsoleChatGoalLifecycleEvent({
        orgId: org,
        eveEventId: event.eventId,
        sessionId: ctx.session.id,
        sequence,
        type: event.type,
        payload: event
      });
      logGoalOperationalEvent({ phase: "lifecycle.enqueue.succeeded", ...scope });
      await drainGoalLifecycleInbox(org);
    });
  } catch (error) {
    logGoalOperationalFailure({ phase: "lifecycle.observe.failed", durationMs: Date.now() - startedAt, ...scope }, error);
    throw error;
  }
  logGoalOperationalEvent({ phase: "lifecycle.observe.succeeded", durationMs: Date.now() - startedAt, ...scope });
}

function sequence(ctx: HookContext, turnId: string): number | null {
  return ctx.session.turn?.id === turnId ? ctx.session.turn.sequence : turnSequenceOf(turnId) ?? null;
}

function actionEvidence(data: {
  status: "completed" | "failed" | "rejected";
  result: { toolName?: string; output: unknown; isError?: boolean };
}): Extract<GoalLifecycleEvent, { type: "action.result" }>["evidence"] | null {
  const toolName = data.result.toolName;
  if (typeof toolName !== "string" || toolName.length === 0 || toolName.length > 200) return null;
  const display = safeToolDisplay(toolName, data.result.output);
  return {
    toolName,
    output: JSON.stringify({ status: data.status, ...(display === undefined ? {} : { display }) }),
    isError: data.status !== "completed" || data.result.isError === true
  };
}

/** Native facts feed the existing durable Goal inbox, with position-stable identities. */
export default defineHook({
  events: {
    "model.settled": async (event, ctx) => {
      const run = sessionTables(ctx.view).runs[event.data.runId];
      if (event.data.outcome !== "completed" || run === undefined || !("turnId" in run.owner)) return;
      const turnId = run.owner.turnId;
      await observe(ctx, { type: "message.completed", eventId: ctx.occurrence.idempotencyKey, turnId,
        finishReason: event.data.finishReason ?? "unknown", message: modelMessageText(ctx.view, turnId, run.runId) ?? null }, sequence(ctx, turnId));
    },
    "call.settled": async (event, ctx) => {
      const row = call(ctx.view, event.data.callId);
      if (row?.turnId === undefined || row.kind !== "tool") return;
      const evidence = actionEvidence({ status: event.data.outcome === "completed" ? "completed" : event.data.outcome === "rejected" ? "rejected" : "failed",
        result: { toolName: row.name, output: event.data.output, isError: event.data.outcome !== "completed" } });
      if (evidence !== null) await observe(ctx, {
        type: "action.result", eventId: ctx.occurrence.idempotencyKey, turnId: row.turnId, evidence
      }, sequence(ctx, row.turnId));
    },
    "interaction.opened": async (event, ctx) => {
      const row = interaction(ctx.view, event.data.interactionId);
      if (row === undefined) return;
      const eventId = ctx.occurrence.idempotencyKey, turnId = row.turnId;
      await observe(ctx, row.request.kind === "sign-in"
        ? { type: "authorization.required", eventId, turnId }
        : { type: "input.requested", eventId, turnId, requestId: row.interactionId }, sequence(ctx, turnId));
    },
    "interaction.settled": async (event, ctx) => {
      const row = interaction(ctx.view, event.data.interactionId);
      if (row === undefined) return;
      const eventId = ctx.occurrence.idempotencyKey, turnId = row.turnId;
      if (row.request.kind === "sign-in" && event.data.outcome !== "accepted") {
        await observe(ctx, { type: "authorization.completed", eventId, turnId,
          outcome: event.data.outcome === "failed" ? "failed"
            : event.data.outcome === "expired" ? "timed-out" : "declined" }, sequence(ctx, turnId));
        return;
      }
      const requests = interactions(ctx.view).filter(request => request.turnId === turnId);
      if (requests.some(request => request.status === "open")) return;
      const signIns = requests.filter(request => request.request.kind === "sign-in");
      if (requests.some(request => request.request.kind !== "sign-in")) {
        await observe(ctx, { type: "input.resolved", eventId: `${eventId}:input`, turnId, requestId: row.interactionId }, sequence(ctx, turnId));
      }
      if (signIns.length > 0 && signIns.every(request => request.outcome === "accepted")) {
        await observe(ctx, { type: "authorization.completed", eventId: `${eventId}:authorization`, turnId, outcome: "authorized" }, sequence(ctx, turnId));
      }
    },
    "turn.paused": async (event, ctx) => {
      const turnId = event.data.turnId, eventId = ctx.occurrence.idempotencyKey;
      await observe(ctx, event.data.awaiting.some(request => interaction(ctx.view, request.interactionId)?.request.kind === "sign-in")
        ? { type: "authorization.required", eventId, turnId }
        : { type: "input.requested", eventId, turnId, requestId: event.data.awaiting.map(request => request.interactionId).sort()[0] ?? null }, sequence(ctx, turnId));
    },
    "turn.settled": async (event, ctx) => {
      const eventId = ctx.occurrence.idempotencyKey, turnId = event.data.turnId;
      const data = settledTurnData(event.data, ctx.view);
      await observe(ctx, isCancelledTurn(data) ? { type: "turn.cancelled", eventId, turnId } : data.outcome === "failed"
        ? { type: "turn.failed", eventId, turnId, code: data.error?.code ?? "UNKNOWN" }
        : { type: data.outcome === "completed" ? "turn.completed" : "turn.cancelled", eventId, turnId }, sequence(ctx, turnId));
    },
    "session.ended": async (event, ctx) => observe(ctx, event.data.outcome === "failed"
      ? { type: "session.failed", eventId: ctx.occurrence.idempotencyKey, code: event.data.error?.code ?? "UNKNOWN" }
      : { type: "session.completed", eventId: ctx.occurrence.idempotencyKey }, null)
  }
});
