import type { PoolClient, QueryResultRow } from "pg";
import { query, transaction } from "./db";
import {
  type ClaimedConsoleChatGoalDispatch,
  type ConsoleChatGoalDispatch,
  type ConsoleChatGoalDispatchStatus,
  type ContinuedConsoleChatGoal,
  type DispatchRow,
  type GoalRow,
  type ReservedConsoleChatGoalDispatch,
  type BudgetRow,
  boundedText,
  clock,
  consoleChatGoalPauseReasonIsOwnerResumable,
  currentGoalTurnMatches,
  dispatchFromRow,
  goalFromRow,
  required,
  retireGoalKickoff,
  safeVersion,
  token,
  tokenDigest,
  validErrorCode,
  validLeaseSeconds
} from "./console-chat-goal-shared";

interface DispatchIdentity extends QueryResultRow {
  goal_id: string;
  budget_epoch: string;
}

async function lockGoalWindowDispatch(client: PoolClient, orgId: string, dispatchId: string): Promise<{
  goal: GoalRow;
  budget: BudgetRow;
  dispatch: DispatchRow;
} | null> {
  const identity = await client.query<DispatchIdentity>(
    `SELECT goal_id, budget_epoch FROM console_chat_goal_dispatches WHERE org_id = $1 AND dispatch_id = $2`,
    [orgId, dispatchId]
  );
  if (!identity.rows[0]) return null;
  const goal = await client.query<GoalRow>(
    `SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2 FOR UPDATE`,
    [orgId, identity.rows[0].goal_id]
  );
  if (!goal.rows[0]) return null;
  const budget = await client.query<BudgetRow>(
    `SELECT * FROM console_chat_goal_budget_windows WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
    [orgId, goal.rows[0].goal_id, identity.rows[0].budget_epoch]
  );
  const dispatch = await client.query<DispatchRow>(
    `SELECT * FROM console_chat_goal_dispatches WHERE org_id = $1 AND dispatch_id = $2 FOR UPDATE`,
    [orgId, dispatchId]
  );
  if (!budget.rows[0] || !dispatch.rows[0]) return null;
  return { goal: goal.rows[0], budget: budget.rows[0], dispatch: dispatch.rows[0] };
}

export async function findConsoleChatGoalDispatchByEvent(input: {
  orgId: string;
  sessionId: string;
  eveTurnId?: string;
  acceptedEventId?: string;
}): Promise<ConsoleChatGoalDispatch | null> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const eveTurnId = input.eveTurnId === undefined ? null : required(input.eveTurnId, "eveTurnId", 500);
  const acceptedEventId = input.acceptedEventId === undefined ? null : required(input.acceptedEventId, "acceptedEventId", 500);
  if (eveTurnId === null && acceptedEventId === null) throw new Error("eveTurnId or acceptedEventId is required");
  const rows = await query<DispatchRow>(
    `SELECT * FROM console_chat_goal_dispatches
      WHERE org_id = $1 AND session_id = $2 AND status IN ('reserved', 'sending', 'accepted')
        AND (($3::text IS NOT NULL AND eve_turn_id = $3) OR ($4::text IS NOT NULL AND accepted_event_id = $4))`,
    [orgId, sessionId, eveTurnId, acceptedEventId]
  );
  return rows[0] ? dispatchFromRow(rows[0]) : null;
}

export async function continueAndReserveConsoleChatGoalDispatch(input: {
  orgId: string;
  goalId: string;
  expectedStateVersion: number;
  budgetEpoch?: string;
  dispatchId: string;
  reservationToken: string;
}): Promise<ContinuedConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const expected = safeVersion(input.expectedStateVersion, "expectedStateVersion");
  const dispatchId = required(input.dispatchId, "dispatchId");
  const reservationToken = required(input.reservationToken, "reservationToken", 500);
  if (!/^[A-Za-z0-9_-]{43}$/.test(reservationToken)) throw new Error("reservationToken must contain 256 random bits");
  const reservationDigest = tokenDigest(reservationToken);
  const requestedEpoch = input.budgetEpoch === undefined ? null : required(input.budgetEpoch, "budgetEpoch");
  return transaction(async client => {
    const locked = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2 FOR UPDATE`,
      [orgId, goalId]
    );
    const current = locked.rows[0];
    if (!current || current.lifecycle_status !== "paused" || Number(current.state_version) !== expected
      || !consoleChatGoalPauseReasonIsOwnerResumable(current.pause_reason)) return null;
    const currentWindow = await client.query<BudgetRow>(
      `SELECT * FROM console_chat_goal_budget_windows
        WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
      [orgId, goalId, current.current_budget_epoch]
    );
    const window = currentWindow.rows[0];
    if (!window) throw new Error("current budget window does not exist");
    if (window.turn_limit !== 10) return null;
    const opensEpoch = current.pause_reason === "limit_reached" || window.closed_at !== null || window.accepted_count >= window.turn_limit;
    if (current.pause_reason === "limit_reached" && requestedEpoch === null) {
      throw new Error("limit_reached continuation requires a new budgetEpoch");
    }
    if (!opensEpoch && requestedEpoch !== null) throw new Error("only an exhausted continuation opens a new budget epoch");
    const parked = await client.query(
      `SELECT dispatch_id FROM console_chat_goal_dispatches
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4 AND status = 'accepted'
        FOR KEY SHARE`,
      [orgId, goalId, current.session_id, current.session_generation]
    );
    if ((parked.rowCount ?? 0) !== 0) return null;
    if (!opensEpoch) {
      const nonterminal = await client.query(
        `SELECT dispatch_id FROM console_chat_goal_dispatches
          WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3
            AND status IN ('reserved', 'sending', 'accepted') FOR KEY SHARE`,
        [orgId, goalId, window.budget_epoch]
      );
      if ((nonterminal.rowCount ?? 0) !== 0) return null;
    }
    const now = await clock(client);
    // A failed or owner-paused tenth turn also needs a fresh, server-owned window.
    const budgetEpoch = opensEpoch ? requestedEpoch ?? token() : current.current_budget_epoch;
    if (opensEpoch) {
      await client.query(
        `INSERT INTO console_chat_goal_budget_windows
          (org_id, goal_id, budget_epoch, accepted_count, opened_at)
         VALUES ($1, $2, $3, 0, $4)`,
        [orgId, goalId, budgetEpoch, now]
      );
    }
    const reactivated = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'active', pause_reason = NULL, current_budget_epoch = $4,
              state_version = state_version + 1, updated_at = $5
        WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'paused' AND state_version = $3
        RETURNING *`,
      [orgId, goalId, expected, budgetEpoch, now]
    );
    const goal = reactivated.rows[0];
    if (!goal) return null;
    const ordinal = await client.query<{ ordinal: string }>(
      `SELECT COALESCE(max(ordinal), 0) + 1 AS ordinal
        FROM console_chat_goal_dispatches WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3`,
      [orgId, goalId, budgetEpoch]
    );
    const continuation = await client.query<DispatchRow>(
      `INSERT INTO console_chat_goal_dispatches
        (org_id, dispatch_id, goal_id, budget_epoch, ordinal, kind, session_id, session_generation, goal_state_version,
         status, state_version, reservation_token_digest, next_attempt_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'continuation', $6, $7, $8, 'reserved', 1, $9, $10, $10, $10)
       RETURNING *`,
      [orgId, dispatchId, goalId, budgetEpoch, Number(ordinal.rows[0]!.ordinal), goal.session_id,
        goal.session_generation, goal.state_version, reservationDigest, now]
    );
    return { goal: goalFromRow(goal), continuation: { dispatch: dispatchFromRow(continuation.rows[0]!), reservationToken } };
  });
}

export async function reserveConsoleChatGoalDispatch(input: {
  orgId: string;
  goalId: string;
  dispatchId: string;
  reservationToken: string;
  expectedGoalStateVersion: number;
}): Promise<ReservedConsoleChatGoalDispatch> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const expectedGoalStateVersion = safeVersion(input.expectedGoalStateVersion, "expectedGoalStateVersion");
  const dispatchId = required(input.dispatchId, "dispatchId");
  const reservationToken = required(input.reservationToken, "reservationToken", 500);
  if (!/^[A-Za-z0-9_-]{43}$/.test(reservationToken)) throw new Error("reservationToken must contain 256 random bits");
  const reservationDigest = tokenDigest(reservationToken);
  return transaction(async client => {
    const goal = await client.query<GoalRow>(`SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2 FOR UPDATE`, [orgId, goalId]);
    const current = goal.rows[0];
    if (!current) throw new Error("goal does not exist");
    const budget = await client.query<BudgetRow>(
      `SELECT * FROM console_chat_goal_budget_windows WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
      [orgId, goalId, current.current_budget_epoch]
    );
    const window = budget.rows[0];
    if (!window) throw new Error("current budget window does not exist");
    const existing = await client.query<DispatchRow>(
      `SELECT * FROM console_chat_goal_dispatches WHERE org_id = $1 AND dispatch_id = $2 FOR UPDATE`,
      [orgId, dispatchId]
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (row.goal_id !== goalId || row.reservation_token_digest !== reservationDigest) {
        throw new Error("dispatchId belongs to a different reservation");
      }
      return { dispatch: dispatchFromRow(row), reservationToken };
    }
    if (current.lifecycle_status !== "active" || Number(current.state_version) !== expectedGoalStateVersion) throw new Error("goal is not active at the expected state version");
    if (window.closed_at || window.accepted_count >= 10 || window.turn_limit !== 10) throw new Error("current budget window is closed");
    const nonterminal = await client.query(
      `SELECT dispatch_id FROM console_chat_goal_dispatches
        WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3
          AND status IN ('reserved', 'sending', 'accepted') FOR KEY SHARE`,
      [orgId, goalId, window.budget_epoch]
    );
    if ((nonterminal.rowCount ?? 0) !== 0) throw new Error("budget epoch already has a nonterminal dispatch");
    const now = await clock(client);
    const ordinalResult = await client.query<{ ordinal: string }>(
      `SELECT COALESCE(max(ordinal), 0) + 1 AS ordinal
        FROM console_chat_goal_dispatches WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3`,
      [orgId, goalId, window.budget_epoch]
    );
    const dispatch = await client.query<DispatchRow>(
      `INSERT INTO console_chat_goal_dispatches
        (org_id, dispatch_id, goal_id, budget_epoch, ordinal, kind, session_id, session_generation, goal_state_version,
         status, state_version, reservation_token_digest, next_attempt_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'continuation', $6, $7, $8, 'reserved', 1, $9, $10, $10, $10)
       RETURNING *`,
      [orgId, dispatchId, goalId, window.budget_epoch, Number(ordinalResult.rows[0]!.ordinal), current.session_id,
        current.session_generation, current.state_version, reservationDigest, now]
    );
    return { dispatch: dispatchFromRow(dispatch.rows[0]!), reservationToken };
  });
}

export async function claimConsoleChatGoalDispatch(input: {
  orgId: string;
  dispatchId: string;
  reservationToken: string;
  leaseSeconds?: number;
}): Promise<ClaimedConsoleChatGoalDispatch | null> {
  const orgId = required(input.orgId, "orgId");
  const dispatchId = required(input.dispatchId, "dispatchId");
  const reservationDigest = tokenDigest(input.reservationToken);
  const leaseSeconds = validLeaseSeconds(input.leaseSeconds);
  return transaction(async client => {
    const locked = await lockGoalWindowDispatch(client, orgId, dispatchId);
    if (!locked) return null;
    const now = await clock(client);
    const { goal, dispatch } = locked;
    if (dispatch.status === "sending" && dispatch.lease_until && dispatch.lease_until <= now) {
      await client.query(
        `UPDATE console_chat_goal_dispatches
            SET status = 'ambiguous', lease_token_digest = NULL, lease_until = NULL, settled_at = $3,
                last_error_code = 'send_lease_expired', state_version = state_version + 1, updated_at = $3
          WHERE org_id = $1 AND dispatch_id = $2 AND state_version = $4`,
        [orgId, dispatchId, now, dispatch.state_version]
      );
      if (goal.lifecycle_status === "active" && Number(goal.state_version) === Number(dispatch.goal_state_version)
        && goal.session_id === dispatch.session_id && Number(goal.session_generation) === Number(dispatch.session_generation)) {
        await client.query(
          `UPDATE console_chat_goals
              SET lifecycle_status = 'paused', pause_reason = 'dispatch_ambiguous', blocked_evidence = 'A sending dispatch lease expired.', blocked_at = $3,
                  state_version = state_version + 1, updated_at = $3
            WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'active' AND state_version = $4`,
          [orgId, goal.goal_id, now, goal.state_version]
        );
      }
      return null;
    }
    if (goal.lifecycle_status !== "active" || Number(goal.state_version) !== Number(dispatch.goal_state_version)
      || goal.session_id !== dispatch.session_id || Number(goal.session_generation) !== Number(dispatch.session_generation)) return null;
    const claimToken = token();
    const claimed = await client.query<DispatchRow>(
      `UPDATE console_chat_goal_dispatches
          SET lease_token_digest = $3, lease_until = $4 + ($5 * interval '1 second'), claimed_at = $4,
              state_version = state_version + 1, updated_at = $4
        WHERE org_id = $1 AND dispatch_id = $2 AND status = 'reserved' AND reservation_token_digest = $6
          AND next_attempt_at <= $4 AND (lease_until IS NULL OR lease_until <= $4) AND state_version = $7
        RETURNING *`,
      [orgId, dispatchId, tokenDigest(claimToken), now, leaseSeconds, reservationDigest, dispatch.state_version]
    );
    return claimed.rows[0] ? { dispatch: dispatchFromRow(claimed.rows[0]), claimToken } : null;
  });
}

/** Reads a dispatch only to reconstruct a capability-bound internal principal before redemption. */
export async function getConsoleChatGoalDispatch(orgId: string, dispatchId: string): Promise<ConsoleChatGoalDispatch | null> {
  const rows = await query<DispatchRow>(
    `SELECT * FROM console_chat_goal_dispatches WHERE org_id = $1 AND dispatch_id = $2`,
    [required(orgId, "orgId"), required(dispatchId, "dispatchId")]
  );
  return rows[0] ? dispatchFromRow(rows[0]) : null;
}

/** Returns the Eve turn currently bound to an accepted automatic goal step. */
export async function getAcceptedConsoleChatGoalTurn(orgId: string, goalId: string): Promise<string | null> {
  const rows = await query<Pick<DispatchRow, "eve_turn_id">>(
    `SELECT eve_turn_id FROM console_chat_goal_dispatches
      WHERE org_id = $1 AND goal_id = $2 AND status = 'accepted' AND eve_turn_id IS NOT NULL
      ORDER BY accepted_at DESC NULLS LAST, updated_at DESC LIMIT 1`,
    [required(orgId, "orgId"), required(goalId, "goalId")]
  );
  return rows[0]?.eve_turn_id ?? null;
}

export async function redeemConsoleChatGoalDispatch(input: {
  orgId: string;
  dispatchId: string;
  expectedStateVersion: number;
  expectedSessionId?: string;
  expectedSessionGeneration?: number;
  expectedGoalStateVersion?: number;
  claimToken: string;
  reservationToken: string;
}): Promise<ConsoleChatGoalDispatch | null> {
  const orgId = required(input.orgId, "orgId");
  const dispatchId = required(input.dispatchId, "dispatchId");
  const expected = safeVersion(input.expectedStateVersion, "expectedStateVersion");
  const expectedSessionId = input.expectedSessionId === undefined ? undefined : required(input.expectedSessionId, "expectedSessionId");
  const expectedSessionGeneration = input.expectedSessionGeneration === undefined
    ? undefined
    : safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  const expectedGoalStateVersion = input.expectedGoalStateVersion === undefined
    ? undefined
    : safeVersion(input.expectedGoalStateVersion, "expectedGoalStateVersion");
  return transaction(async client => {
    const locked = await lockGoalWindowDispatch(client, orgId, dispatchId);
    if (!locked) return null;
    const now = await clock(client);
    const { goal, budget, dispatch } = locked;
    if (goal.lifecycle_status !== "active" || Number(goal.state_version) !== Number(dispatch.goal_state_version)
      || goal.session_id !== dispatch.session_id || Number(goal.session_generation) !== Number(dispatch.session_generation)
      || budget.turn_limit !== 10 || budget.closed_at || budget.accepted_count >= 10
      || (expectedSessionId !== undefined && dispatch.session_id !== expectedSessionId)
      || (expectedSessionGeneration !== undefined && Number(dispatch.session_generation) !== expectedSessionGeneration)
      || (expectedGoalStateVersion !== undefined && Number(dispatch.goal_state_version) !== expectedGoalStateVersion)) return null;
    // Redemption only happens inside Eve's authenticated handler, so a
    // "sending" dispatch is provably delivered and the send-timeout lease no
    // longer applies. The claimant's proof moves into the settlement slot so
    // the claim token can still settle the dispatch without a live lease.
    const rows = await client.query<DispatchRow>(
      `UPDATE console_chat_goal_dispatches
          SET status = 'sending', settlement_token_digest = lease_token_digest,
              lease_token_digest = NULL, lease_until = NULL,
              attempt_count = attempt_count + 1, state_version = state_version + 1, updated_at = $6
        WHERE org_id = $1 AND dispatch_id = $2 AND status = 'reserved' AND state_version = $3
          AND lease_token_digest = $4 AND reservation_token_digest = $5 AND lease_until > $6
        RETURNING *`,
      [orgId, dispatchId, expected, tokenDigest(input.claimToken), tokenDigest(input.reservationToken), now]
    );
    return rows.rows[0] ? dispatchFromRow(rows.rows[0]) : null;
  });
}

export async function settleConsoleChatGoalDispatch(input: {
  orgId: string;
  dispatchId: string;
  expectedStateVersion: number;
  expectedGoalStateVersion: number;
  claimToken: string;
  status: Extract<ConsoleChatGoalDispatchStatus, "settled" | "failed" | "ambiguous">;
  completionEvidence?: string | null;
  errorCode?: string | null;
}): Promise<ConsoleChatGoalDispatch | null> {
  const orgId = required(input.orgId, "orgId");
  const dispatchId = required(input.dispatchId, "dispatchId");
  const expected = safeVersion(input.expectedStateVersion, "expectedStateVersion");
  const expectedGoal = safeVersion(input.expectedGoalStateVersion, "expectedGoalStateVersion");
  if (!["settled", "failed", "ambiguous"].includes(input.status)) throw new Error("settlement status is invalid");
  const completionEvidence = input.completionEvidence === null || input.completionEvidence === undefined ? null : boundedText(input.completionEvidence, "completionEvidence", 8000);
  if (input.status === "settled" && !completionEvidence) throw new Error("settled dispatches require completionEvidence");
  const errorCode = validErrorCode(input.errorCode);
  return transaction(async client => {
    const locked = await lockGoalWindowDispatch(client, orgId, dispatchId);
    if (!locked) return null;
    const now = await clock(client);
    const { goal, dispatch } = locked;
    if (Number(dispatch.state_version) !== expected || Number(goal.state_version) !== expectedGoal) return null;
    if (goal.session_id !== dispatch.session_id || Number(goal.session_generation) !== Number(dispatch.session_generation)) return null;
    if (input.status === "settled" && dispatch.status !== "accepted") return null;
    if (input.status !== "settled" && !["reserved", "sending", "accepted"].includes(dispatch.status)) return null;
    const settlementDigest = tokenDigest(input.claimToken);
    if (dispatch.status === "accepted" || dispatch.status === "sending") {
      if (dispatch.settlement_token_digest !== settlementDigest) return null;
    } else if (!dispatch.lease_until || dispatch.lease_until <= now || dispatch.lease_token_digest !== settlementDigest) {
      return null;
    }
    const settled = await client.query<DispatchRow>(
      `UPDATE console_chat_goal_dispatches
          SET status = $3, lease_token_digest = NULL, lease_until = NULL, settlement_token_digest = NULL, settled_at = $4, last_error_code = $5,
              state_version = state_version + 1, updated_at = $4
        WHERE org_id = $1 AND dispatch_id = $2 AND state_version = $6
          AND (lease_token_digest = $7 OR settlement_token_digest = $7)
        RETURNING *`,
      [orgId, dispatchId, input.status, now, errorCode, expected, tokenDigest(input.claimToken)]
    );
    if (!settled.rows[0]) return null;
    if (input.status === "settled") {
      await client.query(
        `UPDATE console_chat_goals
            SET lifecycle_status = 'completed', pause_reason = NULL, completion_evidence = $3, completed_at = $4,
                state_version = state_version + 1, updated_at = $4
          WHERE org_id = $1 AND goal_id = $2 AND state_version = $5 AND lifecycle_status IN ('active', 'paused')`,
        [orgId, goal.goal_id, completionEvidence, now, expectedGoal]
      );
    } else if (goal.lifecycle_status === "active") {
      const reason = input.status === "ambiguous" ? "dispatch_ambiguous" : "turn_failed";
      await client.query(
        `UPDATE console_chat_goals
            SET lifecycle_status = 'paused', pause_reason = $3, blocked_evidence = $4, blocked_at = $5,
                state_version = state_version + 1, updated_at = $5
          WHERE org_id = $1 AND goal_id = $2 AND state_version = $6 AND lifecycle_status = 'active'`,
        [orgId, goal.goal_id, reason, errorCode, now, expectedGoal]
      );
    }
    return dispatchFromRow(settled.rows[0]);
  });
}

/**
 * Marks a claimed outbound dispatch ambiguous after the claim holder reported
 * a transport failure. The request may race authentication redemption, which
 * advances the dispatch by exactly one state version. Whether the row is
 * "reserved" or already "sending", the remote outcome is unproven, so the
 * dispatch settles as ambiguous and the goal pauses as dispatch_ambiguous.
 * The settlement digest is retained on a "sending" row so a late turn.started
 * can revive it through acceptConsoleChatGoalDispatchObservation.
 */
export async function markConsoleChatGoalDispatchAmbiguous(input: {
  orgId: string;
  dispatchId: string;
  expectedPreSendStateVersion: number;
  expectedGoalStateVersion: number;
  expectedSessionId: string;
  expectedSessionGeneration: number;
  claimToken: string;
  errorCode?: string | null;
}): Promise<ConsoleChatGoalDispatch | null> {
  const orgId = required(input.orgId, "orgId");
  const dispatchId = required(input.dispatchId, "dispatchId");
  const expectedPreSend = safeVersion(input.expectedPreSendStateVersion, "expectedPreSendStateVersion");
  const expectedGoal = safeVersion(input.expectedGoalStateVersion, "expectedGoalStateVersion");
  const expectedSessionId = required(input.expectedSessionId, "expectedSessionId");
  const expectedGeneration = safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  const claimDigest = tokenDigest(input.claimToken);
  const errorCode = validErrorCode(input.errorCode) ?? "dispatch_ambiguous";
  return transaction(async client => {
    const locked = await lockGoalWindowDispatch(client, orgId, dispatchId);
    if (!locked) return null;
    const now = await clock(client);
    const { goal, dispatch } = locked;
    const expectedVersion = Number(dispatch.state_version) === expectedPreSend
      || Number(dispatch.state_version) === expectedPreSend + 1;
    const delivered = dispatch.status === "sending";
    const tokenOk = delivered
      ? dispatch.settlement_token_digest === claimDigest
      : dispatch.lease_token_digest === claimDigest && !!dispatch.lease_until && dispatch.lease_until > now;
    if (!expectedVersion || !["reserved", "sending"].includes(dispatch.status) || !tokenOk
      || Number(dispatch.goal_state_version) !== expectedGoal || goal.session_id !== expectedSessionId
      || dispatch.session_id !== expectedSessionId || Number(goal.session_generation) !== expectedGeneration
      || Number(dispatch.session_generation) !== expectedGeneration || Number(goal.state_version) !== expectedGoal) return null;
    const ambiguous = await client.query<DispatchRow>(
      `UPDATE console_chat_goal_dispatches
          SET status = 'ambiguous', lease_token_digest = NULL, lease_until = NULL,
              settled_at = $3, last_error_code = $4, state_version = state_version + 1, updated_at = $3
        WHERE org_id = $1 AND dispatch_id = $2 AND state_version = $5
          AND ((status = 'reserved' AND lease_token_digest = $6 AND lease_until > $3)
            OR (status = 'sending' AND settlement_token_digest = $6))
        RETURNING *`,
      [orgId, dispatchId, now, errorCode, dispatch.state_version, claimDigest]
    );
    if (!ambiguous.rows[0]) return null;
    if (goal.lifecycle_status === "active") {
      await client.query(
        `UPDATE console_chat_goals
            SET lifecycle_status = 'paused', pause_reason = 'dispatch_ambiguous', blocked_evidence = $3, blocked_at = $4,
                state_version = state_version + 1, updated_at = $4
          WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'active' AND state_version = $5
            AND session_id = $6 AND session_generation = $7
          RETURNING goal_id`,
        [orgId, goal.goal_id, errorCode, now, expectedGoal, expectedSessionId, expectedGeneration]
      );
    }
    return dispatchFromRow(ambiguous.rows[0]);
  });
}

/**
 * Reconciles orphaned outbox work after a worker crash. Reserved capabilities
 * are deliberately not resent because their raw token is never persisted;
 * expired sends are ambiguous for the same at-most-once reason.
 */
export async function recoverConsoleChatGoalDispatches(input: { limit?: number; reservedAgeSeconds?: number } = {}): Promise<number> {
  const limit = input.limit ?? 100;
  const reservedAgeSeconds = input.reservedAgeSeconds ?? 60;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("limit is invalid");
  if (!Number.isSafeInteger(reservedAgeSeconds) || reservedAgeSeconds < 1 || reservedAgeSeconds > 86_400) throw new Error("reservedAgeSeconds is invalid");
  return transaction(async client => {
    const candidates = await client.query<Pick<DispatchRow, "org_id" | "dispatch_id">>(
      `SELECT org_id, dispatch_id FROM console_chat_goal_dispatches
        WHERE (status = 'reserved' AND updated_at <= clock_timestamp() - ($1 * interval '1 second'))
           OR (status = 'sending' AND lease_until <= clock_timestamp())
        ORDER BY updated_at
        LIMIT $2`,
      [reservedAgeSeconds, limit]
    );
    let recovered = 0;
    for (const candidate of candidates.rows) {
      const locked = await lockGoalWindowDispatch(client, candidate.org_id, candidate.dispatch_id);
      if (!locked) continue;
      const now = await clock(client);
      const { goal, dispatch } = locked;
      const orphanedReserved = dispatch.status === "reserved" && dispatch.updated_at <= new Date(now.getTime() - reservedAgeSeconds * 1_000);
      const expiredSending = dispatch.status === "sending" && dispatch.lease_until !== null && dispatch.lease_until <= now;
      if (!orphanedReserved && !expiredSending) continue;
      const status = expiredSending ? "ambiguous" : "failed";
      const error = expiredSending ? "send_lease_expired" : "reserved_dispatch_orphaned";
      const updated = await client.query(
        `UPDATE console_chat_goal_dispatches
            SET status = $3, lease_token_digest = NULL, lease_until = NULL, settled_at = $4,
                last_error_code = $5, state_version = state_version + 1, updated_at = $4
          WHERE org_id = $1 AND dispatch_id = $2 AND state_version = $6 AND status = $7`,
        [candidate.org_id, candidate.dispatch_id, status, now, error, dispatch.state_version, dispatch.status]
      );
      if (updated.rowCount !== 1) continue;
      if (goal.lifecycle_status === "active" && Number(goal.state_version) === Number(dispatch.goal_state_version)
        && goal.session_id === dispatch.session_id && Number(goal.session_generation) === Number(dispatch.session_generation)) {
        await client.query(
          `UPDATE console_chat_goals
              SET lifecycle_status = 'paused', pause_reason = $3, blocked_evidence = $4, blocked_at = $5,
                  state_version = state_version + 1, updated_at = $5
            WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'active' AND state_version = $6`,
          [candidate.org_id, goal.goal_id, expiredSending ? "dispatch_ambiguous" : "turn_failed", error, now, goal.state_version]
        );
      }
      recovered += 1;
    }
    return recovered;
  });
}

/** The caller must already hold the Goal row lock. */
export async function settleConsoleChatGoalTurn(client: PoolClient, input: {
  goal: GoalRow;
  turnId: string;
}): Promise<boolean> {
  const turnId = required(input.turnId, "turnId", 500);
  if (!(await currentGoalTurnMatches(client, input.goal, turnId))) return false;
  const now = await clock(client);
  await retireGoalKickoff(client, input.goal, turnId, now);
  await client.query(
    `UPDATE console_chat_goal_dispatches
        SET status = 'settled', settlement_token_digest = NULL, settled_at = $3,
            state_version = state_version + 1, updated_at = $3
      WHERE org_id = $1 AND goal_id = $2 AND eve_turn_id = $4 AND status = 'accepted'`,
    [input.goal.org_id, input.goal.goal_id, now, turnId]
  );
  return true;
}

/**
 * The caller must already hold the Goal row lock. It retires the finished Eve
 * turn before checking whether the current budget can reserve another one.
 */
export async function settleConsoleChatGoalTurnAndReserveContinuation(client: PoolClient, input: {
  goal: GoalRow;
  turnId: string;
  dispatchId: string;
  reservationToken: string;
}): Promise<ReservedConsoleChatGoalDispatch | null> {
  const goal = input.goal;
  const turnId = required(input.turnId, "turnId", 500);
  const dispatchId = required(input.dispatchId, "dispatchId");
  const reservationToken = required(input.reservationToken, "reservationToken", 500);
  if (!/^[A-Za-z0-9_-]{43}$/.test(reservationToken)) throw new Error("reservationToken must contain 256 random bits");
  if (!(await settleConsoleChatGoalTurn(client, { goal, turnId }))) return null;
  const budget = await client.query<BudgetRow>(
    `SELECT * FROM console_chat_goal_budget_windows
      WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
    [goal.org_id, goal.goal_id, goal.current_budget_epoch]
  );
  const window = budget.rows[0];
  if (!window) throw new Error("current budget window does not exist");
  const now = await clock(client);
  // The tenth acceptance closes its epoch. Its turn still settles exactly
  // once, but it cannot reserve an eleventh dispatch.
  if (goal.lifecycle_status !== "active" || window.closed_at || window.accepted_count >= window.turn_limit) return null;
  const pending = await client.query(
    `SELECT dispatch_id FROM console_chat_goal_dispatches
      WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3
        AND status IN ('reserved', 'sending', 'accepted') FOR KEY SHARE`,
    [goal.org_id, goal.goal_id, window.budget_epoch]
  );
  if ((pending.rowCount ?? 0) !== 0) return null;
  const ordinal = await client.query<{ ordinal: string }>(
    `SELECT COALESCE(max(ordinal), 0) + 1 AS ordinal
      FROM console_chat_goal_dispatches WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3`,
    [goal.org_id, goal.goal_id, window.budget_epoch]
  );
  const inserted = await client.query<DispatchRow>(
    `INSERT INTO console_chat_goal_dispatches
      (org_id, dispatch_id, goal_id, budget_epoch, ordinal, kind, session_id, session_generation, goal_state_version,
       status, state_version, reservation_token_digest, next_attempt_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'continuation', $6, $7, $8, 'reserved', 1, $9, $10, $10, $10)
     RETURNING *`,
    [goal.org_id, dispatchId, goal.goal_id, window.budget_epoch, Number(ordinal.rows[0]!.ordinal), goal.session_id,
      goal.session_generation, goal.state_version, tokenDigest(reservationToken), now]
  );
  return { dispatch: dispatchFromRow(inserted.rows[0]!), reservationToken };
}

export async function reserveConsoleChatGoalContinuation(input: {
  orgId: string;
  sessionId: string;
  expectedSessionGeneration: number;
  turnId: string;
  dispatchId: string;
  reservationToken: string;
}): Promise<ReservedConsoleChatGoalDispatch | null> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const generation = safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  const turnId = required(input.turnId, "turnId", 500);
  const dispatchId = required(input.dispatchId, "dispatchId");
  const reservationToken = required(input.reservationToken, "reservationToken", 500);
  if (!/^[A-Za-z0-9_-]{43}$/.test(reservationToken)) throw new Error("reservationToken must contain 256 random bits");
  return transaction(async client => {
    const result = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND session_generation = $3 FOR UPDATE`,
      [orgId, sessionId, generation]
    );
    const goal = result.rows[0];
    if (!goal || !["active", "paused"].includes(goal.lifecycle_status)) return null;
    return settleConsoleChatGoalTurnAndReserveContinuation(client, {
      goal,
      turnId,
      dispatchId,
      reservationToken
    });
  });
}

/** Accepts an already-authenticated internal Goal dispatch without retaining its raw capability. */
export async function acceptConsoleChatGoalDispatchObservation(input: {
  orgId: string;
  dispatchId: string;
  expectedStateVersion: number;
  expectedGoalStateVersion: number;
  eveTurnId: string;
  acceptedEventId: string;
  acceptedSessionId: string;
  acceptedSessionGeneration: number;
}): Promise<ConsoleChatGoalDispatch | null> {
  const dispatch = await getConsoleChatGoalDispatch(required(input.orgId, "orgId"), required(input.dispatchId, "dispatchId"));
  if (!dispatch) return null;
  return transaction(async client => {
    const locked = await lockGoalWindowDispatch(client, input.orgId, input.dispatchId);
    if (!locked) return null;
    const now = await clock(client);
    const { goal, budget, dispatch: current } = locked;
    // turn.started reconciles first because it has the durable event identity
    // available to dynamic instructions. message.received arrives later with a
    // different Eve id but must be an idempotent observation of that same turn.
    if (current.status === "accepted" && current.eve_turn_id === input.eveTurnId) return dispatchFromRow(current);
    // A send reported failed after redemption can still have queued its turn:
    // turn.started revives an ambiguous dispatch when the only intervening
    // changes are the ambiguity mark and its pause, and resumes the goal.
    const reviving = current.status === "ambiguous"
      && goal.lifecycle_status === "paused" && goal.pause_reason === "dispatch_ambiguous";
    const dispatchVersionOk = Number(current.state_version) === safeVersion(input.expectedStateVersion, "expectedStateVersion")
      || (reviving && Number(current.state_version) === safeVersion(input.expectedStateVersion, "expectedStateVersion") + 1);
    const goalVersionOk = Number(goal.state_version) === safeVersion(input.expectedGoalStateVersion, "expectedGoalStateVersion")
      || (reviving && Number(goal.state_version) === safeVersion(input.expectedGoalStateVersion, "expectedGoalStateVersion") + 1);
    if (!(current.status === "sending" || reviving) || !dispatchVersionOk || !goalVersionOk
      || Number(current.goal_state_version) !== safeVersion(input.expectedGoalStateVersion, "expectedGoalStateVersion")
      || current.session_id !== input.acceptedSessionId || Number(current.session_generation) !== safeVersion(input.acceptedSessionGeneration, "acceptedSessionGeneration")
      || goal.session_id !== input.acceptedSessionId || Number(goal.session_generation) !== input.acceptedSessionGeneration
      || (!reviving && goal.lifecycle_status !== "active") || budget.closed_at || budget.accepted_count >= budget.turn_limit) return null;
    const accepted = await client.query<DispatchRow>(
      `UPDATE console_chat_goal_dispatches
          SET status = 'accepted', eve_turn_id = $3, accepted_event_id = $4, accepted_at = $5,
              settlement_token_digest = COALESCE(lease_token_digest, settlement_token_digest),
              lease_token_digest = NULL, lease_until = NULL, settled_at = NULL,
              state_version = state_version + 1, updated_at = $5
        WHERE org_id = $1 AND dispatch_id = $2 AND status IN ('sending', 'ambiguous') AND state_version = $6
          AND NOT EXISTS (
            SELECT 1 FROM console_chat_goal_dispatches o
             WHERE o.org_id = $1 AND o.goal_id = console_chat_goal_dispatches.goal_id
               AND o.budget_epoch = console_chat_goal_dispatches.budget_epoch
               AND o.dispatch_id <> $2 AND o.status IN ('reserved', 'sending', 'accepted'))
        RETURNING *`,
      [input.orgId, input.dispatchId, required(input.eveTurnId, "eveTurnId", 500), required(input.acceptedEventId, "acceptedEventId", 500), now, current.state_version]
    );
    if (!accepted.rows[0]) return null;
    if (reviving) {
      const resumed = await client.query(
        `UPDATE console_chat_goals
            SET lifecycle_status = 'active', pause_reason = NULL, blocked_evidence = NULL, blocked_at = NULL,
                state_version = state_version + 1, updated_at = $3
          WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'paused' AND pause_reason = 'dispatch_ambiguous'
            AND state_version = $4`,
        [input.orgId, goal.goal_id, now, goal.state_version]
      );
      if (resumed.rowCount !== 1) throw new Error("ambiguous goal was not resumed");
    }
    if (current.kind === "kickoff") {
      const bound = await client.query(
        `UPDATE console_chat_goals
            SET kickoff_turn_id = $3, kickoff_event_id = $4, updated_at = $5
          WHERE org_id = $1 AND goal_id = $2 AND state_version = $6
            AND ((kickoff_turn_id IS NULL AND kickoff_event_id IS NULL)
              OR (kickoff_turn_id = $3 AND kickoff_event_id = $4))`,
        [input.orgId, goal.goal_id, input.eveTurnId, input.acceptedEventId, now, Number(goal.state_version) + (reviving ? 1 : 0)]
      );
      if (bound.rowCount !== 1) throw new Error("kickoff binding was not recorded");
      return dispatchFromRow(accepted.rows[0]);
    }
    await client.query(
      `UPDATE console_chat_goal_budget_windows
          SET accepted_count = accepted_count + 1, closed_at = CASE WHEN accepted_count + 1 = turn_limit THEN $4::timestamptz ELSE NULL END
        WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 AND accepted_count = $5 AND closed_at IS NULL`,
      [input.orgId, goal.goal_id, budget.budget_epoch, now, budget.accepted_count]
    );
    // The closed window prevents another dispatch. The accepted turn remains
    // active until its evaluator completes or requests a continuation.
    return dispatchFromRow(accepted.rows[0]);
  });
}
