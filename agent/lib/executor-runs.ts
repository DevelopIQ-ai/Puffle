import { createHash } from "node:crypto";
import { MEMORY_EXTRACTION_MAX_ATTEMPTS, query, transaction } from "@puffle/memory";
import { memberId, type OrgCaller } from "./org.ts";
import type { ConnectionFailure } from "./connection-recovery-policy.ts";
import { storedApprovalPreview, type ApprovalPreviewField } from "./approval-intent.ts";

/**
 * The ledger that makes one `run` replay-safe.
 *
 * A step is at-least-once: the box can die after the model's code has already
 * made calls, and the retry would make them again. One row per run turns that
 * into three honest answers instead of a repeat:
 *
 * - a finished run is replayed from its stored result, so nothing goes out twice
 * - a run that died part-way is abandoned and reported, never re-sent, because
 *   its earlier calls already happened and only the executor knows which
 * - a run parked for a person keeps its executor execution id here, so the
 *   approval survives the process that asked for it
 */

/** What the ledger says about the run this step is about to make. */
export interface ExecutorRunActivity {
  /** Canonical catalog slug confirmed by Executor. */
  integration?: string;
  /** Connection ownership confirmed by Executor. */
  owner?: "org" | "user";
  /** A safe public name for the integration Executor actually called. */
  service: string;
  /** A safe public description of that connector operation. */
  action: string;
}

export type ExecutorConnectedServiceFailure = {
  outcome: "not_started" | "outcome_unknown";
  message: string;
};

export interface ExecutorInvocationSummary {
  effect: "read" | "write";
  readConnection?: string;
  retrySafe?: boolean;
  refusal?: string;
  failure?: ConnectionFailure;
  /** Provider calls that answered and whose outcome was durably settled. */
  completedCalls?: number;
  /** Bounded partial view of a fixed call's oversized confirmed response. */
  outputPreview?: string;
}

export type ExecutorRunClaim =
  | { state: "fresh" }
  | {
      state: "completed";
      result: unknown;
      logs: string[];
      activity?: ExecutorRunActivity;
      activities?: ExecutorRunActivity[];
      connectedServiceFailures?: ExecutorConnectedServiceFailure[];
      invocationSummary?: ExecutorInvocationSummary;
    }
  | { state: "failed"; message: string; failure?: ConnectionFailure; setupRepair?: "verify_route"; invocationSummary?: ExecutorInvocationSummary }
  | { state: "interrupted" }
  | { state: "declined" }
  | { state: "awaiting_approval"; executionId: string | null; call: string | null; actionLabel?: string; accountLabel?: string | null };

type ExistingExecutorRunClaim = Exclude<ExecutorRunClaim, { state: "fresh" }>;

interface StoredExecutorRun {
  owner_key: string | null;
  state: string;
  execution_id: string | null;
  result: unknown;
  logs: unknown;
  activity: unknown;
  activities: unknown;
  activity_candidates: unknown;
  activity_candidates_extracted_at: Date | null;
  source_speaker: string | null;
  connected_service_failures: unknown;
  invocation_summary: unknown;
  message: string | null;
  paused_call: string | null;
}

/** How a claimed run ended, written back before the tool answers. */
export type ExecutorRunOutcome =
  | {
      state: "completed";
      result: unknown;
      logs: string[];
      activity?: ExecutorRunActivity;
      activities?: ExecutorRunActivity[];
      /** Safe Executor candidates retained only when live catalog confirmation was unavailable. */
      activityCandidates?: ExecutorRunActivity[];
      connectedServiceFailures?: ExecutorConnectedServiceFailure[];
      invocationSummary?: ExecutorInvocationSummary;
    }
  | {
      state: "awaiting_approval";
      executionId: string | null;
      call: string | null;
      actionLabel?: string;
      accountLabel?: string | null;
      /** Bounded display of the paused call's arguments, cleared once the call completes or fails. */
      preview?: ApprovalPreviewField[];
      /** The verified connection identity (profile and account) the paused call ran on. */
      identity?: string;
      /** Digest of the paused call's full input, so an approval carries only to that input. */
      inputDigest?: string;
      sourceTurnId?: string;
      sourceSessionId?: string;
      setupService?: string | null;
      setupGeneration?: number;
      setupAction?: "add" | "update";
    }
  | { state: "failed"; message: string; failure?: ConnectionFailure; setupRepair?: "verify_route"; invocationSummary?: ExecutorInvocationSummary };

/** The verified organization and principal that own one run ledger row. */
export interface ExecutorRunScope {
  orgId: string;
  ownerKey: string;
}

/**
 * Makes an opaque, bounded owner key from the verified runtime caller.
 *
 * The principal type is part of the input so an automation and a member whose
 * provider ids happen to match can never see or settle each other's runs.
 */
export function executorRunScope(caller: OrgCaller): ExecutorRunScope {
  const principalId = caller.principalType === "user" ? memberId(caller) : caller.principalId;
  return {
    orgId: caller.orgId,
    ownerKey: createHash("sha256").update(`${caller.principalType}\0${principalId}`).digest("hex")
  };
}

/**
 * A run parked for a person is only resumable while the executor still holds
 * the paused execution, and that window is minutes. An older row is treated as
 * gone rather than resumed, so an approval answered next week cannot fire a
 * call the conversation has moved past.
 */
export const APPROVAL_WINDOW_MS = 15 * 60_000;

/**
 * How long a person's no answers the same request again, within the turn it was
 * answered in. Long enough that one no is not ground past by asking again in the
 * same breath, and no longer than a turn, because the next thing a person says
 * is allowed to be "go on then".
 */
const DECLINE_WINDOW_MS = 60 * 60_000;

/** Names the code without storing it: the ledger holds no model content. */
export function codeFingerprint(code: string): string {
  return createHash("sha256").update(code).digest("hex").slice(0, 32);
}

/**
 * The run key is the tool call plus the code, so a replay of the same step
 * lands on the same row while a fresh call with the same code does not.
 */
export function executorRunKey(callId: string, fingerprint: string): string {
  return `${callId}:${fingerprint}`;
}

export interface ExecutorSendReference {
  runId: string;
  operationFingerprint: string;
  targetFingerprints: string[];
  bodyFingerprints?: string[];
  reportDeliveryKey?: string;
}

/** Runtime evidence is retained before dispatch, including calls that park for approval. */
export async function recordExecutorSendReference(scope: ExecutorRunScope, runKey: string, reference: ExecutorSendReference): Promise<boolean> {
  if ((reference.reportDeliveryKey !== undefined && (!reference.reportDeliveryKey || reference.reportDeliveryKey.length > 512))
    || !reference.runId || reference.runId.length > 128 || !/^[a-f0-9]{64}$/u.test(reference.operationFingerprint)
    || reference.targetFingerprints.length > 128 || reference.targetFingerprints.some(value => !/^[a-f0-9]{64}$/u.test(value))
    || (reference.bodyFingerprints !== undefined && (reference.bodyFingerprints.length > 24
      || reference.bodyFingerprints.some(value => !/^[a-f0-9]{64}$/u.test(value))))) return false;
  const references = "CASE WHEN jsonb_typeof(invocation_summary->'sendReferences')='array' THEN invocation_summary->'sendReferences' ELSE '[]'::jsonb END";
  const rows = await query(`UPDATE executor_runs SET invocation_summary=jsonb_set(COALESCE(invocation_summary,'{}'::jsonb),'{sendReferences}',
      (${references}) || jsonb_build_array($4::jsonb || jsonb_build_object('recordedAt',clock_timestamp())))
    WHERE org_id=$1 AND owner_key=$2 AND run_key=$3 AND state='in_flight'
      AND (invocation_summary IS NULL OR jsonb_typeof(invocation_summary)='object')
      AND (invocation_summary->'sendReferences' IS NULL OR jsonb_typeof(invocation_summary->'sendReferences')='array')
      AND jsonb_array_length(${references})<256 RETURNING run_key`,
  [scope.orgId, scope.ownerKey, runKey, JSON.stringify(reference)]);
  return rows.length === 1;
}

/**
 * The opaque id shared by Puffle's dispatch logs and Executor's MCP traces.
 *
 * It identifies the same durable run without exposing the organization,
 * principal, Eve call id, or code fingerprint that define it. Executor treats
 * this only as the JSON-RPC request id. It does not make a retry safe.
 */
export function executorOperationId(scope: ExecutorRunScope, runKey: string): string {
  const digest = createHash("sha256")
    .update(`${scope.orgId}\0${scope.ownerKey}\0${runKey}`)
    .digest("hex")
    .slice(0, 32);
  return `puffle-op-${digest}`;
}

/**
 * The insert is the claim: postgres decides who is first, so a replay and a
 * concurrent duplicate both lose and read the winner's row instead of running.
 */
export async function claimExecutorRun(
  scope: ExecutorRunScope,
  runKey: string,
  fingerprint: string,
  source?: { turnId: string; sessionId: string; speaker: string | null }
): Promise<ExecutorRunClaim> {
  const claimed = await query<{ run_key: string }>(
    `INSERT INTO executor_runs (org_id, owner_key, run_key, code_fingerprint, state, source_turn_id, source_session_id, source_speaker)
     VALUES ($1, $2, $3, $4, 'in_flight', $5, $6, $7)
     ON CONFLICT (org_id, run_key) DO NOTHING
     RETURNING run_key`,
    [scope.orgId, scope.ownerKey, runKey, fingerprint, source?.turnId ?? null, source?.sessionId ?? null, source?.speaker ?? null]
  );
  if (claimed.length > 0) return { state: "fresh" };
  return (await existingExecutorRun(scope, runKey)) ?? { state: "fresh" };
}

/** Reads a prior run without creating one, for replay before live preflight. */
export async function readExecutorRun(
  scope: ExecutorRunScope,
  runKey: string
): Promise<ExistingExecutorRunClaim | null> {
  return existingExecutorRun(scope, runKey);
}

const STORED_RUN_COLUMNS = "owner_key, state, execution_id, result, logs, activity, activities, connected_service_failures, invocation_summary, message, paused_call";

/**
 * Reads several candidate run keys in one statement. Each claim is resolved
 * only when the caller asks for it, in the caller's order, so an in-flight
 * row is abandoned exactly when a one-key read would have abandoned it.
 */
export async function readExecutorRuns(
  scope: ExecutorRunScope,
  runKeys: readonly string[]
): Promise<(runKey: string) => Promise<ExistingExecutorRunClaim | null>> {
  const rows = await query<StoredExecutorRun & { run_key: string }>(
    `SELECT run_key, ${STORED_RUN_COLUMNS} FROM executor_runs WHERE org_id = $1 AND run_key = ANY($2::text[])`,
    [scope.orgId, [...new Set(runKeys)]]
  );
  const byKey = new Map(rows.map((row) => [row.run_key, row]));
  return async (runKey) => {
    const existing = byKey.get(runKey);
    return existing === undefined ? null : claimFromStoredRun(scope, runKey, existing);
  };
}

async function existingExecutorRun(
  scope: ExecutorRunScope,
  runKey: string
): Promise<ExistingExecutorRunClaim | null> {
  const rows = await query<StoredExecutorRun>(
    `SELECT ${STORED_RUN_COLUMNS} FROM executor_runs WHERE org_id = $1 AND run_key = $2`,
    [scope.orgId, runKey]
  );
  const existing = rows[0];
  return existing === undefined ? null : claimFromStoredRun(scope, runKey, existing);
}

async function claimFromStoredRun(
  scope: ExecutorRunScope,
  runKey: string,
  existing: StoredExecutorRun
): Promise<ExistingExecutorRunClaim> {
  // A conflicting or pre-ownership row is never adopted or changed by this
  // caller. The execution may already have made calls, so retrying is unsafe.
  if (existing.owner_key !== scope.ownerKey) return { state: "interrupted" };
  if (existing.state === "completed") {
    const activity = storedActivity(existing.activity);
    const activities = storedActivities(existing.activities, activity);
    const connectedServiceFailures = storedConnectedServiceFailures(existing.connected_service_failures);
    const invocationSummary = storedInvocationSummary(existing.invocation_summary);
    return {
      state: "completed",
      result: existing.result ?? null,
      logs: storedLogs(existing.logs),
      ...(activity === undefined ? {} : { activity }),
      ...(activities.length === 0 ? {} : { activities }),
      ...(connectedServiceFailures === undefined ? {} : { connectedServiceFailures }),
      ...(invocationSummary === undefined ? {} : { invocationSummary })
    };
  }
  if (existing.state === "awaiting_approval") {
    return { state: "awaiting_approval", executionId: existing.execution_id, call: existing.paused_call,
      ...(existing.message ? { actionLabel: existing.message } : {}) };
  }
  if (existing.state === "declined") return { state: "declined" };
  if (existing.state === "failed") {
    // A run the executor refused is replayed as that refusal: it is what
    // happened, and re-sending code that may already have made calls is not.
    // Failed rows store only runtime-authored classification in result. Older
    // rows have no classification and retain their original message.
    const failure = (existing.result as { failure?: ConnectionFailure } | null)?.failure;
    const setupRepair = (existing.result as { setupRepair?: unknown } | null)?.setupRepair;
    const invocationSummary = storedInvocationSummary(existing.invocation_summary);
    return { state: "failed", message: existing.message ?? "the run did not finish.",
      ...(failure ? { failure } : {}), ...(setupRepair === "verify_route" ? { setupRepair } : {}),
      ...(invocationSummary === undefined ? {} : { invocationSummary }) };
  }
  if (existing.state === "in_flight") {
    // The earlier attempt never settled, so its calls are of unknown extent.
    // Abandoning it here means a retry is answered once, the same way twice.
    await abandonExecutorRun(scope, runKey);
    return { state: "interrupted" };
  }
  return { state: "interrupted" };
}

function withPreview(value: unknown): { preview?: ApprovalPreviewField[] } {
  const preview = storedApprovalPreview(value);
  return preview === undefined ? {} : { preview };
}

/** Records how a claimed run ended. */
export async function settleExecutorRun(
  scope: ExecutorRunScope,
  runKey: string,
  outcome: ExecutorRunOutcome
): Promise<void> {
  if (outcome.state === "completed") {
    await query(
      `UPDATE executor_runs
       SET state = 'completed', paused_preview = NULL, result = $4::jsonb, logs = $5::jsonb, activity = $6::jsonb, activities = $7::jsonb,
           activity_candidates = $8::jsonb, connected_service_failures = $9::jsonb,
           invocation_summary = CASE WHEN invocation_summary ? 'sendReferences' THEN
             COALESCE(NULLIF($10::jsonb,'null'::jsonb),'{}'::jsonb) || jsonb_build_object('sendReferences',invocation_summary->'sendReferences') ELSE $10::jsonb END,
           execution_id = CASE WHEN fixed_operation IS NULL THEN NULL ELSE execution_id END, settled_at = now()
       WHERE org_id = $1 AND owner_key = $2 AND run_key = $3`,
      [
        scope.orgId,
        scope.ownerKey,
        runKey,
        JSON.stringify(outcome.result ?? null),
        JSON.stringify(outcome.logs),
        JSON.stringify(outcome.activity ?? null),
        JSON.stringify(normalizeActivities(outcome.activities ?? (outcome.activity ? [outcome.activity] : []))),
        JSON.stringify(normalizeActivities(outcome.activityCandidates ?? [])),
        JSON.stringify(outcome.connectedServiceFailures ?? null),
        JSON.stringify(outcome.invocationSummary ?? null)
      ]
    );
    return;
  }
  if (outcome.state === "awaiting_approval") {
    // Each pause is a new approval, even when its program keeps the same row.
    const expiresAt = Date.now() + APPROVAL_WINDOW_MS;
    const preview = storedApprovalPreview(outcome.preview);
    await query(
      `UPDATE executor_runs
       SET state = 'awaiting_approval', execution_id = $4, paused_call = $5,
           source_turn_id = COALESCE(source_turn_id, $6),
           source_session_id = COALESCE(source_session_id, $7),
           setup_service = COALESCE(setup_service, $8),
           setup_generation = COALESCE(setup_generation, $11),
           setup_action = COALESCE(setup_action, $12),
           approval_turn_id = NULL, approval_session_id = NULL, approval_call_id = NULL,
           approval_request_id = NULL, approval_resume_token_digest = NULL, approval_resume_accepted_at = NULL,
           approval_resume_settled_at = NULL, approval_resume_attempt = 0,
           approval_next_dispatch_at = clock_timestamp(), approval_checked_at = clock_timestamp(),
           approval_cleanup_at = NULL, approval_cancelled_at = NULL,
           renewal_call_id = NULL, renewal_execution_call_id = NULL, approval_tool_context = NULL,
           approval_decision = NULL, approval_decided_by = NULL,
           approval_expires_at = to_timestamp($9 / 1000.0), message = $10,
           paused_account_label = $13, paused_preview = $14::jsonb, paused_identity = $15, paused_input_digest = $16
       WHERE org_id = $1 AND owner_key = $2 AND run_key = $3`,
      [
        scope.orgId,
        scope.ownerKey,
        runKey,
        outcome.executionId,
        outcome.call,
        outcome.sourceTurnId ?? null,
        outcome.sourceSessionId ?? null,
        outcome.setupService ?? null,
        expiresAt,
        outcome.actionLabel ?? null,
        outcome.setupGeneration ?? null,
        outcome.setupAction ?? null,
        outcome.accountLabel ?? null,
        preview === undefined ? null : JSON.stringify(preview),
        outcome.identity ?? null,
        outcome.inputDigest ?? null
      ]
    );
    return;
  }
  await query(
    `UPDATE executor_runs SET state = 'failed', paused_preview = NULL, message = $4, result = $5::jsonb,
      invocation_summary = CASE WHEN invocation_summary ? 'sendReferences' THEN
        COALESCE(NULLIF($6::jsonb,'null'::jsonb),'{}'::jsonb) || jsonb_build_object('sendReferences',invocation_summary->'sendReferences') ELSE $6::jsonb END, settled_at = now()
     WHERE org_id = $1 AND owner_key = $2 AND run_key = $3`,
    [scope.orgId, scope.ownerKey, runKey, outcome.message.slice(0, 2000),
      JSON.stringify(outcome.failure || outcome.setupRepair ? {
        ...(outcome.failure ? { failure: outcome.failure } : {}), ...(outcome.setupRepair === "verify_route" ? { setupRepair: outcome.setupRepair } : {}) } : null),
      JSON.stringify(outcome.invocationSummary ?? null)]
  );
}

function storedInvocationSummary(value: unknown): ExecutorInvocationSummary | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { effect, readConnection, retrySafe } = value as Record<string, unknown>;
  if (effect !== "read" && effect !== "write") return undefined;
  if (readConnection !== undefined && (effect !== "read" || typeof readConnection !== "string" || !readConnection)) return undefined;
  return { effect, ...(typeof readConnection === "string" ? { readConnection } : {}), ...(typeof retrySafe === "boolean" ? { retrySafe } : {}) };
}

function storedConnectedServiceFailures(value: unknown): ExecutorConnectedServiceFailure[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value)) return [{ outcome: "outcome_unknown", message: "stored connected-service failure evidence is invalid" }];
  return value.map(item => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { outcome: "outcome_unknown" as const, message: "stored connected-service failure evidence is invalid" };
    }
    const failure = item as { outcome?: unknown; message?: unknown };
    if (failure.outcome === "not_started" && typeof failure.message === "string" && failure.message) {
      return { outcome: "not_started" as const, message: failure.message };
    }
    if (failure.outcome === "outcome_unknown" && typeof failure.message === "string" && failure.message) {
      return { outcome: "outcome_unknown" as const, message: failure.message };
    }
    return { outcome: "outcome_unknown" as const, message: "stored connected-service failure evidence is invalid" };
  });
}

/**
 * Closes a run a person said no to. Kept apart from an abandoned run so a
 * replay of that step is answered with the refusal rather than reading as a
 * half-done run, and so the audit says a person declined it. Only a run still
 * waiting on the answer can be declined: a resume that already claimed the
 * run wins, keeping the record it executed under. False when the run was no
 * longer parked.
 */
export async function declineExecutorRun(scope: ExecutorRunScope, runKey: string, retainRequest = false): Promise<boolean> {
  const rows = await query<{ run_key: string }>(
    `UPDATE executor_runs SET state = 'declined', execution_id = CASE WHEN $4 THEN execution_id ELSE NULL END, settled_at = now()
     WHERE org_id = $1 AND owner_key = $2 AND run_key = $3 AND state = 'awaiting_approval'
     RETURNING run_key`,
    [scope.orgId, scope.ownerKey, runKey, retainRequest]
  );
  return rows.length > 0;
}

/** Clear a declined request only after the SDK has acknowledged settlement. */
export async function completeExecutorDecline(scope: ExecutorRunScope, runKey: string, executionId: string): Promise<void> {
  await query(`UPDATE executor_runs SET execution_id=NULL
    WHERE org_id=$1 AND owner_key=$2 AND run_key=$3 AND state='declined' AND execution_id=$4
      AND fixed_operation IS NULL AND approval_principal IS NULL`,
  [scope.orgId, scope.ownerKey, runKey, executionId]);
}

/**
 * The runs parked on a question this answer is answering.
 *
 * Turn ids are session-local, and an answer can arrive on a later turn than
 * the question. Match the conversation, never a turn from another conversation.
 * Only pauses still inside their resumable window can be settled.
 */
export async function parkedApprovalsAsked(
  scope: ExecutorRunScope,
  asked: { turnId?: string; sessionId: string; includeDeclined?: boolean }
): Promise<PendingExecutorApproval[]> {
  const rows = await query<{
    run_key: string;
    state: string;
    execution_id: string | null;
    paused_call: string | null;
    paused_account_label: string | null;
    setup_service: string | null;
    source_session_id: string | null;
    setup_generation: number | null;
    setup_action: "add" | "update" | null;
    message: string | null;
    approval_expires_at: Date | null;
    started_at: Date;
    paused_preview: unknown;
  }>(
    `SELECT run_key,state,execution_id,paused_call,paused_account_label,setup_service,source_session_id,setup_generation,setup_action,message,approval_expires_at,started_at,paused_preview FROM executor_runs
     WHERE org_id = $1
       AND owner_key = $2
       AND (state = 'awaiting_approval' OR ($4 AND state='declined' AND execution_id IS NOT NULL))
       AND approval_session_id = $3
     ORDER BY started_at DESC`,
    [scope.orgId, scope.ownerKey, asked.sessionId, asked.includeDeclined === true]
  );
  const pending: PendingExecutorApproval[] = [];
  for (const row of rows) {
    const expiresAt = approvalExpiry(row);
    if (expiresAt <= Date.now()) {
      if (row.state === "declined" && row.execution_id !== null) {
        await completeExecutorDecline(scope, row.run_key, row.execution_id);
      } else {
        await expireExecutorApproval(scope, row.run_key);
      }
      continue;
    }
    if (row.execution_id === null) continue;
    pending.push({
      runKey: row.run_key,
      ...(row.state === "declined" ? { declined: true } : {}),
      executionId: row.execution_id,
      call: row.paused_call,
      ...(row.message ? { actionLabel: row.message } : {}),
      ...withPreview(row.paused_preview),
      setupService: row.setup_service,
      accountLabel: row.paused_account_label,
      setupSessionId: row.source_session_id,
      setupGeneration: row.setup_generation,
      setupAction: row.setup_action,
      expiresAt
    });
  }
  return pending;
}

/**
 * Whether the person answering this turn has just said no to this exact code.
 *
 * The run key ties a refusal to the step that asked, which answers a replay of
 * that step. A person saying no means more than that: sending the same code
 * again in the same breath would make a refusal something a caller can grind
 * past, so it is refused for the rest of the turn the no was given in.
 *
 * It is the turn and not merely the clock, because a later turn is a person
 * speaking again, and "yes, add it now" has to be able to mean that. Refusing
 * it because they once said no leaves them with a service they have asked for
 * twice and no way to allow it.
 */
export async function recentlyDeclined(scope: ExecutorRunScope, fingerprint: string, turnId: string, sessionId: string): Promise<boolean> {
  if (turnId === "" || sessionId === "") return false;
  const rows = await query<{ run_key: string }>(
    `SELECT run_key FROM executor_runs
     WHERE org_id = $1
       AND owner_key = $2
       AND code_fingerprint = $3
       AND state = 'declined'
       AND approval_turn_id = $4
       AND approval_session_id = $5
       AND settled_at > now() - ($6::bigint * interval '1 millisecond')
     LIMIT 1`,
    [scope.orgId, scope.ownerKey, fingerprint, turnId, sessionId, DECLINE_WINDOW_MS]
  );
  return rows.length > 0;
}

/** Keeps a live card bound until its native approval has been consumed. */
export async function noteApprovalAsk(
  scope: ExecutorRunScope,
  runKey: string,
  asked: { turnId: string; sessionId: string; callId?: string }
): Promise<number | null> {
  const renewedUntil = Date.now() + APPROVAL_WINDOW_MS;
  const rows = await query<{ approval_expires_at: Date | null; started_at: Date }>(
    `UPDATE executor_runs
     SET approval_turn_id = $4, approval_session_id = $5, approval_call_id = $6,
         approval_expires_at = CASE
           WHEN approval_turn_id IS NULL AND approval_session_id IS NULL
             THEN to_timestamp($7 / 1000.0)
           ELSE approval_expires_at
         END
     WHERE org_id = $1 AND owner_key = $2 AND run_key = $3 AND state = 'awaiting_approval'
       AND (approval_session_id IS NULL
         OR (approval_session_id = $5 AND (approval_call_id IS NOT DISTINCT FROM $6
           OR (approval_resume_settled_at IS NOT NULL AND approval_decision IS DISTINCT FROM 'decline'
             AND approval_cancelled_at IS NULL))))
     RETURNING approval_expires_at, started_at`,
    [scope.orgId, scope.ownerKey, runKey, asked.turnId, asked.sessionId, asked.callId ?? null, renewedUntil]
  );
  const row = rows[0];
  return row === undefined ? null : approvalExpiry(row);
}

/** Claims the one outbound resume across every replay row for this execution.
 * A crash is uncertain, so no alias may send the approval to Executor again. */
export async function claimExecutorApprovalResume(
  scope: ExecutorRunScope,
  runKey: string,
  executionId: string
): Promise<boolean> {
  return transaction(async client => {
    // Lock the execution before inspecting aliases. A separate statement gives
    // a waiting contender a fresh snapshot of the committed winner.
    const identity = JSON.stringify(["executor-approval-resume", scope.orgId, scope.ownerKey, executionId]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [identity]);
    const rows = await query<{ run_key: string }>(
      `UPDATE executor_runs SET state='in_flight'
       WHERE org_id=$1 AND owner_key=$2 AND execution_id=$4 AND state='awaiting_approval'
         AND EXISTS (SELECT 1 FROM executor_runs requested WHERE requested.org_id=$1 AND requested.owner_key=$2
           AND requested.run_key=$3 AND requested.execution_id=$4
           AND requested.state='awaiting_approval' AND requested.approval_expires_at > statement_timestamp()
           AND requested.source_session_id IS NOT DISTINCT FROM executor_runs.source_session_id)
         AND NOT EXISTS (SELECT 1 FROM executor_runs active WHERE active.org_id=$1 AND active.owner_key=$2
           AND active.execution_id=$4 AND active.state='in_flight'
           AND active.source_session_id IS NOT DISTINCT FROM executor_runs.source_session_id)
       RETURNING run_key`,
      [scope.orgId, scope.ownerKey, runKey, executionId]
    );
    return rows.some(row => row.run_key === runKey);
  });
}

/** Closes a run nothing will resume, so a later retry is not run either. */
export async function abandonExecutorRun(scope: ExecutorRunScope, runKey: string): Promise<void> {
  await query(
    `UPDATE executor_runs SET state = 'abandoned', execution_id = NULL, settled_at = now()
     WHERE org_id = $1 AND owner_key = $2 AND run_key = $3`,
    [scope.orgId, scope.ownerKey, runKey]
  );
}

/** Whether a pause was abandoned because the program it held could not be resumed. */
export async function executorRunAbandoned(scope: ExecutorRunScope, runKey: string): Promise<boolean> {
  const rows = await query<{ state: string }>(`SELECT state FROM executor_runs WHERE org_id=$1 AND owner_key=$2 AND run_key=$3`,
    [scope.orgId, scope.ownerKey, runKey]);
  return rows[0]?.state === "abandoned";
}

async function expireExecutorApproval(scope: ExecutorRunScope, runKey: string): Promise<void> {
  await query(`UPDATE executor_runs SET state=CASE WHEN fixed_operation IS NULL THEN 'abandoned' ELSE 'declined' END,
    execution_id=CASE WHEN fixed_operation IS NULL THEN NULL ELSE execution_id END, settled_at=now()
    WHERE org_id=$1 AND owner_key=$2 AND run_key=$3 AND state='awaiting_approval'
      AND COALESCE(approval_expires_at,started_at+($4::bigint * interval '1 millisecond'))<=clock_timestamp()`,
  [scope.orgId, scope.ownerKey, runKey, APPROVAL_WINDOW_MS]);
}

/** A paused run a person may be being asked about for one exact code fingerprint. */
export interface PendingExecutorApproval {
  /** The user already declined; only SDK settlement may be retried. */
  declined?: boolean;
  runKey: string;
  executionId: string;
  /** The call the pause is on, so a caller can be refused somebody else's. */
  call: string | null;
  /** Bounded server-generated display text, never raw provider arguments. */
  actionLabel?: string;
  /** The paused call's bounded argument display, for the approval card only. */
  preview?: ApprovalPreviewField[];
  /** The verified connection identity the paused call ran on, when it was recorded. */
  identity?: string;
  /** Digest of the paused call's full input, when it was recorded. */
  inputDigest?: string;
  /** Public connector label used only for an add-service approval card. */
  setupService: string | null;
  /** The account the paused call ran on, in the connector's own words. */
  accountLabel: string | null;
  /** Exact recovery row that owns a parked connector update. */
  setupSessionId: string | null;
  setupGeneration: number | null;
  setupAction: "add" | "update" | null;
  /** The durable instant after which this exact paused execution cannot resume. */
  expiresAt: number;
}

export async function pendingExecutorApprovals(
  scope: ExecutorRunScope,
  fingerprint: string
): Promise<PendingExecutorApproval[]> {
  return (await pendingExecutorApprovalsByFingerprint(scope, [fingerprint])).get(fingerprint) ?? [];
}

/** Pending approvals for several code fingerprints in one read, keyed by fingerprint. */
export async function pendingExecutorApprovalsByFingerprint(
  scope: ExecutorRunScope,
  fingerprints: readonly string[]
): Promise<Map<string, PendingExecutorApproval[]>> {
  const pending = new Map<string, PendingExecutorApproval[]>();
  if (fingerprints.length === 0) return pending;
  const rows = await query<{
    code_fingerprint: string;
    run_key: string;
    execution_id: string | null;
    paused_call: string | null;
    paused_account_label: string | null;
    setup_service: string | null;
    source_session_id: string | null;
    setup_generation: number | null;
    setup_action: "add" | "update" | null;
    message: string | null;
    started_at: Date;
    approval_expires_at: Date | null;
  }>(
    `SELECT code_fingerprint, run_key, execution_id, paused_call, paused_account_label, setup_service,source_session_id,setup_generation,setup_action,message,started_at,approval_expires_at FROM executor_runs
     WHERE org_id = $1 AND code_fingerprint = ANY($2::text[]) AND state = 'awaiting_approval'
       AND owner_key = $3
     ORDER BY started_at DESC, run_key DESC`,
    [scope.orgId, [...new Set(fingerprints)], scope.ownerKey]
  );
  for (const row of rows) {
    if (row.execution_id === null) continue;
    const expiresAt = approvalExpiry(row);
    if (expiresAt <= Date.now()) {
      await expireExecutorApproval(scope, row.run_key);
      continue;
    }
    const forFingerprint = pending.get(row.code_fingerprint) ?? [];
    pending.set(row.code_fingerprint, forFingerprint);
    forFingerprint.push({
      runKey: row.run_key,
      executionId: row.execution_id,
      call: row.paused_call,
      ...(row.message ? { actionLabel: row.message } : {}),
      setupService: row.setup_service,
      accountLabel: row.paused_account_label,
      setupSessionId: row.source_session_id,
      setupGeneration: row.setup_generation,
      setupAction: row.setup_action,
      expiresAt
    });
  }
  return pending;
}

/**
 * Unanswered setup pauses created by this exact chat turn.
 *
 * This is the narrow fallback for model code drift. It does not look across
 * users, chats, or turns, and callers use it only when exactly one setup pause
 * exists. The paused execution remains the operation eventually approved.
 */
export async function pendingExecutorApprovalsForTurn(
  scope: ExecutorRunScope,
  source: { turnId: string; sessionId: string }
): Promise<PendingExecutorApproval[]> {
  const rows = await query<{
    run_key: string;
    execution_id: string | null;
    paused_call: string | null;
    paused_account_label: string | null;
    setup_service: string | null;
    source_session_id: string | null;
    setup_generation: number | null;
    setup_action: "add" | "update" | null;
    message: string | null;
    started_at: Date;
    approval_expires_at: Date | null;
  }>(
    `SELECT run_key, execution_id, paused_call, paused_account_label, setup_service,source_session_id,setup_generation,setup_action,message,started_at,approval_expires_at
     FROM executor_runs
     WHERE org_id = $1 AND owner_key = $2 AND state = 'awaiting_approval'
       AND source_turn_id = $3 AND source_session_id = $4
       AND approval_call_id IS NULL
     ORDER BY started_at DESC, run_key DESC`,
    [scope.orgId, scope.ownerKey, source.turnId, source.sessionId]
  );
  const pending: PendingExecutorApproval[] = [];
  for (const row of rows) {
    if (row.execution_id === null) continue;
    const expiresAt = approvalExpiry(row);
    if (expiresAt <= Date.now()) {
      await expireExecutorApproval(scope, row.run_key);
      continue;
    }
    pending.push({
      runKey: row.run_key,
      executionId: row.execution_id,
      call: row.paused_call,
      ...(row.message ? { actionLabel: row.message } : {}),
      setupService: row.setup_service,
      accountLabel: row.paused_account_label,
      setupSessionId: row.source_session_id,
      setupGeneration: row.setup_generation,
      setupAction: row.setup_action,
      expiresAt
    });
  }
  return pending;
}

/** The paused execution belonging to one approved Eve card. */
export async function pendingExecutorApprovalForCall(
  scope: ExecutorRunScope,
  asked: { callId: string; sessionId: string }
): Promise<PendingExecutorApproval | null> {
  const rows = await query<{
    run_key: string;
    execution_id: string | null;
    paused_call: string | null;
    paused_account_label: string | null;
    setup_service: string | null;
    source_session_id: string | null;
    setup_generation: number | null;
    setup_action: "add" | "update" | null;
    message: string | null;
    started_at: Date;
    approval_expires_at: Date | null;
    paused_preview: unknown;
  }>(
    `SELECT run_key, execution_id, paused_call, paused_account_label, setup_service,source_session_id,setup_generation,setup_action,message,started_at,approval_expires_at,paused_preview
     FROM executor_runs
     WHERE org_id = $1 AND owner_key = $2 AND state = 'awaiting_approval'
       AND approval_session_id = $3 AND approval_call_id = $4
     ORDER BY started_at DESC, run_key DESC
     LIMIT 2`,
    [scope.orgId, scope.ownerKey, asked.sessionId, asked.callId]
  );
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (row === undefined || row.execution_id === null) return null;
  const expiresAt = approvalExpiry(row);
  if (expiresAt <= Date.now()) {
    await expireExecutorApproval(scope, row.run_key);
    return null;
  }
  return {
    runKey: row.run_key,
    executionId: row.execution_id,
    call: row.paused_call,
    ...(row.message ? { actionLabel: row.message } : {}),
    ...withPreview(row.paused_preview),
    setupService: row.setup_service,
    accountLabel: row.paused_account_label,
    setupSessionId: row.source_session_id,
    setupGeneration: row.setup_generation,
    setupAction: row.setup_action,
    expiresAt
  };
}

interface PendingApprovalRow {
  run_key: string;
  paused_identity?: string | null;
  paused_input_digest?: string | null;
  execution_id: string | null;
  paused_call: string | null;
  paused_account_label: string | null;
  setup_service: string | null;
  source_session_id: string | null;
  setup_generation: number | null;
  setup_action: "add" | "update" | null;
  message: string | null;
  started_at: Date;
  approval_expires_at: Date | null;
}

const PENDING_APPROVAL_COLUMNS = "run_key, execution_id, paused_call, paused_account_label, setup_service, source_session_id, setup_generation, setup_action, message, started_at, approval_expires_at, paused_identity, paused_input_digest";

/**
 * A live pause from one read row, or null when it has no execution or its
 * window closed. A closed pause is expired once, however many of the caller's
 * questions it answered.
 */
async function livePendingApproval(
  scope: ExecutorRunScope,
  row: PendingApprovalRow,
  expired: Set<string>
): Promise<PendingExecutorApproval | null> {
  if (row.execution_id === null) return null;
  const expiresAt = approvalExpiry(row);
  if (expiresAt <= Date.now()) {
    if (!expired.has(row.run_key)) {
      expired.add(row.run_key);
      await expireExecutorApproval(scope, row.run_key);
    }
    return null;
  }
  return {
    runKey: row.run_key,
    executionId: row.execution_id,
    call: row.paused_call,
    ...(row.message ? { actionLabel: row.message } : {}),
    ...(row.paused_identity ? { identity: row.paused_identity } : {}),
    ...(row.paused_input_digest ? { inputDigest: row.paused_input_digest } : {}),
    setupService: row.setup_service,
    accountLabel: row.paused_account_label,
    setupSessionId: row.source_session_id,
    setupGeneration: row.setup_generation,
    setupAction: row.setup_action,
    expiresAt
  };
}

/** What the ledger says about one call before it claims a run. */
export interface ExecutorRunPreflight {
  /** `pendingExecutorApprovalForCall` for the call. */
  cardPending: PendingExecutorApproval | null;
  /** `pendingExecutorApprovals` for the code fingerprint. */
  pendingForCode: PendingExecutorApproval[];
  /** `recentlyDeclined` for the fingerprint in this turn. */
  declinedRecently: boolean;
}

/**
 * The three checks every embedded run makes before it claims, from one
 * statement instead of three: the pause bound to this exact call, every pause
 * for the same code, and a decline of the same code in this turn. Each answer
 * keeps the rules of its separate read.
 */
export async function readExecutorRunPreflight(
  scope: ExecutorRunScope,
  input: { callId: string; sessionId: string; fingerprint: string; turnId: string }
): Promise<ExecutorRunPreflight> {
  const declineAsked = input.turnId !== "" && input.sessionId !== "";
  const rows = await query<PendingApprovalRow & {
    state: string;
    code_fingerprint: string;
    approval_session_id: string | null;
    approval_call_id: string | null;
  }>(
    `SELECT ${PENDING_APPROVAL_COLUMNS}, state, code_fingerprint, approval_session_id, approval_call_id
     FROM executor_runs
     WHERE org_id = $1 AND owner_key = $2 AND (
       (state = 'awaiting_approval' AND ((approval_session_id = $3 AND approval_call_id = $4) OR code_fingerprint = $5))
       OR ($6::boolean AND state = 'declined' AND code_fingerprint = $5 AND approval_turn_id = $7
         AND approval_session_id = $3 AND settled_at > now() - ($8::bigint * interval '1 millisecond'))
     )
     ORDER BY started_at DESC, run_key DESC`,
    [scope.orgId, scope.ownerKey, input.sessionId, input.callId, input.fingerprint, declineAsked, input.turnId, DECLINE_WINDOW_MS]
  );
  const expired = new Set<string>();
  const forCall = rows.filter((row) => row.state === "awaiting_approval"
    && row.approval_session_id === input.sessionId && row.approval_call_id === input.callId);
  const cardPending = forCall.length === 1 ? await livePendingApproval(scope, forCall[0]!, expired) : null;
  const pendingForCode: PendingExecutorApproval[] = [];
  for (const row of rows) {
    if (row.state !== "awaiting_approval" || row.code_fingerprint !== input.fingerprint) continue;
    const pending = await livePendingApproval(scope, row, expired);
    if (pending !== null) pendingForCode.push(pending);
  }
  // An expired fixed operation is now a decline the read above predates. A
  // retry under a new call id must meet that refusal, as the separate reads
  // did by expiring before checking for a decline.
  const declinedRecently = rows.some((row) => row.state === "declined")
    || (expired.size > 0 && await recentlyDeclined(scope, input.fingerprint, input.turnId, input.sessionId));
  return { cardPending, pendingForCode, declinedRecently };
}

/**
 * The replay read of a fixed operation, from one statement: the pause bound to
 * this exact call, and every stored run among the candidate keys.
 */
export async function readExecutorCallLedger(
  scope: ExecutorRunScope,
  asked: { callId: string; sessionId: string },
  runKeys: readonly string[]
): Promise<{
  pendingForCall: PendingExecutorApproval | null;
  claimFor: (runKey: string) => Promise<ExistingExecutorRunClaim | null>;
}> {
  const keys = [...new Set(runKeys)];
  const rows = await query<StoredExecutorRun & PendingApprovalRow & {
    approval_session_id: string | null;
    approval_call_id: string | null;
  }>(
    `SELECT ${STORED_RUN_COLUMNS}, run_key, paused_account_label, setup_service, source_session_id, setup_generation,
       setup_action, started_at, approval_expires_at, approval_session_id, approval_call_id
     FROM executor_runs
     WHERE org_id = $1 AND (run_key = ANY($2::text[])
       OR (owner_key = $3 AND state = 'awaiting_approval' AND approval_session_id = $4 AND approval_call_id = $5))
     ORDER BY started_at DESC, run_key DESC`,
    [scope.orgId, keys, scope.ownerKey, asked.sessionId, asked.callId]
  );
  const forCall = rows.filter((row) => row.owner_key === scope.ownerKey && row.state === "awaiting_approval"
    && row.approval_session_id === asked.sessionId && row.approval_call_id === asked.callId);
  const expired = new Set<string>();
  const pendingForCall = forCall.length === 1 ? await livePendingApproval(scope, forCall[0]!, expired) : null;
  // An expired pause is now a terminal row the read above predates. Replay
  // must answer that refusal rather than the stale pause, as the separate
  // reads did by expiring before reading the runs.
  if (expired.size > 0) return { pendingForCall, claimFor: await readExecutorRuns(scope, keys) };
  const wanted = new Set(keys);
  const byKey = new Map(rows.filter((row) => wanted.has(row.run_key)).map((row) => [row.run_key, row]));
  return {
    pendingForCall,
    claimFor: async (runKey) => {
      const existing = byKey.get(runKey);
      return existing === undefined ? null : claimFromStoredRun(scope, runKey, existing);
    }
  };
}

/** The newest paused run inside one verified caller's ownership boundary. */
export async function pendingExecutorApproval(
  scope: ExecutorRunScope,
  fingerprint: string
): Promise<PendingExecutorApproval | null> {
  return (await pendingExecutorApprovals(scope, fingerprint))[0] ?? null;
}

function storedLogs(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  return logs.filter((line): line is string => typeof line === "string");
}

/** A ledger row is old or corrupt unless it contains the same bounded public fields we write. */
function storedActivity(value: unknown): ExecutorRunActivity | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const integration = storedSlug(record.integration);
  const owner = record.owner === "org" || record.owner === "user" ? record.owner : undefined;
  const service = storedActivityText(record.service);
  const action = storedActivityText(record.action);
  if (service === undefined || action === undefined) return undefined;
  return { ...(integration === undefined ? {} : { integration }), ...(owner === undefined ? {} : { owner }), service, action };
}

function storedSlug(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value) ? value : undefined;
}

const MAX_ACTIVITIES = 16;
function normalizeActivities(values: readonly ExecutorRunActivity[]): ExecutorRunActivity[] {
  const out: ExecutorRunActivity[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const activity = storedActivity(value);
    if (activity === undefined) continue;
    if (activity.integration === undefined || activity.owner === undefined) continue;
    const key = `${activity.integration}\0${activity.owner}`;
    if (!seen.has(key)) { seen.add(key); out.push(activity); }
    if (out.length === MAX_ACTIVITIES) break;
  }
  return out;
}

function storedActivities(value: unknown, legacy: ExecutorRunActivity | undefined): ExecutorRunActivity[] {
  return normalizeActivities(Array.isArray(value) ? value : legacy ? [legacy] : []);
}

/** Confirmed activity and safe candidates awaiting a live catalog read for one archived turn. */
export async function executorActivityEvidenceForTurn(
  orgId: string,
  sessionId: string,
  turnId: string,
  runKeys?: readonly string[]
): Promise<{ activities: ExecutorRunActivity[]; candidates: ExecutorRunActivity[]; candidateRunKeys: string[]; speaker: string | null }> {
  const rows = await query<{
    run_key: string;
    activities: unknown;
    activity: unknown;
    activity_candidates: unknown;
    activity_candidates_extracted_at: Date | null;
    source_speaker: string | null;
  }>(
    `SELECT run_key, activities, activity, activity_candidates, activity_candidates_extracted_at, source_speaker FROM executor_runs
     WHERE org_id = $1 AND source_session_id = $2 AND source_turn_id = $3 AND state = 'completed'
       AND ($4::text[] IS NULL OR run_key = ANY($4::text[]))`,
    [orgId, sessionId, turnId, runKeys ?? null]
  );
  const speakers = [...new Set(rows.flatMap(row => storedSpeaker(row.source_speaker)))];
  return {
    activities: normalizeActivities(rows.flatMap(row => storedActivities(row.activities, storedActivity(row.activity)))),
    candidates: normalizeActivities(rows.flatMap(row => row.activity_candidates_extracted_at === null
      ? storedActivities(row.activity_candidates, undefined) : [])),
    candidateRunKeys: rows.filter(row => row.activity_candidates_extracted_at === null &&
      storedActivities(row.activity_candidates, undefined).length > 0).map(row => row.run_key).sort(),
    speaker: speakers.length === 1 ? speakers[0]! : null
  };
}

function storedSpeaker(value: string | null): string[] {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value) ? [value] : [];
}

/** Oldest eligible archived turns whose safe activity still needs catalog-confirmed extraction. */
export async function deferredExecutorActivityTurnsForSession(
  orgId: string,
  sessionId: string,
  excludingTurnId: string,
  limit = 4
): Promise<string[]> {
  const boundedLimit = Math.max(1, Math.min(16, Math.trunc(limit)));
  const rows = await query<{ source_turn_id: string }>(
    `SELECT r.source_turn_id FROM executor_runs r
     WHERE r.org_id = $1 AND r.source_session_id = $2 AND r.source_turn_id IS NOT NULL AND r.source_turn_id <> $3
       AND r.state = 'completed' AND r.activity_candidates_extracted_at IS NULL
       AND jsonb_typeof(r.activity_candidates) = 'array' AND jsonb_array_length(r.activity_candidates) > 0
       AND EXISTS (
         SELECT 1 FROM memory_extraction_runs m
         WHERE m.org_id = r.org_id AND m.session_id = r.source_session_id AND m.turn_id = r.source_turn_id
           AND m.retry_actor IS NOT NULL AND m.retry_attempts < $5
           AND (m.status IN ('written', 'skipped') OR (m.status = 'failed' AND m.retry_after <= now()))
       )
     GROUP BY r.source_turn_id ORDER BY min(r.settled_at) ASC NULLS FIRST LIMIT $4`,
    [orgId, sessionId, excludingTurnId, boundedLimit, MEMORY_EXTRACTION_MAX_ATTEMPTS]
  );
  return rows.map(row => row.source_turn_id);
}

/** Marks one archived turn's retained candidates handled only after extraction succeeds. */
export async function markExecutorActivityCandidatesExtracted(
  orgId: string,
  sessionId: string,
  turnId: string,
  runKeys?: readonly string[]
): Promise<void> {
  await query(
    `UPDATE executor_runs SET activity_candidates_extracted_at = now()
     WHERE org_id = $1 AND source_session_id = $2 AND source_turn_id = $3 AND state = 'completed'
       AND activity_candidates_extracted_at IS NULL AND ($4::text[] IS NULL OR run_key = ANY($4::text[]))`,
    [orgId, sessionId, turnId, runKeys ?? null]
  );
}

/** Trusted completed activity for exactly one archived turn. */
export async function executorActivitiesForTurn(orgId: string, sessionId: string, turnId: string): Promise<ExecutorRunActivity[]> {
  return (await executorActivityEvidenceForTurn(orgId, sessionId, turnId)).activities;
}

function storedActivityText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > 0 && text.length <= 80 && /^[A-Za-z0-9][A-Za-z0-9 .'-]*$/u.test(text) ? text : undefined;
}

/** Legacy rows fall back to their run start until the schema has been touched. */
function approvalExpiry(row: { approval_expires_at: Date | null; started_at: Date }): number {
  return row.approval_expires_at?.getTime() ?? row.started_at.getTime() + APPROVAL_WINDOW_MS;
}
