import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, transaction } from "./db";
import { goalKickoffMessageDigest } from "./goal-kickoff";
import {
  type ConsoleChatGoal,
  type ConsoleChatGoalPauseReason,
  type CreatedConsoleChatGoal,
  type DispatchRow,
  type GoalRow,
  type ReservedConsoleChatGoalDispatch,
  boundedText,
  claimedChatExists,
  clock,
  consoleChatGoalPauseReasonIsOwnerResumable,
  currentGoalTurnMatches,
  dispatchFromRow,
  goalFromRow,
  invalidateOutstandingDispatches,
  required,
  retireGoalKickoff,
  safeVersion,
  tokenDigest,
  validPauseReason
} from "./console-chat-goal-shared";

export async function createConsoleChatGoal(input: {
  orgId: string;
  goalId?: string;
  sessionId: string;
  ownerClerkUserId: string;
  ownerClerkOrganizationId: string;
  objective: string;
  successCriteria: string;
  budgetEpoch?: string;
  kickoff: { dispatchId: string; reservationToken: string };
}): Promise<CreatedConsoleChatGoal> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const ownerClerkUserId = required(input.ownerClerkUserId, "ownerClerkUserId");
  const ownerClerkOrganizationId = required(input.ownerClerkOrganizationId, "ownerClerkOrganizationId");
  const objective = boundedText(input.objective, "objective", 8000);
  const successCriteria = boundedText(input.successCriteria, "successCriteria", 16000);
  const budgetEpoch = required(input.budgetEpoch ?? "0", "budgetEpoch");
  const goalId = input.goalId === undefined ? randomUUID() : required(input.goalId, "goalId");
  const dispatchId = required(input.kickoff.dispatchId, "dispatchId");
  const reservationToken = required(input.kickoff.reservationToken, "reservationToken", 500);
  if (!/^[A-Za-z0-9_-]{43}$/.test(reservationToken)) throw new Error("reservationToken must contain 256 random bits");
  const expectedMessageDigest = goalKickoffMessageDigest(objective, successCriteria);
  const reservationDigest = tokenDigest(reservationToken);
  return transaction(async client => {
    if (!await claimedChatExists(client, orgId, sessionId, ownerClerkUserId)) throw new Error("goal requires an existing claimed chat");
    const active = await client.query(
      `SELECT goal_id FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND lifecycle_status IN ('active', 'paused') FOR KEY SHARE`,
      [orgId, sessionId]
    );
    if (active.rowCount !== 0) throw new Error("chat already has an active goal");
    const now = await clock(client);
    const inserted = await client.query<GoalRow>(
      `INSERT INTO console_chat_goals
         (org_id, goal_id, source_session_id, session_id, session_generation, owner_clerk_user_id,
          owner_clerk_organization_id, objective, success_criteria, lifecycle_status, current_budget_epoch, state_version, created_at, updated_at)
       VALUES ($1, $2, $3, $3, 0, $4, $5, $6, $7, 'active', $8, 1, $9, $9)
       RETURNING *`,
      [orgId, goalId, sessionId, ownerClerkUserId, ownerClerkOrganizationId, objective, successCriteria, budgetEpoch, now]
    );
    await client.query(
      `INSERT INTO console_chat_goal_budget_windows
         (org_id, goal_id, budget_epoch, accepted_count, opened_at)
       VALUES ($1, $2, $3, 0, $4)`,
      [orgId, goalId, budgetEpoch, now]
    );
    const kickoff = await client.query<DispatchRow>(
      `INSERT INTO console_chat_goal_dispatches
        (org_id, dispatch_id, goal_id, budget_epoch, ordinal, kind, expected_message_digest,
         session_id, session_generation, goal_state_version, status, state_version,
         reservation_token_digest, next_attempt_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 0, 'kickoff', $5, $6, 0, 1, 'reserved', 1, $7, $8, $8, $8)
       RETURNING *`,
      [orgId, dispatchId, goalId, budgetEpoch, expectedMessageDigest, sessionId, reservationDigest, now]
    );
    return { ...goalFromRow(inserted.rows[0]!), kickoff: { dispatch: dispatchFromRow(kickoff.rows[0]!), reservationToken } };
  });
}

export async function getConsoleChatGoal(orgId: string, goalId: string): Promise<ConsoleChatGoal | null> {
  const rows = await query<GoalRow>(
    `SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2`,
    [required(orgId, "orgId"), required(goalId, "goalId")]
  );
  return rows[0] ? goalFromRow(rows[0]) : null;
}

export async function getCurrentConsoleChatGoal(orgId: string, sessionId: string): Promise<ConsoleChatGoal | null> {
  const rows = await query<GoalRow>(
    `SELECT * FROM console_chat_goals
      WHERE org_id = $1 AND session_id = $2 AND lifecycle_status IN ('active', 'paused')`,
    [required(orgId, "orgId"), required(sessionId, "sessionId")]
  );
  return rows[0] ? goalFromRow(rows[0]) : null;
}

/** Missing chat rows and pending Goal drafts can still be attaching at runtime. Never cache a negative binding. */
export async function getConsoleChatGoalLifecycleMembership(orgId: string, sessionId: string): Promise<"goal" | "ordinary" | "unknown"> {
  const scope = [required(orgId, "orgId"), required(sessionId, "sessionId")];
  // Creation and draft claiming hold KEY SHARE on this row; rollover holds
  // UPDATE. Wait for those bindings before taking a fresh membership snapshot.
  // The lock only has to be waited for, not held: on its own the statement
  // takes and releases it, and the next statement reads a newer snapshot that
  // includes whatever the binding committed. That is two round trips instead
  // of a transaction's four, on every message and tool result of every chat.
  const chat = await query<{ session_id: string }>(
    `SELECT session_id FROM console_chats WHERE org_id = $1 AND session_id = $2 FOR UPDATE`,
    scope
  );
  if (chat.length === 0) return "unknown";
  const rows = await query<{ goal_id: string | null; goal_state: string | null }>(
    `SELECT goal.goal_id, draft.goal_state
       FROM console_chats AS chat
       LEFT JOIN console_chat_goals AS goal
         ON goal.org_id = chat.org_id AND goal.session_id = chat.session_id
        AND goal.lifecycle_status IN ('active', 'paused')
       LEFT JOIN console_chat_drafts AS draft
         ON draft.org_id = chat.org_id AND draft.draft_key = chat.draft_key
      WHERE chat.org_id = $1 AND chat.session_id = $2`,
    scope
  );
  if (!rows[0] || rows[0].goal_state === "pending") return "unknown";
  return rows[0].goal_id === null ? "ordinary" : "goal";
}

async function terminalizeAcceptedGoalTurns(client: PoolClient, goal: GoalRow, now: Date, reason: string): Promise<void> {
  const accepted = await client.query<Pick<DispatchRow, "eve_turn_id">>(
    `UPDATE console_chat_goal_dispatches
        SET status = 'failed', lease_token_digest = NULL, lease_until = NULL, settlement_token_digest = NULL,
            settled_at = $3, last_error_code = $6, state_version = state_version + 1, updated_at = $3
      WHERE org_id = $1 AND goal_id = $2 AND session_id = $4 AND session_generation = $5 AND status = 'accepted'
      RETURNING eve_turn_id`,
    [goal.org_id, goal.goal_id, now, goal.session_id, goal.session_generation, reason]
  );
  const turnIds = accepted.rows.flatMap(row => row.eve_turn_id === null ? [] : [row.eve_turn_id]);
  if (goal.kickoff_turn_id !== null && goal.kickoff_retired_at === null) {
    turnIds.push(goal.kickoff_turn_id);
    await retireGoalKickoff(client, goal, goal.kickoff_turn_id, now);
  }
  if (turnIds.length === 0) return;
  // Keep an evidence-only binding even when Pause arrives before the first
  // completed message. The retired turn can finish without authorizing work.
  await client.query(
    `INSERT INTO console_chat_goal_evaluations
       (org_id, goal_id, session_id, session_generation, turn_id, status, reason, settled_at)
     SELECT $1, $2, $3, $4, turn_id, 'paused', $6, $7 FROM unnest($5::text[]) AS turn_id
     ON CONFLICT (org_id, goal_id, session_generation, turn_id) DO NOTHING`,
    [goal.org_id, goal.goal_id, goal.session_id, goal.session_generation, turnIds, reason, now]
  );
  await client.query(
    `UPDATE console_chat_goal_evaluations
        SET status = 'paused', claim_token_digest = NULL, lease_until = NULL, reason = $6,
            settled_at = $3, updated_at = $3
      WHERE org_id = $1 AND goal_id = $2 AND session_generation = $4 AND turn_id = ANY($5::text[])
        AND status IN ('collecting', 'claimed')`,
    [goal.org_id, goal.goal_id, now, goal.session_generation, turnIds, reason]
  );
}


export async function pauseConsoleChatGoal(input: {
  orgId: string;
  goalId: string;
  expectedStateVersion: number;
  reason: ConsoleChatGoalPauseReason;
  blockedEvidence?: string | null;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const expected = safeVersion(input.expectedStateVersion, "expectedStateVersion");
  const reason = validPauseReason(input.reason);
  const evidence = input.blockedEvidence === null || input.blockedEvidence === undefined ? null : boundedText(input.blockedEvidence, "blockedEvidence", 8000);
  return transaction(async client => {
    const goal = await client.query<GoalRow>(`SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2 FOR UPDATE`, [orgId, goalId]);
    const current = goal.rows[0];
    if (!current || !["active", "paused"].includes(current.lifecycle_status) || Number(current.state_version) !== expected) return null;
    const now = await clock(client);
    await invalidateOutstandingDispatches(client, orgId, goalId, now, "goal_paused");
    if (reason === "owner_paused") await terminalizeAcceptedGoalTurns(client, current, now, reason);
    const rows = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'paused', pause_reason = $3, blocked_evidence = $4, blocked_at = $5,
              state_version = state_version + 1, updated_at = $5
        WHERE org_id = $1 AND goal_id = $2 AND state_version = $6 AND lifecycle_status IN ('active', 'paused')
        RETURNING *`,
      [orgId, goalId, reason, evidence, now, expected]
    );
    return rows.rows[0] ? goalFromRow(rows.rows[0]) : null;
  });
}

/**
 * Fences an ordinary owner message before Eve accepts it. The goal row and any
 * queued automatic continuation are locked and updated in one transaction, so
 * a continuation cannot claim the active binding after owner input arrives.
 * A normal message on the fresh session following an Eve rollover also moves
 * its terminally-paused Goal to owner_paused, making a later Continue safe.
 */
export async function pauseConsoleChatGoalForOwnerMessage(input: {
  orgId: string;
  sessionId: string;
  ownerClerkUserId: string;
  ownerClerkOrganizationId: string;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const ownerClerkUserId = required(input.ownerClerkUserId, "ownerClerkUserId");
  const ownerClerkOrganizationId = required(input.ownerClerkOrganizationId, "ownerClerkOrganizationId");
  // Almost every chat has no Goal to pause. A plain read answers that in one
  // round trip; the locking transaction only runs when a Goal is there. A
  // Goal activated after this read is in the same position as one activated
  // just after the transaction commits.
  const candidate = await query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND owner_clerk_user_id = $3 AND owner_clerk_organization_id = $4
          AND (lifecycle_status = 'active' OR (lifecycle_status = 'paused' AND pause_reason = 'session_terminal'))
     ) AS found`,
    [orgId, sessionId, ownerClerkUserId, ownerClerkOrganizationId]
  );
  if (candidate[0]?.found !== true) return null;
  return transaction(async client => {
    const goal = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND owner_clerk_user_id = $3 AND owner_clerk_organization_id = $4
          AND (lifecycle_status = 'active' OR (lifecycle_status = 'paused' AND pause_reason = 'session_terminal'))
        FOR UPDATE`,
      [orgId, sessionId, ownerClerkUserId, ownerClerkOrganizationId]
    );
    const current = goal.rows[0];
    if (!current) return null;
    const now = await clock(client);
    await client.query(
      `UPDATE console_chat_goal_dispatches
          SET status = 'failed', lease_token_digest = NULL, lease_until = NULL, settled_at = $3, last_error_code = 'owner_paused',
              state_version = state_version + 1, updated_at = $3
        WHERE org_id = $1 AND goal_id = $2 AND kind = 'continuation' AND status IN ('reserved', 'sending')`,
      [orgId, current.goal_id, now]
    );
    await terminalizeAcceptedGoalTurns(client, current, now, "owner_paused");
    const paused = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'paused', pause_reason = 'owner_paused', blocked_evidence = NULL, blocked_at = $4,
              state_version = state_version + 1, updated_at = $4
        WHERE org_id = $1 AND goal_id = $2
          AND (lifecycle_status = 'active' OR (lifecycle_status = 'paused' AND pause_reason = 'session_terminal'))
          AND state_version = $3
        RETURNING *`,
      [orgId, current.goal_id, current.state_version, now]
    );
    return paused.rows[0] ? goalFromRow(paused.rows[0]) : null;
  });
}

export async function pauseConsoleChatGoalsForMember(input: {
  orgId: string;
  ownerClerkUserId: string;
  reason?: ConsoleChatGoalPauseReason;
}): Promise<number> {
  const orgId = required(input.orgId, "orgId");
  const ownerClerkUserId = required(input.ownerClerkUserId, "ownerClerkUserId");
  const reason = validPauseReason(input.reason ?? "owner_paused");
  return transaction(async client => {
    const goals = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND owner_clerk_user_id = $2 AND lifecycle_status = 'active'
        ORDER BY goal_id FOR UPDATE`,
      [orgId, ownerClerkUserId]
    );
    const now = await clock(client);
    for (const goal of goals.rows) {
      await invalidateOutstandingDispatches(client, orgId, goal.goal_id, now, "owner_paused");
      await terminalizeAcceptedGoalTurns(client, goal, now, reason);
      await client.query(
        `UPDATE console_chat_goals
            SET lifecycle_status = 'paused', pause_reason = $3, blocked_evidence = $4, blocked_at = $5,
                state_version = state_version + 1, updated_at = $5
          WHERE org_id = $1 AND goal_id = $2 AND state_version = $6`,
        [orgId, goal.goal_id, reason, null, now, goal.state_version]
      );
    }
    return goals.rowCount ?? 0;
  });
}

export async function blockConsoleChatGoal(input: {
  orgId: string;
  sessionId: string;
  ownerClerkUserId: string;
  expectedStateVersion: number;
  expectedSessionGeneration?: number;
  expectedTurnId?: string;
  blockedEvidence: string;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const ownerClerkUserId = required(input.ownerClerkUserId, "ownerClerkUserId");
  const expectedStateVersion = safeVersion(input.expectedStateVersion, "expectedStateVersion");
  const expectedSessionGeneration = input.expectedSessionGeneration === undefined
    ? null
    : safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  const expectedTurnId = input.expectedTurnId === undefined ? null : required(input.expectedTurnId, "expectedTurnId", 500);
  const blockedEvidence = boundedText(input.blockedEvidence, "blockedEvidence", 8000);
  return transaction(async client => {
    const goal = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND owner_clerk_user_id = $3
          AND lifecycle_status IN ('active', 'paused') FOR UPDATE`,
      [orgId, sessionId, ownerClerkUserId]
    );
    const current = goal.rows[0];
    if (!current || Number(current.state_version) !== expectedStateVersion
      || (expectedSessionGeneration !== null && Number(current.session_generation) !== expectedSessionGeneration)) return null;
    let acceptedDispatch: DispatchRow | null = null;
    if (expectedTurnId !== null) {
      const dispatchIdentity = await client.query<Pick<DispatchRow, "dispatch_id" | "budget_epoch">>(
        `SELECT dispatch_id, budget_epoch FROM console_chat_goal_dispatches
          WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
            AND eve_turn_id = $5 AND status = 'accepted'`,
        [orgId, current.goal_id, current.session_id, current.session_generation, expectedTurnId]
      );
      if (dispatchIdentity.rows[0]) {
        await client.query(
          `SELECT budget_epoch FROM console_chat_goal_budget_windows
            WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
          [orgId, current.goal_id, dispatchIdentity.rows[0].budget_epoch]
        );
        const dispatch = await client.query<DispatchRow>(
          `SELECT * FROM console_chat_goal_dispatches
            WHERE org_id = $1 AND dispatch_id = $2 AND status = 'accepted' FOR UPDATE`,
          [orgId, dispatchIdentity.rows[0].dispatch_id]
        );
        acceptedDispatch = dispatch.rows[0] ?? null;
      }
      if ((current.kickoff_turn_id !== expectedTurnId || current.kickoff_retired_at !== null) && acceptedDispatch === null) return null;
    }
    const now = await clock(client);
    await invalidateOutstandingDispatches(client, orgId, current.goal_id, now, "goal_blocked");
    if (acceptedDispatch) {
      await client.query(
        `UPDATE console_chat_goal_dispatches
            SET status = 'settled', settlement_token_digest = NULL, settled_at = $3,
                state_version = state_version + 1, updated_at = $3
          WHERE org_id = $1 AND dispatch_id = $2 AND state_version = $4 AND status = 'accepted'`,
        [orgId, acceptedDispatch.dispatch_id, now, acceptedDispatch.state_version]
      );
    }
    const rows = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'paused', pause_reason = 'goal_blocked', blocked_evidence = $4, blocked_at = $5,
              state_version = state_version + 1, updated_at = $5
        WHERE org_id = $1 AND goal_id = $2 AND state_version = $3
          AND session_id = $6 AND ($7::bigint IS NULL OR session_generation = $7)
          AND lifecycle_status IN ('active', 'paused')
        RETURNING *`,
      [orgId, current.goal_id, expectedStateVersion, blockedEvidence, now, sessionId, expectedSessionGeneration]
    );
    return rows.rows[0] ? goalFromRow(rows.rows[0]) : null;
  });
}

export async function stopConsoleChatGoalWithTurn(input: { orgId: string; goalId: string; expectedStateVersion: number }): Promise<{ goal: ConsoleChatGoal; activeTurnId: string | null } | null> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const expected = safeVersion(input.expectedStateVersion, "expectedStateVersion");
  return transaction(async client => {
    const goal = await client.query<GoalRow>(`SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2 FOR UPDATE`, [orgId, goalId]);
    const current = goal.rows[0];
    if (!current || !["active", "paused"].includes(current.lifecycle_status) || Number(current.state_version) !== expected) return null;
    const acceptedIdentity = await client.query<Pick<DispatchRow, "dispatch_id" | "budget_epoch">>(
      `SELECT dispatch_id, budget_epoch FROM console_chat_goal_dispatches WHERE org_id = $1 AND goal_id = $2 AND status = 'accepted'
       ORDER BY accepted_at DESC NULLS LAST LIMIT 1`, [orgId, goalId]
    );
    if (acceptedIdentity.rows[0]) await client.query(
      `SELECT budget_epoch FROM console_chat_goal_budget_windows WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
      [orgId, goalId, acceptedIdentity.rows[0].budget_epoch]
    );
    const accepted = acceptedIdentity.rows[0] ? await client.query<DispatchRow>(
      `SELECT * FROM console_chat_goal_dispatches WHERE org_id = $1 AND dispatch_id = $2 AND status = 'accepted' FOR UPDATE`,
      [orgId, acceptedIdentity.rows[0].dispatch_id]
    ) : { rows: [] as DispatchRow[] };
    const activeTurnId = accepted.rows[0]?.eve_turn_id ?? (current.kickoff_retired_at === null ? current.kickoff_turn_id : null);
    const now = await clock(client);
    await invalidateOutstandingDispatches(client, orgId, goalId, now, "goal_stopped");
    if (accepted.rows[0]) {
      await client.query(
        `UPDATE console_chat_goal_dispatches SET status = 'failed', settlement_token_digest = NULL, settled_at = $3,
           last_error_code = 'goal_stopped', state_version = state_version + 1, updated_at = $3
         WHERE org_id = $1 AND dispatch_id = $2 AND status = 'accepted' AND state_version = $4`,
        [orgId, accepted.rows[0].dispatch_id, now, accepted.rows[0].state_version]
      );
    }
    const rows = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = $3, pause_reason = $4, blocked_evidence = $5, blocked_at = $6,
              state_version = state_version + 1, updated_at = $6
        WHERE org_id = $1 AND goal_id = $2 AND state_version = $7
        RETURNING *`,
      [orgId, goalId, "stopped", null, null, now, expected]
    );
    return rows.rows[0] ? { goal: goalFromRow(rows.rows[0]), activeTurnId } : null;
  });
}

export async function stopConsoleChatGoal(input: { orgId: string; goalId: string; expectedStateVersion: number }): Promise<ConsoleChatGoal | null> {
  return (await stopConsoleChatGoalWithTurn(input))?.goal ?? null;
}

/** Retires the current accepted turn before making its Eve session terminal. */
export async function retireConsoleChatGoalForSessionTerminal(input: {
  orgId: string; sessionId: string; expectedSessionGeneration: number; blockedEvidence?: string | null;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const generation = safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  return transaction(async client => {
    const current = await client.query<GoalRow>(`SELECT * FROM console_chat_goals WHERE org_id = $1 AND session_id = $2 AND session_generation = $3 AND lifecycle_status IN ('active', 'paused') FOR UPDATE`, [orgId, sessionId, generation]);
    const goal = current.rows[0];
    if (!goal) return null;
    const identity = await client.query<Pick<DispatchRow, "dispatch_id" | "budget_epoch">>(`SELECT dispatch_id, budget_epoch FROM console_chat_goal_dispatches WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4 AND status = 'accepted' ORDER BY accepted_at DESC NULLS LAST LIMIT 1`, [orgId, goal.goal_id, sessionId, generation]);
    if (identity.rows[0]) {
      await client.query(`SELECT budget_epoch FROM console_chat_goal_budget_windows WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`, [orgId, goal.goal_id, identity.rows[0].budget_epoch]);
      const dispatch = await client.query<DispatchRow>(`SELECT * FROM console_chat_goal_dispatches WHERE org_id = $1 AND dispatch_id = $2 AND status = 'accepted' FOR UPDATE`, [orgId, identity.rows[0].dispatch_id]);
      if (dispatch.rows[0]) {
        const now = await clock(client);
        await client.query(`UPDATE console_chat_goal_dispatches SET status = 'failed', settlement_token_digest = NULL, settled_at = $3, last_error_code = 'session_terminal', state_version = state_version + 1, updated_at = $3 WHERE org_id = $1 AND dispatch_id = $2 AND status = 'accepted' AND state_version = $4`, [orgId, dispatch.rows[0].dispatch_id, now, dispatch.rows[0].state_version]);
      }
    }
    const now = await clock(client);
    const paused = await client.query<GoalRow>(`UPDATE console_chat_goals SET lifecycle_status = 'paused', pause_reason = 'session_terminal', blocked_evidence = $3, blocked_at = $4, state_version = state_version + 1, updated_at = $4 WHERE org_id = $1 AND goal_id = $2 AND session_id = $5 AND session_generation = $6 AND lifecycle_status IN ('active', 'paused') AND state_version = $7 RETURNING *`, [orgId, goal.goal_id, input.blockedEvidence ?? null, now, sessionId, generation, goal.state_version]);
    return paused.rows[0] ? goalFromRow(paused.rows[0]) : null;
  });
}

export async function completeConsoleChatGoal(input: {
  orgId: string;
  goalId: string;
  expectedStateVersion: number;
  completionEvidence: string;
  expectedSessionGeneration?: number;
  turnId?: string;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const expected = safeVersion(input.expectedStateVersion, "expectedStateVersion");
  const completionEvidence = boundedText(input.completionEvidence, "completionEvidence", 8000);
  const expectedSessionGeneration = input.expectedSessionGeneration === undefined
    ? null
    : safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  const turnId = input.turnId === undefined ? null : required(input.turnId, "turnId", 500);
  return transaction(async client => {
    const goal = await client.query<GoalRow>(`SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2 FOR UPDATE`, [orgId, goalId]);
    const current = goal.rows[0];
    if (!current || !["active", "paused"].includes(current.lifecycle_status) || Number(current.state_version) !== expected
      || (expectedSessionGeneration !== null && Number(current.session_generation) !== expectedSessionGeneration)) return null;
    let acceptedDispatch: DispatchRow | null = null;
    if (turnId !== null) {
      const dispatchIdentity = await client.query<Pick<DispatchRow, "dispatch_id" | "budget_epoch">>(
        `SELECT dispatch_id, budget_epoch FROM console_chat_goal_dispatches
          WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
            AND eve_turn_id = $5 AND status = 'accepted'`,
        [orgId, goalId, current.session_id, current.session_generation, turnId]
      );
      if (dispatchIdentity.rows[0]) {
        await client.query(
          `SELECT budget_epoch FROM console_chat_goal_budget_windows
            WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
          [orgId, goalId, dispatchIdentity.rows[0].budget_epoch]
        );
        const dispatch = await client.query<DispatchRow>(
          `SELECT * FROM console_chat_goal_dispatches
            WHERE org_id = $1 AND dispatch_id = $2 AND status = 'accepted' FOR UPDATE`,
          [orgId, dispatchIdentity.rows[0].dispatch_id]
        );
        acceptedDispatch = dispatch.rows[0] ?? null;
      }
      if ((current.kickoff_turn_id !== turnId || current.kickoff_retired_at !== null) && acceptedDispatch === null) return null;
    }
    const now = await clock(client);
    await invalidateOutstandingDispatches(client, orgId, goalId, now, "goal_completed");
    if (acceptedDispatch) {
      await client.query(
        `UPDATE console_chat_goal_dispatches
            SET status = 'settled', settlement_token_digest = NULL, settled_at = $3,
                state_version = state_version + 1, updated_at = $3
          WHERE org_id = $1 AND dispatch_id = $2 AND state_version = $4 AND status = 'accepted'`,
        [orgId, acceptedDispatch.dispatch_id, now, acceptedDispatch.state_version]
      );
    }
    const rows = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'completed', pause_reason = NULL, completion_evidence = $3, completed_at = $4,
              state_version = state_version + 1, updated_at = $4
        WHERE org_id = $1 AND goal_id = $2 AND state_version = $5
        RETURNING *`,
      [orgId, goalId, completionEvidence, now, expected]
    );
    return rows.rows[0] ? goalFromRow(rows.rows[0]) : null;
  });
}


export async function pauseConsoleChatGoalForTurn(input: {
  orgId: string;
  sessionId: string;
  expectedSessionGeneration: number;
  turnId: string;
  reason: ConsoleChatGoalPauseReason;
  blockedEvidence?: string | null;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const generation = safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  const turnId = required(input.turnId, "turnId", 500);
  const reason = validPauseReason(input.reason);
  const evidence = input.blockedEvidence === null || input.blockedEvidence === undefined ? null : boundedText(input.blockedEvidence, "blockedEvidence", 8000);
  return transaction(async client => {
    const result = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND session_generation = $3
          AND lifecycle_status IN ('active', 'paused') FOR UPDATE`,
      [orgId, sessionId, generation]
    );
    const goal = result.rows[0];
    if (!goal || !(await currentGoalTurnMatches(client, goal, turnId))) return null;
    const now = await clock(client);
    if (reason === "turn_failed" || reason === "turn_cancelled") {
      await retireGoalKickoff(client, goal, turnId, now);
      await client.query(
        `UPDATE console_chat_goal_dispatches
            SET status = 'failed', settlement_token_digest = NULL, settled_at = $3, last_error_code = $4,
                state_version = state_version + 1, updated_at = $3
          WHERE org_id = $1 AND goal_id = $2 AND session_id = $5 AND session_generation = $6
            AND eve_turn_id = $7 AND status = 'accepted'`,
        [orgId, goal.goal_id, now, reason, sessionId, generation, turnId]
      );
    }
    // A turn parked for input or authorization leaves a stale parked reason
    // once that same turn dies; the terminal outcome replaces it so the goal
    // stays resumable instead of wedging on a request that can never resolve.
    const parkedReasonDied = (goal.pause_reason === "input_required" || goal.pause_reason === "authorization_required")
      && (reason === "turn_failed" || reason === "turn_cancelled");
    if (goal.lifecycle_status === "paused" && !parkedReasonDied) {
      return goal.pause_reason === reason ? goalFromRow(goal) : null;
    }
    await invalidateOutstandingDispatches(client, orgId, goal.goal_id, now, "goal_paused");
    const paused = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'paused', pause_reason = $3, blocked_evidence = $4, blocked_at = $5,
              state_version = state_version + 1, updated_at = $5
        WHERE org_id = $1 AND goal_id = $2 AND state_version = $6 AND lifecycle_status IN ('active', 'paused')
        RETURNING *`,
      [orgId, goal.goal_id, reason, evidence, now, goal.state_version]
    );
    return paused.rows[0] ? goalFromRow(paused.rows[0]) : null;
  });
}

/** Reactivates a parked input or authorization turn, never a later session turn. */
export async function resumeConsoleChatGoalForTurn(input: {
  orgId: string;
  sessionId: string;
  expectedSessionGeneration: number;
  turnId: string;
  reason: Extract<ConsoleChatGoalPauseReason, "input_required" | "authorization_required">;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const sessionId = required(input.sessionId, "sessionId");
  const generation = safeVersion(input.expectedSessionGeneration, "expectedSessionGeneration");
  const turnId = required(input.turnId, "turnId", 500);
  return transaction(async client => {
    const result = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND session_generation = $3
          AND lifecycle_status = 'paused' AND pause_reason = $4 FOR UPDATE`,
      [orgId, sessionId, generation, input.reason]
    );
    const goal = result.rows[0];
    if (!goal || !(await currentGoalTurnMatches(client, goal, turnId))) return null;
    const now = await clock(client);
    const resumed = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'active', pause_reason = NULL, state_version = state_version + 1, updated_at = $4
        WHERE org_id = $1 AND goal_id = $2 AND state_version = $3
        RETURNING *`,
      [orgId, goal.goal_id, goal.state_version, now]
    );
    return resumed.rows[0] ? goalFromRow(resumed.rows[0]) : null;
  });
}

/** Rebinds the logical goal inside the chat rollover transaction before its old foreign key is removed. */
export async function rebindConsoleChatGoalWithClient(client: PoolClient, input: {
  orgId: string;
  fromSessionId: string;
  toSessionId: string;
}): Promise<number> {
  const orgId = required(input.orgId, "orgId");
  const fromSessionId = required(input.fromSessionId, "fromSessionId");
  const toSessionId = required(input.toSessionId, "toSessionId");
  const goals = await client.query<GoalRow>(
    `SELECT * FROM console_chat_goals
      WHERE org_id = $1 AND session_id = $2
      ORDER BY goal_id FOR UPDATE`,
    [orgId, fromSessionId]
  );
  const now = await clock(client);
  for (const goal of goals.rows) {
    if (goal.lifecycle_status === "completed" || goal.lifecycle_status === "stopped") {
      // Move the chat reference, keeping terminal evidence and execution history frozen.
      await client.query(
        `UPDATE console_chat_goals SET session_id = $3
          WHERE org_id = $1 AND goal_id = $2 AND session_id = $4`,
        [orgId, goal.goal_id, toSessionId, fromSessionId]
      );
      continue;
    }
    await invalidateOutstandingDispatches(client, orgId, goal.goal_id, now, "session_rebound");
    await client.query(
      `UPDATE console_chat_goal_dispatches
          SET status = 'failed', settlement_token_digest = NULL, settled_at = $3, last_error_code = 'session_rebound',
              state_version = state_version + 1, updated_at = $3
        WHERE org_id = $1 AND goal_id = $2 AND status = 'accepted'`,
      [orgId, goal.goal_id, now]
    );
    await client.query(
      `UPDATE console_chat_goals
          SET session_id = $3, session_generation = session_generation + 1,
              lifecycle_status = CASE WHEN lifecycle_status = 'active' THEN 'paused' ELSE lifecycle_status END,
              pause_reason = CASE
                WHEN lifecycle_status = 'active' OR pause_reason = 'session_terminal' THEN 'owner_paused'
                ELSE pause_reason
              END,
              blocked_evidence = CASE
                WHEN lifecycle_status = 'active' OR pause_reason = 'session_terminal'
                  THEN 'The owner sent a normal message while the prior Eve session rolled over.'
                ELSE blocked_evidence
              END,
              blocked_at = CASE
                WHEN lifecycle_status = 'active' OR pause_reason = 'session_terminal' THEN $4
                ELSE blocked_at
              END,
              state_version = state_version + 1, updated_at = $4
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $5`,
      [orgId, goal.goal_id, toSessionId, now, fromSessionId]
    );
  }
  return goals.rowCount ?? 0;
}
