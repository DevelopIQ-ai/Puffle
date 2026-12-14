import { randomUUID } from "node:crypto";
import type { QueryResultRow } from "pg";
import { transaction } from "./db";
import {
  type ConsoleChatGoal,
  type GoalRow,
  boundedText,
  clock,
  goalFromRow,
  required
} from "./console-chat-goal-shared";
import { goalKickoffMessageDigest } from "./goal-kickoff";

const GOAL_DRAFT_TTL_MS = 5 * 60_000;

export interface ConsoleChatGoalDraft {
  draftKey: string;
  goalState: "pending" | "claimed";
  goalId: string | null;
  sessionId: string | null;
}

/** The server-owned binding for one Goal Mode session-create request. */
export interface ConsoleChatGoalDraftStart {
  readonly expectedMessageDigest: string;
}

interface GoalDraftRow extends QueryResultRow {
  draft_key: string;
  principal_id: string;
  state: "pending" | "accepted" | "rejected" | "expired";
  expires_at: Date;
  goal_state: "pending" | "claimed" | null;
  goal_id: string | null;
  goal_objective: string | null;
  goal_success_criteria: string | null;
  goal_session_id: string | null;
  goal_kickoff_turn_id: string | null;
  goal_kickoff_event_id: string | null;
}

function draftFromRow(row: GoalDraftRow): ConsoleChatGoalDraft {
  if (row.goal_state === null) throw new Error("goal draft is incomplete");
  return {
    draftKey: row.draft_key,
    goalState: row.goal_state,
    goalId: row.goal_id,
    sessionId: row.goal_session_id
  };
}

/**
 * Stores a verified owner’s requested Goal Mode data before the first Eve
 * message exists. Repeating the same request returns the same durable draft;
 * a changed payload never overwrites it.
 */
export async function prepareConsoleChatGoalDraft(input: {
  orgId: string;
  draftKey: string;
  ownerClerkUserId: string;
  ownerClerkOrganizationId: string;
  objective: string;
  successCriteria: string;
}): Promise<ConsoleChatGoalDraft | null> {
  const orgId = required(input.orgId, "orgId");
  const draftKey = required(input.draftKey, "draftKey", 200);
  const ownerClerkUserId = required(input.ownerClerkUserId, "ownerClerkUserId", 256);
  required(input.ownerClerkOrganizationId, "ownerClerkOrganizationId", 256);
  const objective = boundedText(input.objective, "objective", 8000);
  const successCriteria = boundedText(input.successCriteria, "successCriteria", 16000);
  return transaction(async (client) => {
    await client.query(
      `INSERT INTO console_chat_drafts
         (org_id, draft_key, principal_id, state, session_id, expires_at, goal_state,
          goal_id, goal_objective, goal_success_criteria, goal_session_id,
          goal_kickoff_turn_id, goal_kickoff_event_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'pending', NULL, clock_timestamp() + ($4 * interval '1 millisecond'), 'pending',
          NULL, $5, $6, NULL, NULL, NULL, clock_timestamp(), clock_timestamp())
       ON CONFLICT (org_id, draft_key) DO NOTHING`,
      [orgId, draftKey, ownerClerkUserId, GOAL_DRAFT_TTL_MS, objective, successCriteria]
    );
    const selected = await client.query<GoalDraftRow>(
      `SELECT draft_key, principal_id, state, expires_at, goal_state, goal_id, goal_objective,
              goal_success_criteria, goal_session_id, goal_kickoff_turn_id, goal_kickoff_event_id
         FROM console_chat_drafts WHERE org_id = $1 AND draft_key = $2 FOR UPDATE`,
      [orgId, draftKey]
    );
    const current = selected.rows[0];
    if (!current || current.principal_id !== ownerClerkUserId) return null;
    if (current.goal_state === "claimed") {
      return current.goal_objective === objective && current.goal_success_criteria === successCriteria
        ? draftFromRow(current)
        : null;
    }
    if (current.goal_state !== null && (current.goal_objective !== objective || current.goal_success_criteria !== successCriteria)) return null;
    // Eve can have accepted the create while the browser missed its response.
    // Keep that same prepared goal retryable so the operation id can resolve
    // the original session instead of reporting a false client-side conflict.
    if (current.state === "accepted") return draftFromRow(current);
    const updated = await client.query<GoalDraftRow>(
      `UPDATE console_chat_drafts
          SET state = CASE WHEN state IN ('rejected', 'expired') THEN 'pending' ELSE state END,
              expires_at = GREATEST(expires_at, clock_timestamp() + ($4 * interval '1 millisecond')),
              goal_state = 'pending', goal_objective = $5, goal_success_criteria = $6,
              goal_id = NULL, goal_session_id = NULL, goal_kickoff_turn_id = NULL,
              goal_kickoff_event_id = NULL, updated_at = clock_timestamp()
        WHERE org_id = $1 AND draft_key = $2 AND principal_id = $3
        RETURNING draft_key, principal_id, state, expires_at, goal_state, goal_id, goal_objective,
                  goal_success_criteria, goal_session_id, goal_kickoff_turn_id, goal_kickoff_event_id`,
      [orgId, draftKey, ownerClerkUserId, GOAL_DRAFT_TTL_MS, objective, successCriteria]
    );
    return updated.rows[0] ? draftFromRow(updated.rows[0]) : null;
  });
}

/**
 * Returns the exact kickoff the server admitted for a prepared Goal Mode draft.
 * Pending drafts expire before admission. A claimed draft remains readable so an
 * Eve create retry with the same operation id can recover the same session.
 */
export async function getConsoleChatGoalDraftStart(input: {
  orgId: string;
  draftKey: string;
  ownerClerkUserId: string;
}): Promise<ConsoleChatGoalDraftStart | null> {
  const orgId = required(input.orgId, "orgId");
  const draftKey = required(input.draftKey, "draftKey", 200);
  const ownerClerkUserId = required(input.ownerClerkUserId, "ownerClerkUserId", 256);
  return transaction(async (client) => {
    const selected = await client.query<GoalDraftRow>(
      `SELECT draft_key, principal_id, state, expires_at, goal_state, goal_id, goal_objective,
              goal_success_criteria, goal_session_id, goal_kickoff_turn_id, goal_kickoff_event_id
         FROM console_chat_drafts WHERE org_id = $1 AND draft_key = $2 FOR KEY SHARE`,
      [orgId, draftKey]
    );
    const draft = selected.rows[0];
    if (!draft || draft.principal_id !== ownerClerkUserId || draft.goal_state === null
      || draft.goal_objective === null || draft.goal_success_criteria === null) return null;
    if (draft.goal_state !== "claimed" && (draft.state === "rejected" || draft.state === "expired" || draft.expires_at <= new Date())) {
      return null;
    }
    return {
      expectedMessageDigest: goalKickoffMessageDigest(draft.goal_objective, draft.goal_success_criteria)
    };
  });
}

/**
 * Claims a prepared Goal Mode draft at the first verified Eve turn. No kickoff
 * dispatch is inserted because this exact turn is the kickoff and is bound in
 * the same transaction that creates the active goal.
 */
export async function claimConsoleChatGoalDraft(input: {
  orgId: string;
  draftKey: string;
  ownerClerkUserId: string;
  ownerClerkOrganizationId: string;
  sessionId: string;
  kickoffTurnId: string;
  kickoffEventId: string;
  turnLimit: number;
  /** Admission was already checked at Eve's new-session HTTP boundary. */
  admittedGoalStart?: boolean;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const draftKey = required(input.draftKey, "draftKey", 200);
  const ownerClerkUserId = required(input.ownerClerkUserId, "ownerClerkUserId", 256);
  const ownerClerkOrganizationId = required(input.ownerClerkOrganizationId, "ownerClerkOrganizationId", 256);
  const sessionId = required(input.sessionId, "sessionId");
  const kickoffTurnId = required(input.kickoffTurnId, "kickoffTurnId", 500);
  const kickoffEventId = required(input.kickoffEventId, "kickoffEventId", 500);
  if (!Number.isSafeInteger(input.turnLimit) || input.turnLimit < 1 || input.turnLimit > 100) {
    throw new Error("turnLimit must be a positive safe integer");
  }
  return transaction(async (client) => {
    const selected = await client.query<GoalDraftRow>(
      `SELECT draft_key, principal_id, state, expires_at, goal_state, goal_id, goal_objective,
              goal_success_criteria, goal_session_id, goal_kickoff_turn_id, goal_kickoff_event_id
         FROM console_chat_drafts WHERE org_id = $1 AND draft_key = $2 FOR UPDATE`,
      [orgId, draftKey]
    );
    const draft = selected.rows[0];
    if (!draft || draft.principal_id !== ownerClerkUserId || draft.goal_state === null) return null;
    if (draft.goal_state === "claimed") {
      if (draft.goal_id === null || draft.goal_session_id !== sessionId || draft.goal_kickoff_turn_id !== kickoffTurnId) return null;
      const existing = await client.query<GoalRow>(
        `SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2`,
        [orgId, draft.goal_id]
      );
      return existing.rows[0] ? goalFromRow(existing.rows[0]) : null;
    }
    if (draft.state === "rejected" || (!input.admittedGoalStart && draft.expires_at <= new Date())
      || draft.goal_objective === null || draft.goal_success_criteria === null) return null;
    const chat = await client.query<{ principal_id: string | null }>(
      `SELECT principal_id FROM console_chats WHERE org_id = $1 AND session_id = $2 FOR KEY SHARE`,
      [orgId, sessionId]
    );
    if (chat.rows[0]?.principal_id !== ownerClerkUserId) return null;
    const active = await client.query(
      `SELECT goal_id FROM console_chat_goals
        WHERE org_id = $1 AND session_id = $2 AND lifecycle_status IN ('active', 'paused') FOR KEY SHARE`,
      [orgId, sessionId]
    );
    if (active.rowCount !== 0) return null;
    const goalId = randomUUID();
    const now = await clock(client);
    const inserted = await client.query<GoalRow>(
      `INSERT INTO console_chat_goals
         (org_id, goal_id, source_session_id, session_id, session_generation, owner_clerk_user_id,
          owner_clerk_organization_id, objective, success_criteria, lifecycle_status,
          kickoff_turn_id, kickoff_event_id, current_budget_epoch, state_version, created_at, updated_at)
       VALUES ($1, $2, $3, $3, 0, $4, $5, $6, $7, 'active', $8, $9, '0', 1, $10, $10)
       RETURNING *`,
      [orgId, goalId, sessionId, ownerClerkUserId, ownerClerkOrganizationId, draft.goal_objective, draft.goal_success_criteria, kickoffTurnId, kickoffEventId, now]
    );
    await client.query(
      `INSERT INTO console_chat_goal_budget_windows
         (org_id, goal_id, budget_epoch, turn_limit, accepted_count, opened_at)
       VALUES ($1, $2, '0', $3, 0, $4)`,
      [orgId, goalId, input.turnLimit, now]
    );
    const claimed = await client.query(
      `UPDATE console_chat_drafts
          SET goal_state = 'claimed', goal_id = $3, goal_session_id = $4,
              goal_kickoff_turn_id = $5, goal_kickoff_event_id = $6, updated_at = $7
        WHERE org_id = $1 AND draft_key = $2 AND goal_state = 'pending'`,
      [orgId, draftKey, goalId, sessionId, kickoffTurnId, kickoffEventId, now]
    );
    if (claimed.rowCount !== 1) throw new Error("goal draft claim was not recorded");
    return goalFromRow(inserted.rows[0]!);
  });
}
