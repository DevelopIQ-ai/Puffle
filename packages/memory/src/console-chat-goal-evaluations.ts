import { query, transaction } from "./db";
import {
  settleConsoleChatGoalTurn,
  settleConsoleChatGoalTurnAndReserveContinuation
} from "./console-chat-goal-dispatches";
import {
  type BudgetRow,
  type ClaimedConsoleChatGoalEvaluation,
  type ConsoleChatGoal,
  type ConsoleChatGoalEvaluation,
  type ConsoleChatGoalToolEvidence,
  type GoalEvaluationRow,
  type GoalRow,
  boundedText,
  clock,
  currentGoalTurnMatches,
  goalFromRow,
  goalEvaluationFromRow,
  required,
  retireGoalKickoff,
  safeVersion,
  token,
  tokenDigest
} from "./console-chat-goal-shared";

const MAX_TOOL_EVIDENCE = 4;
const MAX_TOOL_OUTPUT = 1_500;
const OMITTED_TOOL_NAME = "goal_evidence_limit";
const TRUNCATION_MARKER = "\n[middle truncated for Goal Mode evaluation]\n";

function boundedEvaluationText(value: string, label: string, maximum: number): string {
  const normalized = required(value, label, Number.MAX_SAFE_INTEGER);
  if (normalized.length <= maximum) return normalized;
  const available = maximum - TRUNCATION_MARKER.length;
  let headEnd = Math.ceil(available / 2);
  let tailStart = normalized.length - Math.floor(available / 2);
  if (headEnd > 0 && /[\uD800-\uDBFF]/u.test(normalized[headEnd - 1]!) && /[\uDC00-\uDFFF]/u.test(normalized[headEnd]!)) headEnd -= 1;
  if (tailStart > 0 && /[\uD800-\uDBFF]/u.test(normalized[tailStart - 1]!) && /[\uDC00-\uDFFF]/u.test(normalized[tailStart]!)) tailStart += 1;
  return `${normalized.slice(0, headEnd)}${TRUNCATION_MARKER}${normalized.slice(tailStart)}`;
}

interface StoredToolEvidence extends ConsoleChatGoalToolEvidence {
  eventId?: string;
  omittedCount?: number;
}

function storedEvidence(value: unknown): StoredToolEvidence[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (item === null || typeof item !== "object") return [];
    const entry = item as Record<string, unknown>;
    if (typeof entry.toolName !== "string" || typeof entry.output !== "string" || typeof entry.isError !== "boolean") return [];
    return [{
      toolName: entry.toolName,
      output: entry.output,
      isError: entry.isError,
      ...(typeof entry.eventId === "string" ? { eventId: entry.eventId } : {}),
      ...(Number.isSafeInteger(entry.omittedCount) && Number(entry.omittedCount) > 0 ? { omittedCount: Number(entry.omittedCount) } : {})
    }];
  });
}

function boundedStoredEvidence(value: unknown): StoredToolEvidence[] {
  const entries = storedEvidence(value);
  const summary = entries[0]?.toolName === OMITTED_TOOL_NAME ? entries[0] : null;
  const actions = summary ? entries.slice(1) : entries;
  const omitted = (summary?.omittedCount ?? 0) + Math.max(0, actions.length - (summary ? 3 : MAX_TOOL_EVIDENCE));
  if (omitted === 0) return actions;
  const retained = actions.slice(-3);
  const totalOmitted = (summary?.omittedCount ?? 0) + actions.length - retained.length;
  return [{
    toolName: OMITTED_TOOL_NAME,
    output: `${totalOmitted} earlier tool result${totalOmitted === 1 ? " was" : "s were"} omitted to fit the evaluator evidence limit.`,
    isError: false,
    omittedCount: totalOmitted
  }, ...retained];
}

function evidence(value: readonly ConsoleChatGoalToolEvidence[] | undefined): readonly ConsoleChatGoalToolEvidence[] {
  if (value === undefined) return [];
  if (value.length > MAX_TOOL_EVIDENCE) throw new Error("tool evidence exceeds the limit");
  return value.map(item => ({
    toolName: required(item.toolName, "toolName", 200),
    output: boundedEvaluationText(item.output, "tool output", MAX_TOOL_OUTPUT),
    isError: item.isError === true
  }));
}

function text(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : boundedEvaluationText(value, "assistantMessage", 8_000);
}

export async function appendConsoleChatGoalEvaluationEvidence(input: {
  orgId: string;
  goalId: string;
  sessionId: string;
  sessionGeneration: number;
  turnId: string;
  eventId?: string;
  assistantMessage?: string | null;
  toolEvidence?: readonly ConsoleChatGoalToolEvidence[];
}): Promise<void> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const sessionId = required(input.sessionId, "sessionId");
  const sessionGeneration = safeVersion(input.sessionGeneration, "sessionGeneration");
  const turnId = required(input.turnId, "turnId", 500);
  const assistantMessage = text(input.assistantMessage);
  const toolEvidence = evidence(input.toolEvidence);
  const eventId = input.eventId !== undefined || toolEvidence.length > 0 ? required(input.eventId ?? "", "eventId", 500) : null;
  await transaction(async client => {
    const goal = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
          AND lifecycle_status IN ('active', 'paused') FOR UPDATE`,
      [orgId, goalId, sessionId, sessionGeneration]
    );
    if (!goal.rows[0]) return;
    const pausedEvidence = await client.query(
      `SELECT turn_id FROM console_chat_goal_evaluations
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4 AND turn_id = $5
          AND status = 'paused' AND reason = 'owner_paused'`,
      [orgId, goalId, sessionId, sessionGeneration, turnId]
    );
    if (!(await currentGoalTurnMatches(client, goal.rows[0], turnId)) && pausedEvidence.rowCount === 0) return;
    await client.query(
      `INSERT INTO console_chat_goal_evaluations
         (org_id, goal_id, session_id, session_generation, turn_id, status, assistant_message, tool_evidence)
       VALUES ($1, $2, $3, $4, $5, 'collecting', NULL, '[]'::jsonb)
       ON CONFLICT (org_id, goal_id, session_generation, turn_id) DO NOTHING`,
      [orgId, goalId, sessionId, sessionGeneration, turnId]
    );
    const row = await client.query<GoalEvaluationRow>(
      `SELECT * FROM console_chat_goal_evaluations
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4 FOR UPDATE`,
      [orgId, goalId, sessionGeneration, turnId]
    );
    const current = row.rows[0];
    if (!current || current.session_id !== sessionId) return;
    const existing = storedEvidence(current.tool_evidence);
    // The receipt survives evidence truncation without rewriting prior event IDs.
    let replay = eventId !== null && existing.some(item => item.eventId === eventId);
    const collecting = current.status === "collecting" || (current.status === "paused" && current.reason === "owner_paused");
    if (eventId !== null) {
      const receipt = await client.query(
        `INSERT INTO console_chat_goal_tool_events (org_id, goal_id, session_generation, turn_id, event_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING event_id`,
        [orgId, goalId, sessionGeneration, turnId, eventId]
      );
      replay ||= receipt.rowCount === 0;
    }
    const nextEvidence = collecting && !replay
      ? boundedStoredEvidence([...existing, ...toolEvidence.map(item => ({ ...item, eventId: eventId! }))])
      : boundedStoredEvidence(existing);
    const nextMessage = assistantMessage === null || replay ? null
      : eventId !== null && current.assistant_message !== null
        ? text(`${current.assistant_message}\n\n${assistantMessage}`) : assistantMessage;
    await client.query(
      `UPDATE console_chat_goal_evaluations
          SET assistant_message = COALESCE($5, assistant_message), tool_evidence = $6::jsonb,
              updated_at = clock_timestamp()
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4`,
      [orgId, goalId, sessionGeneration, turnId, nextMessage, JSON.stringify(nextEvidence)]
    );
  });
}

export async function claimConsoleChatGoalEvaluation(input: {
  orgId: string;
  goalId: string;
  sessionId: string;
  sessionGeneration: number;
  turnId: string;
  leaseSeconds?: number;
}): Promise<ClaimedConsoleChatGoalEvaluation | null> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const sessionId = required(input.sessionId, "sessionId");
  const sessionGeneration = safeVersion(input.sessionGeneration, "sessionGeneration");
  const turnId = required(input.turnId, "turnId", 500);
  const leaseSeconds = input.leaseSeconds ?? 300;
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 300) throw new Error("leaseSeconds is invalid");
  return transaction(async client => {
    const goal = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
          AND lifecycle_status = 'active' FOR UPDATE`,
      [orgId, goalId, sessionId, sessionGeneration]
    );
    const current = goal.rows[0];
    if (!current || !(await currentGoalTurnMatches(client, current, turnId))) return null;
    const row = await client.query<GoalEvaluationRow>(
      `SELECT * FROM console_chat_goal_evaluations
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4 FOR UPDATE`,
      [orgId, goalId, sessionGeneration, turnId]
    );
    const evaluation = row.rows[0];
    if (!evaluation || evaluation.session_id !== sessionId || evaluation.status !== "collecting") return null;
    const claimToken = token();
    const claimed = await client.query<GoalEvaluationRow>(
      `UPDATE console_chat_goal_evaluations
          SET status = 'claimed', expected_goal_state_version = $5, claim_token_digest = $6,
              lease_until = clock_timestamp() + ($7 * interval '1 second'), tool_evidence = $8::jsonb, updated_at = clock_timestamp()
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4 AND status = 'collecting'
        RETURNING *`,
      [orgId, goalId, sessionGeneration, turnId, current.state_version, tokenDigest(claimToken), leaseSeconds, JSON.stringify(boundedStoredEvidence(evaluation.tool_evidence))]
    );
    const claimedEvaluation = claimed.rows[0];
    if (!claimedEvaluation) return null;
    const evidence = await client.query<GoalEvaluationRow>(
      `SELECT e.* FROM console_chat_goal_evaluations e
        LEFT JOIN console_chat_goal_dispatches d
          ON d.org_id = e.org_id AND d.goal_id = e.goal_id
          AND d.session_id = e.session_id AND d.session_generation = e.session_generation
          AND d.eve_turn_id = e.turn_id
        WHERE e.org_id = $1 AND e.goal_id = $2 AND e.session_id = $3 AND e.session_generation = $4
          AND (e.status IN ('continued', 'claimed', 'uncertain') OR (e.status = 'paused' AND e.reason = 'owner_paused'))
          AND (d.budget_epoch = $5 OR (d.dispatch_id IS NULL AND $5 = '0' AND e.turn_id = $6))
        ORDER BY e.created_at DESC, e.turn_id DESC LIMIT 10`,
      [orgId, goalId, sessionId, sessionGeneration, current.current_budget_epoch, current.kickoff_turn_id]
    );
    const turnEvidence = evidence.rows.reverse().map(item => goalEvaluationFromRow({ ...item, tool_evidence: boundedStoredEvidence(item.tool_evidence) }));
    if (!turnEvidence.some(item => item.turnId === turnId && item.status === "claimed")) {
      throw new Error("Goal evaluator evidence is invalid");
    }
    return { evaluation: goalEvaluationFromRow(claimedEvaluation), turnEvidence, claimToken };
  });
}

export async function getConsoleChatGoalEvaluation(input: {
  orgId: string;
  goalId: string;
  sessionGeneration: number;
  turnId: string;
}): Promise<ConsoleChatGoalEvaluation | null> {
  const rows = await query<GoalEvaluationRow>(
    `SELECT * FROM console_chat_goal_evaluations
      WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4`,
    [required(input.orgId, "orgId"), required(input.goalId, "goalId"), safeVersion(input.sessionGeneration, "sessionGeneration"), required(input.turnId, "turnId", 500)]
  );
  return rows[0] ? goalEvaluationFromRow(rows[0]) : null;
}

export async function settleConsoleChatGoalEvaluation(input: {
  orgId: string;
  goalId: string;
  sessionId: string;
  sessionGeneration: number;
  turnId: string;
  claimToken: string;
  verdict: "continue" | "complete" | "pause";
  reason: string;
  completionEvidence?: string | null;
  dispatchId?: string;
  reservationToken?: string;
}): Promise<{ goal: ConsoleChatGoal; continuation: import("./console-chat-goal-shared").ReservedConsoleChatGoalDispatch | null } | null> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const sessionId = required(input.sessionId, "sessionId");
  const sessionGeneration = safeVersion(input.sessionGeneration, "sessionGeneration");
  const turnId = required(input.turnId, "turnId", 500);
  const claimToken = required(input.claimToken, "claimToken", 500);
  if (!/^[A-Za-z0-9_-]{43}$/.test(claimToken)) throw new Error("claimToken must contain 256 random bits");
  if (!["continue", "complete", "pause"].includes(input.verdict)) throw new Error("verdict is invalid");
  const reason = boundedText(input.reason, "reason", 2_000);
  const completionEvidence = input.completionEvidence === null || input.completionEvidence === undefined
    ? null
    : boundedText(input.completionEvidence, "completionEvidence", 8_000);
  if (input.verdict === "complete" && completionEvidence === null) throw new Error("complete verdict requires completionEvidence");
  if (input.verdict !== "complete" && completionEvidence !== null) throw new Error("only complete verdict accepts completionEvidence");
  const dispatchId = input.verdict === "continue" ? required(input.dispatchId ?? "", "dispatchId") : null;
  const reservationToken = input.verdict === "continue" ? required(input.reservationToken ?? "", "reservationToken", 500) : null;
  if (reservationToken !== null && !/^[A-Za-z0-9_-]{43}$/.test(reservationToken)) throw new Error("reservationToken must contain 256 random bits");
  return transaction(async client => {
    const goal = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
          AND lifecycle_status = 'active' FOR UPDATE`,
      [orgId, goalId, sessionId, sessionGeneration]
    );
    const current = goal.rows[0];
    if (!current) return null;
    const evaluation = await client.query<GoalEvaluationRow>(
      `SELECT * FROM console_chat_goal_evaluations
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4 FOR UPDATE`,
      [orgId, goalId, sessionGeneration, turnId]
    );
    const claimed = evaluation.rows[0];
    if (!claimed || claimed.session_id !== sessionId || claimed.status !== "claimed"
      || claimed.claim_token_digest !== tokenDigest(claimToken) || !claimed.lease_until
      || claimed.lease_until <= new Date() || Number(claimed.expected_goal_state_version) !== Number(current.state_version)) return null;

    let continuation: import("./console-chat-goal-shared").ReservedConsoleChatGoalDispatch | null = null;
    let updatedGoal = current;
    let limitPaused = false;
    if (input.verdict === "continue") {
      const budget = await client.query<BudgetRow>(
        `SELECT * FROM console_chat_goal_budget_windows
          WHERE org_id = $1 AND goal_id = $2 AND budget_epoch = $3 FOR UPDATE`,
        [orgId, goalId, current.current_budget_epoch]
      );
      const window = budget.rows[0];
      if (!window) throw new Error("current budget window does not exist");
      limitPaused = window.closed_at !== null || window.accepted_count >= window.turn_limit;
      if (limitPaused) {
        if (!(await settleConsoleChatGoalTurn(client, { goal: current, turnId }))) return null;
        const now = await clock(client);
        const paused = await client.query<GoalRow>(
          `UPDATE console_chat_goals
              SET lifecycle_status = 'paused', pause_reason = 'limit_reached',
                  blocked_evidence = 'The current budget epoch reached its turn limit.', blocked_at = $3,
                  state_version = state_version + 1, updated_at = $3
            WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'active' AND state_version = $4
            RETURNING *`,
          [orgId, goalId, now, current.state_version]
        );
        if (!paused.rows[0]) throw new Error("goal changed while recording the budget limit");
        updatedGoal = paused.rows[0];
      } else {
        continuation = await settleConsoleChatGoalTurnAndReserveContinuation(client, {
          goal: current,
          turnId,
          dispatchId: dispatchId!,
          reservationToken: reservationToken!
        });
        if (!continuation) return null;
      }
    } else {
      if (!(await settleConsoleChatGoalTurn(client, { goal: current, turnId }))) return null;
      const now = await clock(client);
      const updated = input.verdict === "complete"
        ? await client.query<GoalRow>(
          `UPDATE console_chat_goals
              SET lifecycle_status = 'completed', pause_reason = NULL, completion_evidence = $3, completed_at = $4,
                  last_evaluation_reason = $6, last_evaluated_at = $4,
                  state_version = state_version + 1, updated_at = $4
            WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'active' AND state_version = $5
            RETURNING *`,
          [orgId, goalId, completionEvidence, now, current.state_version, reason]
        )
        : await client.query<GoalRow>(
          `UPDATE console_chat_goals
              SET lifecycle_status = 'paused', pause_reason = 'owner_input_required', blocked_evidence = $3, blocked_at = $4,
                  last_evaluation_reason = $6, last_evaluated_at = $4,
                  state_version = state_version + 1, updated_at = $4
            WHERE org_id = $1 AND goal_id = $2 AND lifecycle_status = 'active' AND state_version = $5
            RETURNING *`,
          [orgId, goalId, reason, now, current.state_version, reason]
        );
      if (!updated.rows[0]) throw new Error("goal changed while an evaluator verdict was settling");
      updatedGoal = updated.rows[0];
    }
    if (input.verdict === "continue") {
      const projected = await client.query<GoalRow>(
        `UPDATE console_chat_goals SET last_evaluation_reason = $3, last_evaluated_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE org_id = $1 AND goal_id = $2 AND state_version = $4
            AND (lifecycle_status = 'active' OR (lifecycle_status = 'paused' AND pause_reason = 'limit_reached')) RETURNING *`,
        [orgId, goalId, reason, updatedGoal.state_version]
      );
      if (!projected.rows[0]) throw new Error("goal changed while recording evaluator reason");
      updatedGoal = projected.rows[0];
    }
    const status = input.verdict === "continue" && !limitPaused ? "continued" : input.verdict === "complete" ? "completed" : "paused";
    const settled = await client.query(
      `UPDATE console_chat_goal_evaluations
          SET status = $5, claim_token_digest = NULL, lease_until = NULL, verdict = $6, reason = $7,
              completion_evidence = $8, settled_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4
          AND status = 'claimed' AND claim_token_digest = $9`,
      [orgId, goalId, sessionGeneration, turnId, status, input.verdict, reason, completionEvidence, tokenDigest(claimToken)]
    );
    if (settled.rowCount !== 1) throw new Error("evaluator claim changed while settling");
    return { goal: goalFromRow(updatedGoal), continuation };
  });
}

/**
 * Fails closed when Puffle cannot prove what the independent evaluator
 * decided. The completed worker turn is terminalized, but no continuation is
 * reserved because the evaluator request may already have reached its model.
 */
export async function markConsoleChatGoalEvaluationUncertain(input: {
  orgId: string;
  goalId: string;
  sessionId: string;
  sessionGeneration: number;
  turnId: string;
  claimToken: string;
  reason: string;
}): Promise<ConsoleChatGoal | null> {
  const orgId = required(input.orgId, "orgId");
  const goalId = required(input.goalId, "goalId");
  const sessionId = required(input.sessionId, "sessionId");
  const sessionGeneration = safeVersion(input.sessionGeneration, "sessionGeneration");
  const turnId = required(input.turnId, "turnId", 500);
  const claimToken = required(input.claimToken, "claimToken", 500);
  if (!/^[A-Za-z0-9_-]{43}$/.test(claimToken)) throw new Error("claimToken must contain 256 random bits");
  const reason = boundedText(input.reason, "reason", 2_000);
  return transaction(async client => {
    const goal = await client.query<GoalRow>(
      `SELECT * FROM console_chat_goals
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
          AND lifecycle_status = 'active' FOR UPDATE`,
      [orgId, goalId, sessionId, sessionGeneration]
    );
    const current = goal.rows[0];
    if (!current || !(await currentGoalTurnMatches(client, current, turnId))) return null;
    const evaluation = await client.query<GoalEvaluationRow>(
      `SELECT * FROM console_chat_goal_evaluations
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4 FOR UPDATE`,
      [orgId, goalId, sessionGeneration, turnId]
    );
    const claimed = evaluation.rows[0];
    if (!claimed || claimed.session_id !== sessionId || claimed.status !== "claimed"
      || claimed.claim_token_digest !== tokenDigest(claimToken) || !claimed.lease_until
      || claimed.lease_until <= new Date() || Number(claimed.expected_goal_state_version) !== Number(current.state_version)) return null;
    const settled = await client.query(
      `UPDATE console_chat_goal_evaluations
          SET status = 'uncertain', claim_token_digest = NULL, lease_until = NULL,
              reason = $5, settled_at = $6, updated_at = $6
        WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4
          AND status = 'claimed' AND claim_token_digest = $7`,
      [orgId, goalId, sessionGeneration, turnId, reason, await clock(client), tokenDigest(claimToken)]
    );
    if (settled.rowCount !== 1) return null;
    if (!(await settleConsoleChatGoalTurn(client, { goal: current, turnId }))) throw new Error("Goal turn changed while recording evaluator uncertainty");
    const now = await clock(client);
    const paused = await client.query<GoalRow>(
      `UPDATE console_chat_goals
          SET lifecycle_status = 'paused', pause_reason = 'evaluation_uncertain', blocked_evidence = $3, blocked_at = $4,
              last_evaluation_reason = $3, last_evaluated_at = $4,
              state_version = state_version + 1, updated_at = $4
        WHERE org_id = $1 AND goal_id = $2 AND session_id = $5 AND session_generation = $6
          AND lifecycle_status = 'active' AND state_version = $7
        RETURNING *`,
      [orgId, goalId, reason, now, sessionId, sessionGeneration, current.state_version]
    );
    return paused.rows[0] ? goalFromRow(paused.rows[0]) : null;
  });
}

/** Expired evaluator calls have an unknown outcome and must never be inferred again. */
export async function recoverConsoleChatGoalEvaluations(input: { limit?: number } = {}): Promise<number> {
  const limit = input.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("limit is invalid");
  return transaction(async client => {
    const candidates = await client.query<Pick<GoalEvaluationRow, "org_id" | "goal_id" | "session_generation" | "turn_id">>(
      `SELECT e.org_id, e.goal_id, e.session_generation, e.turn_id FROM console_chat_goal_evaluations e
        JOIN console_chat_goals g ON g.org_id = e.org_id AND g.goal_id = e.goal_id
        WHERE e.status = 'claimed' AND e.lease_until <= clock_timestamp()
          AND NOT (g.lifecycle_status = 'paused' AND g.session_id = e.session_id AND g.session_generation = e.session_generation
            AND g.pause_reason IN ('input_required', 'authorization_required', 'approval_required'))
        ORDER BY e.lease_until, e.org_id, e.goal_id, e.turn_id LIMIT $1`,
      [limit]
    );
    let recovered = 0;
    for (const candidate of candidates.rows) {
      const goal = await client.query<GoalRow>(
        `SELECT * FROM console_chat_goals WHERE org_id = $1 AND goal_id = $2 FOR UPDATE`,
        [candidate.org_id, candidate.goal_id]
      );
      const current = goal.rows[0];
      if (!current) continue;
      const row = await client.query<GoalEvaluationRow>(
        `SELECT * FROM console_chat_goal_evaluations
          WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4 FOR UPDATE`,
        [candidate.org_id, candidate.goal_id, candidate.session_generation, candidate.turn_id]
      );
      const evaluation = row.rows[0];
      const now = await clock(client);
      if (!evaluation || evaluation.status !== "claimed" || !evaluation.lease_until || evaluation.lease_until > now) continue;
      // A parked turn must retain its accepted dispatch so the response can resume it.
      // Its expired evaluator remains fenced and is recovered after the turn resumes.
      if (current.lifecycle_status === "paused" && current.session_id === evaluation.session_id
        && Number(current.session_generation) === Number(candidate.session_generation)
        && ["input_required", "authorization_required", "approval_required"].includes(current.pause_reason ?? "")) continue;
      const matchesCurrentTurn = current.session_id === evaluation.session_id
        && Number(current.session_generation) === Number(candidate.session_generation)
        && await currentGoalTurnMatches(client, current, candidate.turn_id);
      const reason = "Puffle could not confirm the independent completion check before its lease expired.";
      const settled = await client.query(
        `UPDATE console_chat_goal_evaluations
            SET status = 'uncertain', claim_token_digest = NULL, lease_until = NULL,
                reason = $5, settled_at = $6, updated_at = $6
          WHERE org_id = $1 AND goal_id = $2 AND session_generation = $3 AND turn_id = $4 AND status = 'claimed'`,
        [candidate.org_id, candidate.goal_id, candidate.session_generation, candidate.turn_id, reason, now]
      );
      if (settled.rowCount !== 1) continue;
      await client.query(
        `UPDATE console_chat_goal_dispatches
            SET status = 'settled', settlement_token_digest = NULL, settled_at = $6,
                last_error_code = 'evaluation_lease_expired', state_version = state_version + 1, updated_at = $6
          WHERE org_id = $1 AND goal_id = $2 AND session_id = $3 AND session_generation = $4
            AND eve_turn_id = $5 AND status = 'accepted'`,
        [candidate.org_id, candidate.goal_id, evaluation.session_id, candidate.session_generation, candidate.turn_id, now]
      );
      if (matchesCurrentTurn && ["active", "paused"].includes(current.lifecycle_status)) {
        await retireGoalKickoff(client, current, candidate.turn_id, now);
        await client.query(
          `UPDATE console_chat_goals
              SET lifecycle_status = 'paused', pause_reason = 'evaluation_uncertain', blocked_evidence = $3, blocked_at = $4,
                  last_evaluation_reason = $3, last_evaluated_at = $4,
                  state_version = state_version + 1, updated_at = $4
            WHERE org_id = $1 AND goal_id = $2 AND state_version = $5 AND lifecycle_status IN ('active', 'paused')`,
          [candidate.org_id, candidate.goal_id, reason, now, current.state_version]
        );
      }
      recovered += 1;
    }
    return recovered;
  });
}
