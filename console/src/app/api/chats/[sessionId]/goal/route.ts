import { NextResponse } from "next/server";
import { consoleSessionBearer } from "@/lib/server/auth-session";
import { Client } from "eve/client";
import {
  getCurrentConsoleChatGoal,
  getCurrentConsoleChatGoalBudget,
  getAcceptedConsoleChatGoalTurn,
  pauseConsoleChatGoal,
  stopConsoleChatGoalWithTurn
} from "@puffle/memory";
import {
  GoalModeUnavailableError,
  GoalModeValidationError,
  createGoalModeDomain,
  projectConsoleChatGoal
} from "../../../../../../../agent/lib/chat-goals";
import { createGoalOrchestrator } from "../../../../../../../agent/lib/goal-orchestrator";
import { chatPermission, getConsoleChatSummary, withConsoleOrg } from "@/lib/server/console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const ACTIONS = new Set(["pause", "continue", "stop"]);

type GoalAction = "pause" | "continue" | "stop";

export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) return badSession();
    const permission = await permissionForChat(orgId, caller, sessionId);
    if (permission === null) return notFound();
    diagnostics.chat(sessionId, permission);

    const goal = await getCurrentConsoleChatGoal(orgId, sessionId);
    if (goal === null) return response({ ok: true, goal: null });
    const budget = await getCurrentConsoleChatGoalBudget(orgId, goal.goalId);
    if (budget === null) return unavailable();
    const projected = await project(goal, budget, caller.userId);
    return response({ ok: true, goal: projected });
  }, "/api/chats/[sessionId]/goal");
}

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) return badSession();
    const permission = await permissionForChat(orgId, caller, sessionId);
    if (permission === null) return notFound();
    if (permission !== "owner") return forbidden();
    diagnostics.chat(sessionId, permission);
    const chat = await getConsoleChatSummary(orgId, sessionId);
    if (chat?.status === "failed") return response({ ok: false, error: "chat_session_retired" }, 409);

    const body = await jsonObject(request);
    if (body === null || !only(body, ["objective", "successCriteria"])) return invalidGoal();
    try {
      const started = await createGoalModeDomain().start({
        orgId,
        sessionId,
        member: { clerkUserId: caller.userId, clerkOrganizationId: caller.clerkOrgId },
        objective: body.objective,
        successCriteria: body.successCriteria
      });
      const dispatch = await createGoalOrchestrator().dispatchReserved(orgId, started.kickoff);
      if (dispatch === "ambiguous") return response({ ok: false, error: "goal_dispatch_ambiguous" }, 409);
      if (dispatch === "unavailable") return unavailable("goal_dispatch_unavailable");
      if (dispatch === "stale") return conflict();
      const goal = await getCurrentConsoleChatGoal(orgId, sessionId) ?? started;
      const budget = await getCurrentConsoleChatGoalBudget(orgId, goal.goalId);
      if (budget === null) return unavailable();
      return response({ ok: true, goal: await project(goal, budget, caller.userId) }, 201);
    } catch (cause) {
      return goalError(cause);
    }
  }, "/api/chats/[sessionId]/goal");
}

export async function PATCH(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) return badSession();
    const permission = await permissionForChat(orgId, caller, sessionId);
    if (permission === null) return notFound();
    if (permission !== "owner") return forbidden();
    diagnostics.chat(sessionId, permission);

    const body = await jsonObject(request);
    if (body === null || !only(body, ["action", "expectedStateVersion"]) || !ACTIONS.has(body.action as string)
      || !Number.isSafeInteger(body.expectedStateVersion) || (body.expectedStateVersion as number) < 0) {
      return invalidAction();
    }
    const goal = await getCurrentConsoleChatGoal(orgId, sessionId);
    if (goal === null || goal.ownerClerkUserId !== caller.userId) return notFound();

    try {
      const action = body.action as GoalAction;
      if (action === "continue") {
        const continued = await continueGoal({
          orgId,
          goalId: goal.goalId,
          member: { clerkUserId: caller.userId, clerkOrganizationId: caller.clerkOrgId },
          expectedStateVersion: body.expectedStateVersion as number
        });
        if (continued === null) return conflict();
        const dispatch = await createGoalOrchestrator().dispatchReserved(orgId, continued.continuation);
        if (dispatch === "ambiguous") return response({ ok: false, error: "goal_dispatch_ambiguous" }, 409);
        if (dispatch === "unavailable") return unavailable("goal_dispatch_unavailable");
        if (dispatch === "stale") return conflict();
        const budget = await getCurrentConsoleChatGoalBudget(orgId, continued.goal.goalId);
        if (budget === null) return unavailable();
        return response({ ok: true, goal: await project(continued.goal, budget, caller.userId) });
      }
      let stoppedTurnId: string | null = null;
      const updated = action === "pause"
          ? await pauseConsoleChatGoal({
            orgId,
            goalId: goal.goalId,
            expectedStateVersion: body.expectedStateVersion as number,
            reason: "owner_paused"
          })
          : await (async () => {
            const stopped = await stopConsoleChatGoalWithTurn({ orgId, goalId: goal.goalId, expectedStateVersion: body.expectedStateVersion as number });
            stoppedTurnId = stopped?.activeTurnId ?? null;
            return stopped?.goal ?? null;
          })();
      if (updated === null) return conflict();
      if (action === "stop" && stoppedTurnId !== null) {
        await cancelGoalTurn(request, goal.sessionId, stoppedTurnId).catch(() => undefined);
      }
      const budget = await getCurrentConsoleChatGoalBudget(orgId, updated.goalId);
      if (budget === null) return unavailable();
      return response({ ok: true, goal: await project(updated, budget, caller.userId) });
    } catch (cause) {
      return goalError(cause);
    }
  }, "/api/chats/[sessionId]/goal");
}

async function continueGoal(input: Parameters<ReturnType<typeof createGoalModeDomain>["continue"]>[0]) {
  const domain = createGoalModeDomain();
  return domain.continue(input);
}

function response(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "private, no-store" } });
}

async function project(
  goal: NonNullable<Awaited<ReturnType<typeof getCurrentConsoleChatGoal>>>,
  budget: NonNullable<Awaited<ReturnType<typeof getCurrentConsoleChatGoalBudget>>>,
  clerkUserId: string
) {
  const activeTurnId = goal.lifecycleStatus === "active" ? await activeGoalTurn(goal) : null;
  return projectConsoleChatGoal(goal, budget, clerkUserId, activeTurnId);
}

function activeGoalTurn(goal: NonNullable<Awaited<ReturnType<typeof getCurrentConsoleChatGoal>>>): Promise<string | null> {
  return getAcceptedConsoleChatGoalTurn(goal.orgId, goal.goalId)
    .then(turnId => turnId ?? goal.kickoffTurnId ?? null);
}

/**
 * Stop persists first. This server-side, ID-pinned Eve client then requests a
 * cooperative cancellation of only the turn the goal currently owns. A stale
 * or failed cancellation never changes the absorbing stopped state.
 */
async function cancelGoalTurn(request: Request, sessionId: string, turnId: string): Promise<void> {
  const token = await consoleSessionBearer();
  if (!token) return;
  await new Client({ baseUrl: new URL(request.url).origin, auth: { bearer: token } })
    .sessions.attach(sessionId)
    .cancel({ turnId });
}

function badSession(): NextResponse {
  return response({ ok: false, error: "bad_session_id" }, 400);
}

function invalidGoal(): NextResponse {
  return response({ ok: false, error: "invalid_goal" }, 400);
}

function invalidAction(): NextResponse {
  return response({ ok: false, error: "invalid_goal_action" }, 400);
}

function forbidden(): NextResponse {
  return response({ ok: false, error: "owner_required" }, 403);
}

function notFound(): NextResponse {
  return response({ ok: false, error: "not_found" }, 404);
}

function conflict(): NextResponse {
  return response({ ok: false, error: "goal_state_conflict" }, 409);
}

function unavailable(code = "goal_mode_unavailable"): NextResponse {
  return response({ ok: false, error: code }, 503);
}

function goalError(cause: unknown): NextResponse {
  if (cause instanceof GoalModeValidationError) {
    if (cause.message === "chat already has an active goal") return conflict();
    if (cause.message === "goal requires an existing claimed chat") return notFound();
    return invalidGoal();
  }
  if (cause instanceof GoalModeUnavailableError) {
    if (cause.reason === "authorization_required") return response({ ok: false, error: cause.reason }, 403);
    if (cause.reason === "model_changed" || cause.reason === "codex_unavailable") {
      return response({ ok: false, error: cause.reason }, 409);
    }
    if (cause.reason === "rollout_disabled") return unavailable(cause.reason);
    return unavailable(cause.reason);
  }
  if (cause instanceof Error && cause.message === "chat already has an active goal") return conflict();
  if (cause instanceof Error && cause.message === "goal requires an existing claimed chat") return notFound();
  throw cause;
}

async function permissionForChat(orgId: string, caller: Parameters<typeof chatPermission>[1], sessionId: string) {
  const permission = await chatPermission(orgId, caller, sessionId);
  if (permission === "none" || permission === "unclaimed" || await getConsoleChatSummary(orgId, sessionId) === null) return null;
  return permission;
}

async function jsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const body: unknown = await request.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

function only(body: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(body).every((key) => keys.includes(key));
}
