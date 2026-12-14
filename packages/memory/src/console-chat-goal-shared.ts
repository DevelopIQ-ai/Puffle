import { createHash, randomBytes } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";

export const CONSOLE_CHAT_GOAL_PAUSE_REASONS = [
  "input_required", "approval_required", "authorization_required", "model_changed",
  "codex_unavailable", "billing_paused", "turn_failed", "turn_cancelled",
  "session_terminal", "dispatch_ambiguous", "evaluation_uncertain", "owner_input_required",
  "owner_paused", "rollout_disabled", "limit_reached", "goal_blocked"
] as const;
export type ConsoleChatGoalPauseReason = (typeof CONSOLE_CHAT_GOAL_PAUSE_REASONS)[number];
export type ConsoleChatGoalLifecycleStatus = "active" | "paused" | "completed" | "stopped";
export type ConsoleChatGoalDispatchStatus = "reserved" | "sending" | "accepted" | "settled" | "failed" | "ambiguous";
export type ConsoleChatGoalDispatchKind = "kickoff" | "continuation";
export type ConsoleChatGoalEvaluationStatus = "collecting" | "claimed" | "continued" | "completed" | "paused" | "uncertain";
export type ConsoleChatGoalEvaluationVerdict = "continue" | "complete" | "pause";

export interface ConsoleChatGoal {
  orgId: string;
  goalId: string;
  sourceSessionId: string;
  sessionId: string;
  sessionGeneration: number;
  ownerClerkUserId: string;
  ownerClerkOrganizationId: string;
  objective: string;
  successCriteria: string;
  lifecycleStatus: ConsoleChatGoalLifecycleStatus;
  pauseReason: ConsoleChatGoalPauseReason | null;
  blockedEvidence: string | null;
  blockedAt: Date | null;
  completionEvidence: string | null;
  completedAt: Date | null;
  lastEvaluationReason?: string | null;
  lastEvaluatedAt?: Date | null;
  kickoffTurnId: string | null;
  kickoffEventId: string | null;
  currentBudgetEpoch: string;
  stateVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConsoleChatGoalBudget {
  orgId: string;
  goalId: string;
  budgetEpoch: string;
  turnLimit: number;
  acceptedCount: number;
  openedAt: Date;
  closedAt: Date | null;
}

export interface ConsoleChatGoalDispatch {
  orgId: string;
  dispatchId: string;
  goalId: string;
  budgetEpoch: string;
  ordinal: number;
  kind?: ConsoleChatGoalDispatchKind;
  expectedMessageDigest?: string | null;
  sessionId: string;
  sessionGeneration: number;
  goalStateVersion: number;
  status: ConsoleChatGoalDispatchStatus;
  stateVersion: number;
  claimedAt: Date | null;
  nextAttemptAt: Date;
  attemptCount: number;
  eveTurnId: string | null;
  acceptedEventId: string | null;
  acceptedAt: Date | null;
  settledAt: Date | null;
  lastErrorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReservedConsoleChatGoalDispatch {
  dispatch: ConsoleChatGoalDispatch;
  reservationToken: string;
}

export interface CreatedConsoleChatGoal extends ConsoleChatGoal {
  kickoff: ReservedConsoleChatGoalDispatch;
}

/** One owner Continue transition and the one capability it is allowed to mint. */
export interface ContinuedConsoleChatGoal {
  goal: ConsoleChatGoal;
  continuation: ReservedConsoleChatGoalDispatch;
}

export interface ClaimedConsoleChatGoalDispatch {
  dispatch: ConsoleChatGoalDispatch;
  claimToken: string;
}

export interface ConsoleChatGoalToolEvidence {
  toolName: string;
  output: string;
  isError: boolean;
}

export interface ConsoleChatGoalEvaluation {
  orgId: string;
  goalId: string;
  sessionId: string;
  sessionGeneration: number;
  turnId: string;
  status: ConsoleChatGoalEvaluationStatus;
  assistantMessage: string | null;
  toolEvidence: readonly ConsoleChatGoalToolEvidence[];
  expectedGoalStateVersion: number | null;
  verdict: ConsoleChatGoalEvaluationVerdict | null;
  reason: string | null;
  completionEvidence: string | null;
  createdAt: Date;
  updatedAt: Date;
  settledAt: Date | null;
}

export interface ClaimedConsoleChatGoalEvaluation {
  evaluation: ConsoleChatGoalEvaluation;
  turnEvidence: readonly ConsoleChatGoalEvaluation[];
  claimToken: string;
}

export interface GoalRow extends QueryResultRow {
  org_id: string;
  goal_id: string;
  source_session_id: string;
  session_id: string;
  session_generation: string | number;
  owner_clerk_user_id: string;
  owner_clerk_organization_id: string;
  objective: string;
  success_criteria: string;
  lifecycle_status: ConsoleChatGoalLifecycleStatus;
  pause_reason: ConsoleChatGoalPauseReason | null;
  blocked_evidence: string | null;
  blocked_at: Date | null;
  completion_evidence: string | null;
  completed_at: Date | null;
  last_evaluation_reason: string | null;
  last_evaluated_at: Date | null;
  kickoff_turn_id: string | null;
  kickoff_event_id: string | null;
  kickoff_retired_at: Date | null;
  current_budget_epoch: string;
  state_version: string | number;
  created_at: Date;
  updated_at: Date;
}

export interface BudgetRow extends QueryResultRow {
  org_id: string;
  goal_id: string;
  budget_epoch: string;
  turn_limit: number;
  accepted_count: number;
  opened_at: Date;
  closed_at: Date | null;
}

export interface DispatchRow extends QueryResultRow {
  org_id: string;
  dispatch_id: string;
  goal_id: string;
  budget_epoch: string;
  ordinal: string | number;
  kind: ConsoleChatGoalDispatchKind;
  expected_message_digest: string | null;
  session_id: string;
  session_generation: string | number;
  goal_state_version: string | number;
  status: ConsoleChatGoalDispatchStatus;
  state_version: string | number;
  reservation_token_digest: string;
  lease_token_digest: string | null;
  lease_until: Date | null;
  settlement_token_digest: string | null;
  claimed_at: Date | null;
  next_attempt_at: Date;
  attempt_count: number;
  eve_turn_id: string | null;
  accepted_event_id: string | null;
  accepted_at: Date | null;
  settled_at: Date | null;
  last_error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface GoalEvaluationRow extends QueryResultRow {
  org_id: string;
  goal_id: string;
  session_id: string;
  session_generation: string | number;
  turn_id: string;
  status: ConsoleChatGoalEvaluationStatus;
  assistant_message: string | null;
  tool_evidence: unknown;
  expected_goal_state_version: string | number | null;
  claim_token_digest: string | null;
  lease_until: Date | null;
  verdict: ConsoleChatGoalEvaluationVerdict | null;
  reason: string | null;
  completion_evidence: string | null;
  created_at: Date;
  updated_at: Date;
  settled_at: Date | null;
}

interface DispatchIdentity extends QueryResultRow {
  goal_id: string;
  budget_epoch: string;
}

export function required(value: string, label: string, maximum = 200): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maximum) throw new Error(`${label} is required`);
  return trimmed;
}

export function boundedText(value: string, label: string, maximum: number): string {
  return required(value, label, maximum);
}

export function safeVersion(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative safe integer`);
  return value;
}

export function validLeaseSeconds(value: number | undefined): number {
  const seconds = value ?? 30;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 300) throw new Error("leaseSeconds must be an integer between 1 and 300");
  return seconds;
}

export function validPauseReason(value: ConsoleChatGoalPauseReason): ConsoleChatGoalPauseReason {
  if (!CONSOLE_CHAT_GOAL_PAUSE_REASONS.includes(value)) throw new Error("pause reason is invalid");
  return value;
}

/**
 * Input and authorization pauses resume their exact parked Eve turn through
 * Eve's input-response events. A terminal Eve session must be rebound by
 * a normal owner message before it is resumable. Every other paused state,
 * including an uncertain evaluation whose worker turn is already settled and
 * an ambiguous send (which a late turn.started can also revive on its own), is
 * owner-resumable once the live domain checks have passed.
 */
export function consoleChatGoalPauseReasonIsOwnerResumable(reason: ConsoleChatGoalPauseReason | null): boolean {
  return reason !== null
    && !["input_required", "approval_required", "authorization_required", "session_terminal"].includes(reason);
}

export function validErrorCode(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(trimmed)) throw new Error("error code is invalid");
  return trimmed;
}

export function token(): string {
  return randomBytes(32).toString("base64url");
}

export function tokenDigest(value: string): string {
  return createHash("sha256").update(required(value, "token", 500)).digest("hex");
}

export function goalFromRow(row: GoalRow): ConsoleChatGoal {
  return {
    orgId: row.org_id,
    goalId: row.goal_id,
    sourceSessionId: row.source_session_id,
    sessionId: row.session_id,
    sessionGeneration: Number(row.session_generation),
    ownerClerkUserId: row.owner_clerk_user_id,
    ownerClerkOrganizationId: row.owner_clerk_organization_id,
    objective: row.objective,
    successCriteria: row.success_criteria,
    lifecycleStatus: row.lifecycle_status,
    pauseReason: row.pause_reason,
    blockedEvidence: row.blocked_evidence,
    blockedAt: row.blocked_at,
    completionEvidence: row.completion_evidence,
    completedAt: row.completed_at,
    lastEvaluationReason: row.last_evaluation_reason,
    lastEvaluatedAt: row.last_evaluated_at,
    kickoffTurnId: row.kickoff_turn_id,
    kickoffEventId: row.kickoff_event_id,
    currentBudgetEpoch: row.current_budget_epoch,
    stateVersion: Number(row.state_version),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function budgetFromRow(row: BudgetRow): ConsoleChatGoalBudget {
  return {
    orgId: row.org_id,
    goalId: row.goal_id,
    budgetEpoch: row.budget_epoch,
    turnLimit: row.turn_limit,
    acceptedCount: row.accepted_count,
    openedAt: row.opened_at,
    closedAt: row.closed_at
  };
}

export function dispatchFromRow(row: DispatchRow): ConsoleChatGoalDispatch {
  return {
    orgId: row.org_id,
    dispatchId: row.dispatch_id,
    goalId: row.goal_id,
    budgetEpoch: row.budget_epoch,
    ordinal: Number(row.ordinal),
    kind: row.kind,
    expectedMessageDigest: row.expected_message_digest,
    sessionId: row.session_id,
    sessionGeneration: Number(row.session_generation),
    goalStateVersion: Number(row.goal_state_version),
    status: row.status,
    stateVersion: Number(row.state_version),
    claimedAt: row.claimed_at,
    nextAttemptAt: row.next_attempt_at,
    attemptCount: row.attempt_count,
    eveTurnId: row.eve_turn_id,
    acceptedEventId: row.accepted_event_id,
    acceptedAt: row.accepted_at,
    settledAt: row.settled_at,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function toolEvidence(value: unknown): readonly ConsoleChatGoalToolEvidence[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    return typeof record.toolName === "string" && typeof record.output === "string" && typeof record.isError === "boolean"
      ? [{ toolName: record.toolName, output: record.output, isError: record.isError }]
      : [];
  });
}

export function goalEvaluationFromRow(row: GoalEvaluationRow): ConsoleChatGoalEvaluation {
  return {
    orgId: row.org_id,
    goalId: row.goal_id,
    sessionId: row.session_id,
    sessionGeneration: Number(row.session_generation),
    turnId: row.turn_id,
    status: row.status,
    assistantMessage: row.assistant_message,
    toolEvidence: toolEvidence(row.tool_evidence),
    expectedGoalStateVersion: row.expected_goal_state_version === null ? null : Number(row.expected_goal_state_version),
    verdict: row.verdict,
    reason: row.reason,
    completionEvidence: row.completion_evidence,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at
  };
}

export async function clock(client: PoolClient): Promise<Date> {
  const result = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  return result.rows[0]!.now;
}

export async function invalidateOutstandingDispatches(client: PoolClient, orgId: string, goalId: string, now: Date, code: string): Promise<void> {
  // A dispatch only reaches "sending" after Eve redeemed it, so delivery is
  // already proven; pausing the goal settles outstanding work as failed, not
  // ambiguous, and keeps the pause reason honest and resumable.
  await client.query(
    `UPDATE console_chat_goal_dispatches
        SET status = 'failed', lease_token_digest = NULL, lease_until = NULL, settled_at = $3, last_error_code = $4,
            state_version = state_version + 1, updated_at = $3
      WHERE org_id = $1 AND goal_id = $2 AND status IN ('reserved', 'sending')`,
    [orgId, goalId, now, code]
  );
}

export async function claimedChatExists(client: PoolClient, orgId: string, sessionId: string, ownerClerkUserId: string): Promise<boolean> {
  const chat = await client.query(
    `SELECT session_id FROM console_chats
      WHERE org_id = $1 AND session_id = $2 AND principal_id = $3 FOR KEY SHARE`,
    [orgId, sessionId, ownerClerkUserId]
  );
  return chat.rowCount === 1;
}

export async function retireGoalKickoff(client: PoolClient, goal: GoalRow, turnId: string, now: Date): Promise<void> {
  if (goal.kickoff_turn_id !== turnId) return;
  await client.query(
    `UPDATE console_chat_goals SET kickoff_retired_at = COALESCE(kickoff_retired_at, $3)
      WHERE org_id = $1 AND goal_id = $2 AND kickoff_turn_id = $4`,
    [goal.org_id, goal.goal_id, now, turnId]
  );
}

export async function currentGoalTurnMatches(client: PoolClient, goal: GoalRow, turnId: string): Promise<boolean> {
  const identity = await client.query<Pick<DispatchRow, "dispatch_id" | "budget_epoch">>(
    `SELECT dispatch_id, budget_epoch FROM console_chat_goal_dispatches
      WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
        AND eve_turn_id = $5 AND status = 'accepted'`,
    [goal.org_id, goal.goal_id, goal.session_id, goal.session_generation, turnId]
  );
  if (!identity.rows[0]) {
    if (goal.kickoff_turn_id !== turnId || goal.kickoff_retired_at !== null) return false;
    // Browser drafts bind their accepted Eve kickoff without creating a dispatch.
    const anyDispatch = await client.query(
      `SELECT dispatch_id FROM console_chat_goal_dispatches
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
          AND eve_turn_id = $5 FOR KEY SHARE`,
      [goal.org_id, goal.goal_id, goal.session_id, goal.session_generation, turnId]
    );
    return anyDispatch.rowCount === 0;
  }
  await client.query(
    `SELECT budget_epoch FROM console_chat_goal_budget_windows
      WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
    [goal.org_id, goal.goal_id, identity.rows[0].budget_epoch]
  );
  const dispatch = await client.query<DispatchRow>(
    `SELECT * FROM console_chat_goal_dispatches WHERE org_id = $1 AND dispatch_id = $2 FOR UPDATE`,
    [goal.org_id, identity.rows[0].dispatch_id]
  );
  return dispatch.rows[0]?.status === "accepted";
}
