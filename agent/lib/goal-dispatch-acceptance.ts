import { createHash } from "node:crypto";
import {
  acceptConsoleChatGoalDispatchObservation,
  type ConsoleChatGoalDispatch
} from "@puffle/memory";
import { logGoalOperationalEvent, logGoalOperationalFailure } from "./goal-observability.ts";
import { requireOrgCaller, withOrgScope, type OrgScopedContext } from "./org.ts";

export interface GoalDispatchStartDependencies {
  withTenantScope<T>(ctx: OrgScopedContext, work: () => Promise<T>): Promise<T>;
  acceptDispatch(input: {
    orgId: string;
    dispatchId: string;
    expectedStateVersion: number;
    expectedGoalStateVersion: number;
    eveTurnId: string;
    acceptedEventId: string;
    acceptedSessionId: string;
    acceptedSessionGeneration: number;
  }): Promise<ConsoleChatGoalDispatch | null>;
}

const goalDispatchStartDependencies: GoalDispatchStartDependencies = {
  withTenantScope: (ctx, work) => withOrgScope(ctx, work),
  acceptDispatch: acceptConsoleChatGoalDispatchObservation
};

/** An admitted Goal dispatch must never reach the model without acceptance. */
export class GoalDispatchStartError extends Error {
  constructor() {
    super("Goal Mode could not continue this chat. Reopen Goal Mode and try again.");
    this.name = "GoalDispatchStartError";
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 500 ? value : null;
}

function version(value: unknown): number | null {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function acceptedEventId(sessionId: string, turnId: string): string {
  return `goal-dispatch-start:${createHash("sha256").update(sessionId).update("\\0").update(turnId).digest("hex")}`;
}

/**
 * Accepts an internally authenticated Goal dispatch at `turn.started`, before
 * dynamic instructions decide whether to expose the active Goal prompt.
 */
export async function acceptGoalDispatchTurnStart(
  ctx: OrgScopedContext,
  dependencies: GoalDispatchStartDependencies = goalDispatchStartDependencies
): Promise<ConsoleChatGoalDispatch | null> {
  const current = ctx.session.auth.current;
  const sessionId = text(ctx.session.id);
  const turnId = text(ctx.session.turn?.id);
  if (current?.authenticator !== "goal") {
    logGoalOperationalEvent({ phase: "goal_dispatch.acceptance.skipped", sessionId: sessionId ?? undefined, turnId: turnId ?? undefined, outcome: "not_goal_dispatch" });
    return null;
  }

  const dispatchId = text(current.attributes?.goalDispatchId);
  const dispatchStateVersion = version(current.attributes?.goalDispatchStateVersion);
  const goalStateVersion = version(current.attributes?.goalStateVersion);
  const generation = version(current.attributes?.goalSessionGeneration);
  if (sessionId === null || turnId === null || dispatchId === null || dispatchStateVersion === null
    || goalStateVersion === null || generation === null || text(current.attributes?.goalSessionId) !== sessionId) {
    logGoalOperationalEvent({ phase: "goal_dispatch.acceptance.rejected", sessionId: sessionId ?? undefined, turnId: turnId ?? undefined, dispatchId: dispatchId ?? undefined, outcome: "invalid_admission" });
    throw new GoalDispatchStartError();
  }

  let caller;
  try {
    caller = requireOrgCaller(ctx);
  } catch (error) {
    logGoalOperationalFailure({ phase: "goal_dispatch.acceptance.rejected", sessionId, turnId, dispatchId, generation, goalStateVersion, dispatchStateVersion, outcome: "caller_unverified" }, error);
    throw new GoalDispatchStartError();
  }
  const scope = {
    orgId: caller.orgId,
    sessionId,
    turnId,
    dispatchId,
    generation,
    goalStateVersion,
    dispatchStateVersion
  };
  logGoalOperationalEvent({ phase: "goal_dispatch.acceptance.started", ...scope });
  let accepted: ConsoleChatGoalDispatch | null;
  try {
    accepted = await dependencies.withTenantScope(ctx, () => dependencies.acceptDispatch({
      orgId: caller.orgId,
      dispatchId,
      expectedStateVersion: dispatchStateVersion,
      expectedGoalStateVersion: goalStateVersion,
      eveTurnId: turnId,
      acceptedEventId: acceptedEventId(sessionId, turnId),
      acceptedSessionId: sessionId,
      acceptedSessionGeneration: generation
    }));
  } catch (error) {
    logGoalOperationalFailure({ phase: "goal_dispatch.acceptance.failed", ...scope }, error);
    throw error;
  }
  if (accepted === null) {
    logGoalOperationalEvent({ phase: "goal_dispatch.acceptance.rejected", outcome: "stale_or_ineligible", ...scope });
    throw new GoalDispatchStartError();
  }
  logGoalOperationalEvent({ phase: "goal_dispatch.acceptance.succeeded", goalId: accepted.goalId, outcome: accepted.status, ...scope });
  return accepted;
}
