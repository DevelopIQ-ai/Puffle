import { randomBytes, randomUUID } from "node:crypto";
import {
  createConsoleChatGoal,
  continueAndReserveConsoleChatGoalDispatch,
  consoleChatGoalPauseReasonIsOwnerResumable,
  getConsoleChatGoal,
  getCurrentConsoleChatGoal,
  pauseConsoleChatGoal,
  reserveConsoleChatGoalDispatch,
  type ConsoleChatGoal,
  type ConsoleChatGoalBudget,
  type ConsoleChatGoalPauseReason,
  type ContinuedConsoleChatGoal,
  type CreatedConsoleChatGoal,
  type ReservedConsoleChatGoalDispatch
} from "@puffle/memory";
import { authorizeAutomationMemberOrganization } from "./automation-run-auth.ts";
import { memberSelectedCodexIsLinked } from "./codex-link.ts";
import { userClaudeIsLinked } from "./claude-link.ts";
import { getConsoleChatSummary } from "./console-store.ts";
import { goalModeModelEligibility } from "./goal-mode-eligibility.ts";
import { goalModeEnabled } from "./goal-mode-flag.ts";
import { memberByokProviders, memberModelChoice } from "./model-choice.ts";

export const GOAL_AUTO_TURN_LIMIT = 10;
export const GOAL_OBJECTIVE_LIMIT = 8_000;
export const GOAL_SUCCESS_CRITERIA_LIMIT = 16_000;

export class GoalModeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoalModeValidationError";
  }
}

export class GoalModeUnavailableError extends Error {
  readonly reason: ConsoleChatGoalPauseReason;

  constructor(reason: ConsoleChatGoalPauseReason) {
    super(`Goal mode is unavailable: ${reason}`);
    this.name = "GoalModeUnavailableError";
    this.reason = reason;
  }
}

export interface GoalModeMember {
  /** A verified bare Clerk user id or the `clerk:` principal form. */
  clerkUserId: string;
  clerkOrganizationId: string;
}

export interface GoalModeDependencies {
  goalModeEnabled(): boolean;
  getChat(orgId: string, sessionId: string): Promise<{ ownerId: string | null } | null>;
  createGoal(input: {
    orgId: string;
    sessionId: string;
    ownerClerkUserId: string;
    ownerClerkOrganizationId: string;
    objective: string;
    successCriteria: string;
    turnLimit: number;
    kickoff: { dispatchId: string; reservationToken: string };
  }): Promise<CreatedConsoleChatGoal>;
  getGoal(orgId: string, goalId: string): Promise<ConsoleChatGoal | null>;
  getCurrentGoal(orgId: string, sessionId: string): Promise<ConsoleChatGoal | null>;
  continueAndReserveDispatch(input: {
    orgId: string;
    goalId: string;
    expectedStateVersion: number;
    budgetEpoch?: string;
    dispatchId: string;
    reservationToken: string;
  }): Promise<ContinuedConsoleChatGoal | null>;
  pauseGoal(input: {
    orgId: string;
    goalId: string;
    expectedStateVersion: number;
    reason: ConsoleChatGoalPauseReason;
  }): Promise<ConsoleChatGoal | null>;
  reserveDispatch(input: {
    orgId: string;
    goalId: string;
    expectedGoalStateVersion: number;
  }): Promise<ReservedConsoleChatGoalDispatch>;
  authorizeMemberOrganization(orgId: string, authorization: GoalModeMember): Promise<void>;
  memberModelChoice(orgId: string, clerkUserId: string): Promise<string | null>;
  userCodexIsLinked(clerkUserId: string, member: { orgId: string; clerkOrganizationId: string }): Promise<boolean>;
  userClaudeIsLinked(clerkUserId: string): Promise<boolean>;
  memberByokProviders: typeof memberByokProviders;
}

const defaultDependencies: GoalModeDependencies = {
  goalModeEnabled,
  getChat: getConsoleChatSummary,
  createGoal: createConsoleChatGoal,
  getGoal: getConsoleChatGoal,
  getCurrentGoal: getCurrentConsoleChatGoal,
  continueAndReserveDispatch: continueAndReserveConsoleChatGoalDispatch,
  pauseGoal: pauseConsoleChatGoal,
  reserveDispatch: input => {
    const reservation = {
      ...input,
      dispatchId: randomUUID(),
      reservationToken: randomBytes(32).toString("base64url")
    };
    return reserveConsoleChatGoalDispatch(reservation);
  },
  authorizeMemberOrganization: authorizeAutomationMemberOrganization,
  memberModelChoice,
  userCodexIsLinked: memberSelectedCodexIsLinked,
  userClaudeIsLinked,
  memberByokProviders
};

function requiredText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string") throw new GoalModeValidationError(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new GoalModeValidationError(`${label} is required`);
  if (trimmed.length > maximum) throw new GoalModeValidationError(`${label} must be at most ${maximum} characters`);
  if (trimmed.includes("\0")) throw new GoalModeValidationError(`${label} contains an invalid character`);
  return trimmed;
}

export function validateGoalObjective(value: unknown): string {
  return requiredText(value, "objective", GOAL_OBJECTIVE_LIMIT);
}

export function validateGoalSuccessCriteria(value: unknown): string {
  return requiredText(value, "successCriteria", GOAL_SUCCESS_CRITERIA_LIMIT);
}

/** Converts the authenticated Clerk principal spelling into the stored bare user id. */
export function canonicalClerkUserId(value: unknown): string {
  const id = requiredText(value, "clerkUserId", 256);
  const bare = id.startsWith("clerk:") ? id.slice("clerk:".length) : id;
  if (bare.length === 0 || bare.includes(":")) throw new GoalModeValidationError("clerkUserId is invalid");
  return bare;
}

function requiredId(value: unknown, label: string): string {
  return requiredText(value, label, 256);
}

export interface ConsoleChatGoalProjection {
  goalId: string;
  sessionId: string;
  sessionGeneration: number;
  objective: string;
  successCriteria: string;
  lifecycleStatus: ConsoleChatGoal["lifecycleStatus"];
  pauseReason: ConsoleChatGoal["pauseReason"];
  blockedEvidence: string | null;
  completionEvidence: string | null;
  lastEvaluationReason?: string | null;
  acceptedCount: number;
  turnLimit: number;
  stateVersion: number;
  canControl: boolean;
  canPause: boolean;
  canContinue: boolean;
  canStop: boolean;
  activeTurnId: string | null;
  /** The exact unresolved Eve input/approval request, never arbitrary historical prompt state. */
  requestId: string | null;
}

/** Returns only goal state the console needs, never the owner or Clerk organization. */
export function projectConsoleChatGoal(
  goal: ConsoleChatGoal,
  budget: Pick<ConsoleChatGoalBudget, "acceptedCount" | "turnLimit">,
  verifiedClerkUserId: string | null | undefined,
  activeTurnId: string | null = null
): ConsoleChatGoalProjection {
  let canControl = false;
  try {
    canControl = verifiedClerkUserId !== null && verifiedClerkUserId !== undefined &&
      canonicalClerkUserId(verifiedClerkUserId) === goal.ownerClerkUserId;
  } catch {
    // An invalid identity must never expose owner controls or break a projection.
  }
  const continuationBlocked = !consoleChatGoalPauseReasonIsOwnerResumable(goal.pauseReason);
  return {
    goalId: goal.goalId,
    sessionId: goal.sessionId,
    sessionGeneration: goal.sessionGeneration,
    objective: goal.objective,
    successCriteria: goal.successCriteria,
    lifecycleStatus: goal.lifecycleStatus,
    pauseReason: goal.pauseReason,
    blockedEvidence: goal.pauseReason === "input_required" || goal.pauseReason === "approval_required" ? null : goal.blockedEvidence,
    completionEvidence: goal.completionEvidence,
    lastEvaluationReason: goal.lastEvaluationReason ?? null,
    acceptedCount: budget.acceptedCount,
    turnLimit: budget.turnLimit,
    stateVersion: goal.stateVersion,
    canControl,
    canPause: canControl && goal.lifecycleStatus === "active",
    canContinue: canControl && goal.lifecycleStatus === "paused" && !continuationBlocked,
    canStop: canControl && (goal.lifecycleStatus === "active" || goal.lifecycleStatus === "paused"),
    activeTurnId: goal.lifecycleStatus === "active" ? activeTurnId : null,
    requestId: goal.pauseReason === "input_required" || goal.pauseReason === "approval_required" ? goal.blockedEvidence : null
  };
}

export interface GoalModeDomain {
  prepare(input: {
    orgId: string;
    member: GoalModeMember;
    objective: unknown;
    successCriteria: unknown;
  }): Promise<{
    orgId: string;
    ownerClerkUserId: string;
    ownerClerkOrganizationId: string;
    objective: string;
    successCriteria: string;
  }>;
  start(input: {
    orgId: string;
    sessionId: string;
    member: GoalModeMember;
    objective: unknown;
    successCriteria: unknown;
  }): Promise<CreatedConsoleChatGoal>;
  continue(input: {
    orgId: string;
    goalId: string;
    member: GoalModeMember;
    expectedStateVersion: number;
    sessionId?: string;
  }): Promise<ContinuedConsoleChatGoal | null>;
  reserveDispatch(input: { orgId: string; goalId: string }): Promise<ReservedConsoleChatGoalDispatch>;
  pauseForOwnerMessage(input: { orgId: string; sessionId: string; member: GoalModeMember }): Promise<ConsoleChatGoal | null>;
}

function memberForGoal(goal: ConsoleChatGoal): GoalModeMember {
  return { clerkUserId: goal.ownerClerkUserId, clerkOrganizationId: goal.ownerClerkOrganizationId };
}

function assertOwner(goal: ConsoleChatGoal, member: GoalModeMember): void {
  if (canonicalClerkUserId(member.clerkUserId) !== goal.ownerClerkUserId) {
    throw new GoalModeValidationError("goal owner does not match the verified Clerk member");
  }
}

/** Creates a goal domain with seams for persistence, Clerk, and model checks. */
export function createGoalModeDomain(overrides: Partial<GoalModeDependencies> = {}): GoalModeDomain {
  const dependencies = { ...defaultDependencies, ...overrides };

  async function prepare(input: {
    orgId: string;
    member: GoalModeMember;
    objective: unknown;
    successCriteria: unknown;
  }) {
    const orgId = requiredId(input.orgId, "orgId");
    const ownerClerkUserId = canonicalClerkUserId(input.member.clerkUserId);
    const ownerClerkOrganizationId = requiredId(input.member.clerkOrganizationId, "clerkOrganizationId");
    const objective = validateGoalObjective(input.objective);
    const successCriteria = validateGoalSuccessCriteria(input.successCriteria);
    if (!dependencies.goalModeEnabled()) throw new GoalModeUnavailableError("rollout_disabled");
    try {
      await dependencies.authorizeMemberOrganization(orgId, { clerkUserId: ownerClerkUserId, clerkOrganizationId: ownerClerkOrganizationId });
    } catch {
      throw new GoalModeUnavailableError("authorization_required");
    }
    const modelEligibility = await goalModeModelEligibility({
      orgId,
      clerkUserId: ownerClerkUserId,
      clerkOrganizationId: ownerClerkOrganizationId,
      memberModelChoice: dependencies.memberModelChoice,
      userCodexIsLinked: dependencies.userCodexIsLinked,
      userClaudeIsLinked: dependencies.userClaudeIsLinked,
      memberByokProviders: dependencies.memberByokProviders
    });
    if (modelEligibility !== "eligible") throw new GoalModeUnavailableError(modelEligibility);
    return { orgId, ownerClerkUserId, ownerClerkOrganizationId, objective, successCriteria };
  }

  async function eligibility(goal: ConsoleChatGoal): Promise<void> {
    let reason: ConsoleChatGoalPauseReason | null = null;
    if (!dependencies.goalModeEnabled()) {
      reason = "rollout_disabled";
    } else {
      try {
        await dependencies.authorizeMemberOrganization(goal.orgId, memberForGoal(goal));
      } catch {
        reason = "authorization_required";
      }
      if (reason === null) {
        const modelEligibility = await goalModeModelEligibility({
          orgId: goal.orgId,
          clerkUserId: goal.ownerClerkUserId,
          clerkOrganizationId: goal.ownerClerkOrganizationId,
          memberModelChoice: dependencies.memberModelChoice,
          userCodexIsLinked: dependencies.userCodexIsLinked,
          userClaudeIsLinked: dependencies.userClaudeIsLinked,
          memberByokProviders: dependencies.memberByokProviders
        });
        reason = modelEligibility === "eligible" ? null : modelEligibility;
      }
    }
    if (reason === null) return;
    if (goal.lifecycleStatus === "active" || goal.lifecycleStatus === "paused") {
      await dependencies.pauseGoal({
        orgId: goal.orgId,
        goalId: goal.goalId,
        expectedStateVersion: goal.stateVersion,
        reason
      });
    }
    throw new GoalModeUnavailableError(reason);
  }

  return {
    prepare,
    async start(input) {
      const prepared = await prepare(input);
      const orgId = prepared.orgId;
      const sessionId = requiredId(input.sessionId, "sessionId");
      const chat = await dependencies.getChat(orgId, sessionId);
      if (chat === null) throw new GoalModeValidationError("goal requires an existing claimed chat");
      if (chat.ownerId === null || canonicalClerkUserId(chat.ownerId) !== prepared.ownerClerkUserId) {
        throw new GoalModeValidationError("goal requires the verified owner of the claimed chat");
      }
      return dependencies.createGoal({
        orgId,
        sessionId,
        ownerClerkUserId: prepared.ownerClerkUserId,
        ownerClerkOrganizationId: prepared.ownerClerkOrganizationId,
        objective: prepared.objective,
        successCriteria: prepared.successCriteria,
        turnLimit: GOAL_AUTO_TURN_LIMIT,
        kickoff: {
          dispatchId: randomUUID(),
          reservationToken: randomBytes(32).toString("base64url")
        }
      });
    },

    async continue(input) {
      const orgId = requiredId(input.orgId, "orgId");
      const goalId = requiredId(input.goalId, "goalId");
      const goal = await dependencies.getGoal(orgId, goalId);
      if (goal === null) return null;
      assertOwner(goal, input.member);
      await eligibility(goal);
      if (!consoleChatGoalPauseReasonIsOwnerResumable(goal.pauseReason)) return null;
      return dependencies.continueAndReserveDispatch({
        orgId,
        goalId,
        expectedStateVersion: input.expectedStateVersion,
        ...(goal.pauseReason === "limit_reached" ? { budgetEpoch: randomUUID() } : {}),
        dispatchId: randomUUID(),
        reservationToken: randomBytes(32).toString("base64url")
      });
    },

    async reserveDispatch(input) {
      const orgId = requiredId(input.orgId, "orgId");
      const goalId = requiredId(input.goalId, "goalId");
      const goal = await dependencies.getGoal(orgId, goalId);
      if (goal === null) throw new GoalModeValidationError("goal was not found");
      await eligibility(goal);
      return dependencies.reserveDispatch({ orgId, goalId, expectedGoalStateVersion: goal.stateVersion });
    },

    async pauseForOwnerMessage(input) {
      const orgId = requiredId(input.orgId, "orgId");
      const sessionId = requiredId(input.sessionId, "sessionId");
      const goal = await dependencies.getCurrentGoal(orgId, sessionId);
      if (goal === null || goal.lifecycleStatus !== "active") return null;
      if (canonicalClerkUserId(input.member.clerkUserId) !== goal.ownerClerkUserId) return null;
      return dependencies.pauseGoal({
        orgId,
        goalId: goal.goalId,
        expectedStateVersion: goal.stateVersion,
        reason: "owner_paused"
      });
    }
  };
}
