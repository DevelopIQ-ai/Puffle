import {
  claimConsoleChatGoalDraft,
  getTenant,
  recordSessionOwner,
  turnReadScope,
  withReadScope,
  withTenantDatabase,
  type ConsoleChatGoal
} from "@puffle/memory";
import { createHash } from "node:crypto";
import { setChatRunStatus } from "./console-store.ts";
import { logGoalOperationalEvent, logGoalOperationalFailure } from "./goal-observability.ts";
import { requireOrgCaller, type OrgScopedContext } from "./org.ts";
import { consoleChatOwnerOptions } from "./console-chat-visibility.ts";

const GOAL_AUTO_TURN_LIMIT = 10;

export interface NewChatGoalClaimInput {
  orgId: string;
  draftKey: string;
  ownerClerkUserId: string;
  ownerClerkOrganizationId: string;
  sessionId: string;
  turnId: string;
  eventId: string;
  sequence: number;
  turnLimit: number;
  continuedFrom?: string;
}

export interface NewChatGoalStartDependencies {
  claimNewChatGoal(input: NewChatGoalClaimInput): Promise<ConsoleChatGoal | null>;
}

const newChatGoalStartDependencies: NewChatGoalStartDependencies = {
  claimNewChatGoal: claimNewChatGoalTurn
};

/** A server-admitted Goal start must never quietly become an ordinary chat. */
export class GoalStartClaimError extends Error {
  constructor() {
    super("Goal Mode could not start this chat. Reopen /goal and try again.");
    this.name = "GoalStartClaimError";
  }
}

function text(value: unknown, maximum = 500): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : null;
}

function kickoffEventId(sessionId: string, turnId: string): string {
  return `goal-start:${createHash("sha256").update(sessionId).update("\\0").update(turnId).digest("hex")}`;
}

/**
 * Claims the prepared Goal draft at the verified sequence-zero channel event.
 * The session initiator carries the admission proof while the current caller
 * still supplies the organization scope for this turn.
 */
export async function claimVerifiedNewChatGoalTurn(
  ctx: OrgScopedContext,
  eventSequence: unknown,
  dependencies: NewChatGoalStartDependencies = newChatGoalStartDependencies
): Promise<ConsoleChatGoal | null> {
  const initiator = ctx.session.auth.initiator ?? ctx.session.auth.current;
  const sessionId = text(ctx.session.id);
  const turnId = text(ctx.session.turn?.id);
  if (initiator?.attributes?.goalStartVerified !== "1") {
    logGoalOperationalEvent({ phase: "goal_start.claim.skipped", sessionId: sessionId ?? undefined, turnId: turnId ?? undefined, outcome: "not_goal_start" });
    return null;
  }
  if (eventSequence !== 0) {
    logGoalOperationalEvent({ phase: "goal_start.claim.skipped", sessionId: sessionId ?? undefined, turnId: turnId ?? undefined, outcome: "not_initial_turn" });
    return null;
  }

  const draftKey = text(initiator.attributes.consoleDraftKey, 200);
  const goalDraftKey = text(initiator.attributes.goalStartDraftKey, 200);
  const ownerClerkUserId = text(initiator.attributes.clerkUserId, 256);
  const ownerClerkOrganizationId = text(initiator.attributes.clerkOrganizationId, 256);
  const ownerOrgId = text(initiator.attributes.orgId, 64);
  if (initiator.authenticator !== "clerk" || initiator.principalType !== "user"
    || sessionId === null || turnId === null || draftKey === null || draftKey !== goalDraftKey
    || ownerClerkUserId === null || ownerClerkOrganizationId === null || ownerOrgId === null) {
    logGoalOperationalEvent({ phase: "goal_start.claim.rejected", sessionId: sessionId ?? undefined, turnId: turnId ?? undefined, outcome: "invalid_admission" });
    throw new GoalStartClaimError();
  }

  let caller;
  try {
    caller = requireOrgCaller(ctx);
  } catch (error) {
    logGoalOperationalFailure({ phase: "goal_start.claim.rejected", sessionId, turnId, outcome: "caller_unverified" }, error);
    throw new GoalStartClaimError();
  }
  if (caller.principalType !== "user" || caller.orgId !== ownerOrgId || caller.clerkUserId !== ownerClerkUserId
    || caller.clerkOrganizationId !== ownerClerkOrganizationId) {
    logGoalOperationalEvent({ phase: "goal_start.claim.rejected", orgId: caller.orgId, sessionId, turnId, outcome: "caller_mismatch" });
    throw new GoalStartClaimError();
  }

  const scope = { orgId: caller.orgId, sessionId, turnId };
  logGoalOperationalEvent({ phase: "goal_start.claim.started", ...scope });
  let claimed: ConsoleChatGoal | null;
  const { continuedFrom } = consoleChatOwnerOptions(initiator);
  try {
    claimed = await dependencies.claimNewChatGoal({
      orgId: caller.orgId,
      draftKey,
      ownerClerkUserId,
      ownerClerkOrganizationId,
      sessionId,
      turnId,
      eventId: kickoffEventId(sessionId, turnId),
      sequence: eventSequence,
      turnLimit: GOAL_AUTO_TURN_LIMIT,
      ...(continuedFrom === undefined ? {} : { continuedFrom })
    });
  } catch (error) {
    logGoalOperationalFailure({ phase: "goal_start.claim.failed", ...scope }, error);
    throw error;
  }
  if (claimed === null) {
    logGoalOperationalEvent({ phase: "goal_start.claim.rejected", outcome: "draft_unavailable", ...scope });
    throw new GoalStartClaimError();
  }
  logGoalOperationalEvent({ phase: "goal_start.claim.succeeded", goalId: claimed.goalId, generation: claimed.sessionGeneration, goalStateVersion: claimed.stateVersion, ...scope });
  return claimed;
}

/**
 * Claims a prepared browser Goal Mode draft only after the first Eve turn has
 * a durable session id and a verified owner. The normal channel observer makes
 * the same writes independently, so all of these operations are idempotent.
 */
export async function claimNewChatGoalTurn(input: NewChatGoalClaimInput): Promise<ConsoleChatGoal | null> {
  return withReadScope(async () => claimNewChatGoalTurnScoped(input), turnReadScope(`${input.sessionId}:${input.turnId}`));
}

async function claimNewChatGoalTurnScoped(input: NewChatGoalClaimInput): Promise<ConsoleChatGoal | null> {
  const tenant = await getTenant(input.orgId);
  const scope = { orgId: input.orgId, sessionId: input.sessionId, turnId: input.turnId };
  if (tenant === null) {
    logGoalOperationalEvent({ phase: "goal_start.persistence.skipped", outcome: "tenant_missing", ...scope });
    return null;
  }
  logGoalOperationalEvent({ phase: "goal_start.persistence.started", ...scope });
  await recordSessionOwner(input.sessionId, input.orgId, input.ownerClerkUserId,
    { chat: true, ...(input.continuedFrom === undefined ? {} : { continuedFrom: input.continuedFrom }) });
  return withTenantDatabase(tenant.postgresUrl, async () => {
    await setChatRunStatus(
      input.orgId,
      input.sessionId,
      "running",
      input.sequence,
      input.ownerClerkUserId,
      input.draftKey
    );
    const claimed = await claimConsoleChatGoalDraft({
      orgId: input.orgId,
      draftKey: input.draftKey,
      ownerClerkUserId: input.ownerClerkUserId,
      ownerClerkOrganizationId: input.ownerClerkOrganizationId,
      sessionId: input.sessionId,
      kickoffTurnId: input.turnId,
      kickoffEventId: input.eventId,
      turnLimit: input.turnLimit,
      admittedGoalStart: true
    });
    logGoalOperationalEvent({
      phase: "goal_start.persistence.succeeded",
      goalId: claimed?.goalId,
      generation: claimed?.sessionGeneration,
      goalStateVersion: claimed?.stateVersion,
      outcome: claimed === null ? "draft_unavailable" : "claimed",
      ...scope
    });
    return claimed;
  });
}
