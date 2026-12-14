import { createHash, randomUUID } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import {
  CONNECTION_RECOVERY_LIMITS, connectionRecoveryAdvice, connectionFailureStreak,
  outcomeMayRetry, retryDelayMs, type ConnectionOutcome, type ConnectionRecoveryAdvice
} from "./connection-recovery-policy.ts";

/** Constructed from verified runtime identity, never from model arguments. */
export interface ConnectionRecoveryScope {
  orgId: string;
  memberId: string;
  sessionId: string;
}
export type ConnectionOperation = "connect" | "register" | "update" | "discover" | "browser";
interface BudgetRow { steps: number; active_ms: string; consecutive_failures: number; generation: number; source_turn?: string | null; last_turn?: string | null }
interface StepRow {
  generation: number; operation: ConnectionOperation; service: string; call_hash: string; fingerprint: string; evidence_hash: string;
  outcome: ConnectionOutcome | null; started_at: Date; finished_at: Date | null;
  auth_attempt_kind?: string | null;
}
export interface ConnectionStep {
  operation: ConnectionOperation;
  service: string;
  /** Runtime-selected route/account identity. This is hashed before storage. */
  route: string;
  /** Live catalog/config evidence, not a model's assertion of progress. */
  evidence: string;
  callId: string;
  knownAccounts?: string[];
  accountOwner?: "org" | "user";
  /** Runtime-validated route evidence, never a field in the model's tool input. */
  verifiedDiscovery?: boolean;
  /** Runtime-validated failed documentation check. Recording it finishes
   * discovery, so earlier setup failures must not keep it unrecorded. */
  failedCheck?: boolean;
}
export type ConnectionStepClaim =
  | { allowed: true; callHash: string; leaseToken: string; generation: number }
  | { allowed: false; recovery: ConnectionRecoveryAdvice; retryAfterMs?: number };

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const values = (scope: ConnectionRecoveryScope) => [scope.orgId, scope.memberId, scope.sessionId];
const where = "org_id=$1 AND member_id=$2 AND session_id=$3";

function validate(scope: ConnectionRecoveryScope): void {
  if (values(scope).some(value => !value || value.length > 512)) throw new Error("connection recovery identity is missing");
}

/** Claim and budget are atomic. No external work happens in this transaction. */
export async function claimConnectionStep(scope: ConnectionRecoveryScope, step: ConnectionStep): Promise<ConnectionStepClaim> {
  validate(scope);
  if (!step.callId || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(step.service)) throw new Error("invalid connection step");
  const callHash = digest(step.callId);
  const fingerprint = digest(`${step.operation}\0${step.route}`);
  const evidence = digest(step.evidence);
  const denied = (code: ConnectionRecoveryAdvice["code"], retryAfterMs?: number): ConnectionStepClaim => ({
    allowed: false, recovery: connectionRecoveryAdvice(code), ...(retryAfterMs === undefined ? {} : { retryAfterMs })
  });
  return transaction(async client => {
    await client.query(`INSERT INTO executor_connection_recovery (org_id,member_id,session_id)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, values(scope));
    const budget = (await client.query<BudgetRow>(`SELECT steps,active_ms,consecutive_failures,generation,source_turn,last_turn
      FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0]!;
    const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now.getTime();
    const steps = (await client.query<StepRow>(`SELECT generation,operation,service,call_hash,fingerprint,evidence_hash,outcome,started_at,finished_at,auth_attempt_kind
      FROM executor_connection_steps WHERE ${where} AND
      (generation=$4 OR outcome IS NULL OR outcome IN ('outcome_unknown','workspace_permission_denied','sign_in','needs_key','needs_oauth_app','approval_pending') OR call_hash=$5)
      ORDER BY started_at DESC,call_hash DESC`, [...values(scope), budget.generation, callHash])).rows;
    // A crash during a setup mutation is an unknown outcome, never permission
    // to run it again. Waiting for a person is outside the active-time budget.
    for (const pending of steps.filter(row => row.outcome === null)) {
      if (now - pending.started_at.getTime() < CONNECTION_RECOVERY_LIMITS.leaseMs) return denied("in_progress");
      await client.query(`UPDATE executor_connection_steps SET outcome='outcome_unknown',finished_at=clock_timestamp()
        WHERE ${where} AND call_hash=$4 AND outcome IS NULL`, [...values(scope), pending.call_hash]);
      pending.outcome = "outcome_unknown";
      const elapsed = Math.min(CONNECTION_RECOVERY_LIMITS.leaseMs, Math.max(0, now - pending.started_at.getTime()));
      budget.active_ms = String(Number(budget.active_ms) + elapsed);
      budget.consecutive_failures++;
      await client.query(`UPDATE executor_connection_recovery SET active_ms=$4,consecutive_failures=$5,updated_at=now()
        WHERE ${where}`, [...values(scope), budget.active_ms, budget.consecutive_failures]);
    }
    // Recompute from durable outcomes so sessions created under older outcome
    // classification recover without deleting history or resetting any budget.
    const failures = steps.filter(row => row.generation === budget.generation).reverse()
      .reduce((count, row) => row.outcome ? connectionFailureStreak(count, row.outcome) : count, 0);
    if (failures !== budget.consecutive_failures) {
      await client.query(`UPDATE executor_connection_recovery SET consecutive_failures=$4 WHERE ${where}`,
        [...values(scope), failures]);
      budget.consecutive_failures = failures;
    }
    const replay = steps.find(row => row.call_hash === callHash);
    if (replay) return denied(replay.outcome ?? "outcome_unknown");
    // Opening a website cannot duplicate a runtime-authored definition-only
    // registration. Keep that claim held, but allow the browser alternative.
    // Read-only discovery is safe for either kind of uncertain write; account
    // mutations and their website alternatives still require reconciliation.
    if (steps.some(row => row.outcome === "outcome_unknown"
      && !(step.operation === "discover" || step.operation === "browser" && row.operation === "register")
      && row.fingerprint === fingerprint)) return denied("outcome_unknown");
    // A denial belongs to the task that observed it. A later task must run its
    // live authorization checks rather than inherit an obsolete decision.
    if (steps.some(row => row.outcome === "workspace_permission_denied" && row.generation === budget.generation)) return denied("workspace_permission_denied");
    const same = steps.filter(row => row.fingerprint === fingerprint && row.evidence_hash === evidence &&
      !["superseded", "abandoned"].includes(row.outcome ?? "") &&
      (row.generation === budget.generation || ["sign_in", "needs_key", "needs_oauth_app", "approval_pending"].includes(row.outcome ?? "")));
    const previous = same[0];
    // A confirmed cancellation remains a terminal UI result, but a later
    // verified human turn may request another bounded sign-in. The callback
    // records its current turn boundary so cancellation cannot auto-retry.
    const humanSignInRetry = step.operation === "connect" && previous?.outcome === "authorization_incomplete"
      && previous.auth_attempt_kind === "oauth" && Boolean(budget.source_turn && budget.last_turn
        && budget.source_turn !== budget.last_turn);
    if (previous?.outcome) {
      if (!outcomeMayRetry(previous.outcome) && !humanSignInRetry) return denied(previous.outcome);
      const delay = retryDelayMs(same.length) - (now - (previous.finished_at ?? previous.started_at).getTime());
      if (delay > 0 && !humanSignInRetry) return denied(previous.outcome, delay);
    }
    const leaseToken = randomUUID();
    await client.query(`INSERT INTO executor_connection_steps
      (org_id,member_id,session_id,call_hash,operation,service,fingerprint,evidence_hash,lease_token,generation,known_accounts,account_owner,turn_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [...values(scope), callHash, step.operation, step.service, fingerprint, evidence, leaseToken, budget.generation, (step.knownAccounts ?? []).map(digest), step.accountOwner ?? null, budget.last_turn ?? null]);
    // A person-action card only lives while the model stops on it. Any fresh
    // setup claim proves the earlier cards were left behind, not parked on. An
    // OAuth-app wait is different: only verified key evidence supersedes it,
    // in reconcileConnectionDefinition, never a bare claim.
    await client.query(`UPDATE executor_connection_steps SET outcome='superseded',finished_at=clock_timestamp()
      WHERE ${where} AND generation=$4 AND operation='connect'
        AND outcome IN ('sign_in','needs_key')`,
    [...values(scope), budget.generation]);
    await client.query(`UPDATE executor_connection_recovery SET steps=steps+1,active=TRUE,
      source_turn=CASE WHEN $4 THEN last_turn ELSE source_turn END,updated_at=now() WHERE ${where}`,
    [...values(scope), humanSignInRetry]);
    return { allowed: true, callHash, leaseToken, generation: budget.generation };
  });
}

/** A verified permission decision is an observation, not new setup work. Save
 * it even when a retry budget, pending lease, or earlier failure refuses work.
 * Only trusted runtime authorization checks call this, never model arguments. */
export async function recordConnectionPermissionDenial(scope: ConnectionRecoveryScope,
  step: Pick<ConnectionStep, "operation" | "service" | "route" | "callId">): Promise<void> {
  validate(scope);
  if (!step.callId || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(step.service)) throw new Error("invalid connection denial");
  await transaction(async client => {
    await client.query(`INSERT INTO executor_connection_recovery (org_id,member_id,session_id)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, values(scope));
    const row = (await client.query<{ generation: number }>(`SELECT generation
      FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0]!;
    await client.query(`INSERT INTO executor_connection_steps
      (org_id,member_id,session_id,call_hash,operation,service,fingerprint,evidence_hash,lease_token,generation,outcome,finished_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'workspace_permission_denied',clock_timestamp())
      ON CONFLICT DO NOTHING`, [...values(scope), digest(`permission-denial\0${step.callId}`), step.operation, step.service,
      digest(`${step.operation}\0${step.route}`), digest("runtime:verified-permission-denial"), randomUUID(), row.generation]);
  });
}

/** Live inventory already proved the selected account exists, so the read-only
 * selection itself is the verification: save it even when claim admission
 * would refuse work. Only runtime inventory-confirmed paths may call this. */
export async function recordConnectionAccountSelection(scope: ConnectionRecoveryScope,
  step: Pick<ConnectionStep, "service" | "route" | "callId">): Promise<void> {
  validate(scope);
  if (!step.callId || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(step.service)) throw new Error("invalid connection selection");
  await transaction(async client => {
    await client.query(`INSERT INTO executor_connection_recovery (org_id,member_id,session_id)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, values(scope));
    const row = (await client.query<{ generation: number }>(`SELECT generation
      FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0]!;
    await client.query(`INSERT INTO executor_connection_steps
      (org_id,member_id,session_id,call_hash,operation,service,fingerprint,evidence_hash,lease_token,generation,outcome,finished_at)
      VALUES ($1,$2,$3,$4,'connect',$5,$6,$7,$8,$9,'account_saved',clock_timestamp())
      ON CONFLICT DO NOTHING`, [...values(scope), digest(`account-selection\0${step.callId}`), step.service,
      digest(`connect\0${step.route}`), digest("inventory:verified-saved-account"), randomUUID(), row.generation]);
  });
}

/** Executor already answered for the selected account and task tool, so the
 * read-only verification itself is the exercise the website gate asks for:
 * save it even when claim admission would refuse work. Only the live
 * tools_ready result may call this. */
export async function recordConnectionToolVerification(scope: ConnectionRecoveryScope,
  step: Pick<ConnectionStep, "service" | "route" | "callId">): Promise<void> {
  validate(scope);
  if (!step.callId || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(step.service)) throw new Error("invalid connection verification");
  await transaction(async client => {
    await client.query(`INSERT INTO executor_connection_recovery (org_id,member_id,session_id)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, values(scope));
    const row = (await client.query<{ generation: number }>(`SELECT generation
      FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0]!;
    await client.query(`INSERT INTO executor_connection_steps
      (org_id,member_id,session_id,call_hash,operation,service,fingerprint,evidence_hash,lease_token,generation,outcome,finished_at)
      VALUES ($1,$2,$3,$4,'connect',$5,$6,$7,$8,$9,'tools_ready',clock_timestamp())
      ON CONFLICT DO NOTHING`, [...values(scope), digest(`tool-verification\0${step.callId}`), step.service,
      digest(`connect\0${step.route}`), digest("executor:verified-tool"), randomUUID(), row.generation]);
  });
}

/** Claims the parked Executor resume and rotates its matching update lease in
 * one tenant transaction. A loser cannot invalidate the winner's lease, and a
 * validation failure leaves the parked run resumable. */
export async function claimApprovedConnectionUpdateResume(scope: ConnectionRecoveryScope, input: {
  callId: string;
  sameCode: boolean;
  generation: number | null;
  ownerKey: string;
  runKey: string;
  executionId: string;
}): Promise<ConnectionStepClaim | null> {
  validate(scope);
  return transaction(async client => {
    const budget = (await client.query<BudgetRow>(`SELECT steps,generation FROM executor_connection_recovery
      WHERE ${where} FOR UPDATE`, values(scope))).rows[0];
    const callHash = digest(input.callId);
    const step = input.generation === null ? undefined : (await client.query<StepRow>(`SELECT operation,outcome,generation
      FROM executor_connection_steps WHERE ${where} AND call_hash=$4 AND operation='update' AND generation=$5 FOR UPDATE`,
    [...values(scope), callHash, input.generation])).rows[0];
    if (step?.operation !== "update") return null;
    if (!input.sameCode || ![null, "approval_pending"].includes(step.outcome) || step.generation !== budget?.generation) return {
      allowed: false, recovery: connectionRecoveryAdvice("outcome_unknown")
    };
    const won = (await client.query(`UPDATE executor_runs SET state='in_flight'
      WHERE org_id=$1 AND owner_key=$2 AND run_key=$3 AND execution_id=$4
        AND state='awaiting_approval' AND approval_expires_at > now()
      RETURNING run_key`, [scope.orgId, input.ownerKey, input.runKey, input.executionId])).rows.length;
    if (!won) return { allowed: false, recovery: connectionRecoveryAdvice("in_progress") };
    const leaseToken = randomUUID();
    await client.query(`UPDATE executor_connection_steps SET outcome=NULL,finished_at=NULL,started_at=clock_timestamp(),lease_token=$5
      WHERE ${where} AND call_hash=$4 AND generation=$6`, [...values(scope), callHash, leaseToken, step.generation]);
    return { allowed: true, callHash, leaseToken, generation: step.generation };
  });
}

/** Only the winning lease may settle. A replay never adds time twice. */
export async function settleConnectionStep(scope: ConnectionRecoveryScope,
  claim: Extract<ConnectionStepClaim, { allowed: true }>, outcome: ConnectionOutcome,
  attempt?: { kind?: "key" | "oauth" | "github" | "oauth_app"; reference?: string; endpointHash?: string; definitionHash?: string }): Promise<void> {
  validate(scope);
  await transaction(async client => {
    const budget = (await client.query<{ consecutive_failures: number }>(
      `SELECT consecutive_failures FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0]!;
    // A pending sign-in can be offered in another chat after this member already
    // completed it there. Record it as saved, so this chat's card never reads as
    // an abandoned setup once its turn ends. The recovery row is already locked.
    let recorded = outcome;
    if (outcome === "sign_in" && attempt?.kind === "oauth" && attempt.reference !== undefined
      && (await client.query(`SELECT 1 FROM executor_connection_steps
        WHERE org_id=$1 AND member_id=$2 AND auth_attempt_kind='oauth' AND auth_attempt_ref=$3 AND outcome='account_saved' LIMIT 1`,
      [scope.orgId, scope.memberId, attempt.reference])).rows.length > 0) {
      recorded = "account_saved";
    }
    const settled = (await client.query<{ elapsed: string }>(`UPDATE executor_connection_steps
      SET outcome=$6,finished_at=clock_timestamp(),auth_attempt_kind=$7,auth_attempt_ref=$8,endpoint_hash=$9,definition_hash=$10
      WHERE ${where} AND call_hash=$4 AND lease_token=$5 AND outcome IS NULL
      RETURNING GREATEST(0,EXTRACT(EPOCH FROM (finished_at-started_at))*1000)::bigint AS elapsed`,
    [...values(scope), claim.callHash, claim.leaseToken, recorded, attempt?.kind ?? null, attempt?.reference ?? null, attempt?.endpointHash ?? null, attempt?.definitionHash ?? null])).rows[0];
    if (!settled) return;
    await client.query(`UPDATE executor_connection_recovery SET active_ms=active_ms+$4,
      consecutive_failures=$5,updated_at=now() WHERE ${where} AND generation=$6`,
    [...values(scope), settled.elapsed, connectionFailureStreak(budget.consecutive_failures, recorded), claim.generation]);
  });
}

/** Reconcile against the actual credential attempt, never elapsed setup time
 * alone. In-flight or uncertain provider writes cannot authorize a new attempt. */
export async function reconcileConnectionAuthentication(scope: ConnectionRecoveryScope, service: string, appRevision?: string): Promise<void> {
  validate(scope);
  // Older setup rows did not retain an attempt reference. Recover it only when
  // exactly one matching artifact was created during that step, never by taking
  // the most recent account or another member's pending form.
  for (const [kind, table, reference, outcome] of [
    ["key", "executor_key_connection_attempts", "attempt_id::text", "needs_key"],
    ["oauth", "executor_oauth_connection_states", "provider_state_hash", "sign_in"]
  ]) {
    await query(`UPDATE executor_connection_steps s SET auth_attempt_kind=$5,auth_attempt_ref=(
      SELECT ${reference} FROM ${table} a WHERE a.org_id=s.org_id AND a.clerk_user_id=s.member_id
        AND a.integration=s.service AND a.created_at BETWEEN s.started_at AND s.finished_at)
      WHERE ${where} AND service=$4 AND outcome=$6 AND auth_attempt_ref IS NULL AND (
        SELECT count(*) FROM ${table} a WHERE a.org_id=s.org_id AND a.clerk_user_id=s.member_id
          AND a.integration=s.service AND a.created_at BETWEEN s.started_at AND s.finished_at)=1`,
    [...values(scope), service, kind, outcome]);
  }
  await query(`UPDATE executor_connection_steps s SET outcome='setup_restart_ready'
    WHERE ${where} AND service=$4 AND operation='connect' AND (
      (outcome='needs_oauth_app' AND $5::text IS NOT NULL AND (auth_attempt_ref IS NULL OR auth_attempt_kind='oauth_app' AND auth_attempt_ref<>$5))
      OR
      (outcome='needs_key' AND auth_attempt_kind='key' AND EXISTS (
        SELECT 1 FROM executor_key_connection_attempts a WHERE a.org_id=s.org_id AND a.clerk_user_id=s.member_id
          AND a.integration=s.service AND a.attempt_id::text=s.auth_attempt_ref
          AND a.expires_at<=now() AND a.status='pending'))
      OR (outcome='sign_in' AND auth_attempt_kind='oauth' AND EXISTS (
        SELECT 1 FROM executor_oauth_connection_states a WHERE a.org_id=s.org_id AND a.clerk_user_id=s.member_id
          AND a.integration=s.service AND a.provider_state_hash=s.auth_attempt_ref AND a.expires_at<=now() AND NOT a.completion_started))
      OR (outcome='sign_in' AND auth_attempt_kind='github' AND EXISTS (
        SELECT 1 FROM github_connection_states a WHERE a.org_id=s.org_id AND a.clerk_user_id=s.member_id
          AND a.state_hash=s.auth_attempt_ref AND a.expires_at<=now()))
    )`, [...values(scope), service, appRevision ?? null]);
}

/** Settle only the exact provider state owned by this verified member. A
 * terminal callback never deletes the attempt or changes an uncertain write. */
export async function settleConnectionAuthenticationFailure(
  orgId: string,
  memberId: string,
  reference: string,
  kind: "oauth" | "github",
  outcome: Extract<ConnectionOutcome, "authorization_incomplete" | "authentication_rejected" | "provider_configuration_invalid" | "request_rejected">
): Promise<{ service: string } | null> {
  if (!orgId || !memberId || !/^[a-f0-9]{64}$/u.test(reference)) return null;
  return transaction(async client => {
    const step = (await client.query<{ session_id: string; generation: number; service: string; outcome: ConnectionOutcome; consecutive_failures: number }>(
      `SELECT step.session_id,step.generation,step.service,step.outcome,recovery.consecutive_failures
        FROM executor_connection_steps step JOIN executor_connection_recovery recovery
          USING (org_id,member_id,session_id)
       WHERE step.org_id=$1 AND step.member_id=$2 AND step.auth_attempt_kind=$3 AND step.auth_attempt_ref=$4
         AND step.outcome IN ('sign_in','authorization_incomplete','authentication_rejected','provider_configuration_invalid','request_rejected')
       ORDER BY step.started_at DESC LIMIT 1 FOR UPDATE OF step,recovery`,
      [orgId, memberId, kind, reference]
    )).rows[0];
    if (!step) return null;
    if (step.outcome === "sign_in") {
      await client.query(`UPDATE executor_connection_steps SET outcome=$6,finished_at=clock_timestamp()
        WHERE org_id=$1 AND member_id=$2 AND session_id=$3 AND generation=$4
          AND auth_attempt_kind=$5 AND auth_attempt_ref=$7 AND outcome='sign_in'`,
      [orgId, memberId, step.session_id, step.generation, kind, outcome, reference]);
      await client.query(`UPDATE executor_connection_recovery SET consecutive_failures=$4,
        source_turn=CASE WHEN $6='authorization_incomplete' THEN last_turn ELSE source_turn END,updated_at=now()
        WHERE org_id=$1 AND member_id=$2 AND session_id=$3 AND generation=$5`,
      [orgId, memberId, step.session_id, connectionFailureStreak(step.consecutive_failures, outcome), step.generation, outcome]);
    }
    return { service: step.service };
  });
}

/** Settle the sign-in a verified member just completed. Every chat step that
 * offered this exact provider attempt (a pending sign-in can be reused across
 * this member's chats) records the saved account, so none of them reads as an
 * abandoned setup, whether or not the turn that showed it is still running. A
 * superseded step stays dead. Recovery rows are locked before steps, the same
 * order claimConnectionStep uses. */
export async function settleConnectionAuthenticationSuccess(
  orgId: string,
  memberId: string,
  reference: string
): Promise<{ service: string } | null> {
  if (!orgId || !memberId || !/^[a-f0-9]{64}$/u.test(reference)) return null;
  return transaction(async client => {
    const sessions = (await client.query<{ session_id: string }>(
      `SELECT DISTINCT session_id FROM executor_connection_steps
        WHERE org_id=$1 AND member_id=$2 AND auth_attempt_kind='oauth' AND auth_attempt_ref=$3
          AND outcome IN ('sign_in','abandoned')`,
      [orgId, memberId, reference]
    )).rows.map(row => row.session_id);
    if (sessions.length === 0) return null;
    await client.query(`SELECT 1 FROM executor_connection_recovery
      WHERE org_id=$1 AND member_id=$2 AND session_id=ANY($3::text[]) ORDER BY session_id FOR UPDATE`,
    [orgId, memberId, sessions]);
    // A turn that ended without waiting marks its card abandoned, yet the
    // person can still finish that exact sign-in. Only steps in the locked
    // chats are touched, so no step is updated without its recovery row held.
    const settled = (await client.query<{ session_id: string; generation: number; service: string }>(
      `UPDATE executor_connection_steps SET outcome='account_saved',finished_at=clock_timestamp()
        WHERE org_id=$1 AND member_id=$2 AND auth_attempt_kind='oauth' AND auth_attempt_ref=$3
          AND outcome IN ('sign_in','abandoned') AND session_id=ANY($4::text[])
        RETURNING session_id,generation,service`,
      [orgId, memberId, reference, sessions]
    )).rows;
    if (settled.length === 0) return null;
    await client.query(`UPDATE executor_connection_recovery r SET consecutive_failures=0,updated_at=now()
      FROM unnest($3::text[],$4::int[]) AS s(session_id,generation)
      WHERE r.org_id=$1 AND r.member_id=$2 AND r.session_id=s.session_id AND r.generation=s.generation`,
    [orgId, memberId, settled.map(row => row.session_id), settled.map(row => row.generation)]);
    return { service: settled[0]!.service };
  });
}

/** Called after Executor confirms OAuth cancellation, with verified identity. */
export async function reconcileCancelledConnectionAuthentication(orgId: string, memberId: string, reference: string): Promise<void> {
  await settleConnectionAuthenticationFailure(orgId, memberId, reference, "oauth", "authorization_incomplete");
}

/** Called only after runtime inventory proves the account exists. */
export async function reconcileConnectionAccount(scope: ConnectionRecoveryScope, service: string, accountId: string): Promise<void> {
  validate(scope);
  await query(`UPDATE executor_connection_steps SET outcome='account_saved',finished_at=COALESCE(finished_at,now())
    WHERE ${where} AND service=$4 AND operation='connect' AND outcome IS NOT NULL
      AND outcome NOT IN ('workspace_permission_denied','account_saved')
      AND NOT ($5 = ANY(known_accounts)) AND (account_owner IS NULL OR account_owner=$6)`,
    [...values(scope), service, digest(accountId), accountId.split(".")[0]]);
}

export async function connectionRecoveryStatus(scope: ConnectionRecoveryScope) {
  validate(scope);
  const [budget] = await query<BudgetRow>(`SELECT steps,active_ms,consecutive_failures,generation
    FROM executor_connection_recovery WHERE ${where}`, values(scope));
  const steps = await query<{ service: string; operation: ConnectionOperation; outcome: ConnectionOutcome | null }>(
    `SELECT service,operation,outcome FROM executor_connection_steps WHERE ${where} AND generation=$4 ORDER BY started_at`, [...values(scope), budget?.generation ?? 0]);
  return {
    activeMs: Number(budget?.active_ms ?? 0),
    limits: CONNECTION_RECOVERY_LIMITS,
    attempts: steps.map(step => ({ ...step, recovery: connectionRecoveryAdvice(step.outcome ?? "in_progress") }))
  };
}

/** A browser handoff never creates a new session or borrows another member's VM. */
export async function pauseConnectionBrowser(scope: ConnectionRecoveryScope, service: string, turnId: string): Promise<boolean> {
  validate(scope);
  if (!turnId) return false;
  const rows = await query(`UPDATE executor_connection_recovery AS recovery SET browser_service=$4,browser_wait_turn=$5,updated_at=now()
    WHERE ${where} AND EXISTS (SELECT 1 FROM executor_connection_steps
      WHERE ${where} AND generation=recovery.generation AND service=$4 AND outcome='browser_handoff') RETURNING session_id`, [...values(scope), service, turnId]);
  return rows.length === 1;
}

/** Only a later human continuation may release the sign-in pause. The model
 * cannot supply this boolean; Browser derives it from the actual user message. */
export async function connectionBrowserGate(scope: ConnectionRecoveryScope, turnId: string, humanContinuation: boolean): Promise<boolean> {
  validate(scope);
  // Every computer and browser call passes here; without a sign-in wait there
  // is nothing to clear, so a plain read answers without the locked transaction.
  const [waiting] = await query<{ browser_wait_turn: string | null }>(
    `SELECT browser_wait_turn FROM executor_connection_recovery WHERE ${where}`, values(scope));
  if (!waiting?.browser_wait_turn) return true;
  return transaction(async client => {
    const row = (await client.query<{ browser_wait_turn: string | null }>(
      `SELECT browser_wait_turn FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0];
    if (!row?.browser_wait_turn) return true;
    if (!humanContinuation || !turnId || turnId === row.browser_wait_turn) return false;
    await client.query(`UPDATE executor_connection_recovery SET browser_wait_turn=NULL,updated_at=now() WHERE ${where}`, values(scope));
    return true;
  });
}

/** Called by both UI tools before touching the computer. Human intent comes
 * from the dynamic tool's actual messages, never a model-supplied argument. */
export async function connectionBrowserRouteGate(scope: ConnectionRecoveryScope, intent: {
  connectionRequested?: boolean; websiteRequested?: boolean;
} = {}): Promise<{ allowed: boolean; reason?: string }> {
  validate(scope);
  const [state] = await query<{ active: boolean; generation: number }>(
    `SELECT active,generation FROM executor_connection_recovery WHERE ${where}`, values(scope));
  if (!state?.active && !intent.connectionRequested && !intent.websiteRequested) return { allowed: true };
  const steps = await query<{ service: string; operation: ConnectionOperation; outcome: ConnectionOutcome | null; generation: number }>(
    `SELECT service,operation,outcome,generation FROM executor_connection_steps WHERE ${where}
      ORDER BY started_at DESC,call_hash DESC`, values(scope));
  const service = steps.find(step => step.generation === state?.generation)?.service;
  const relevant = steps.filter(step => step.generation === state?.generation || step.service === service);
  if (steps.some(step => step.generation === state?.generation && step.outcome === "workspace_permission_denied")) return {
    allowed: false, reason: "Website access cannot bypass the recorded workspace permission denial." };
  if (relevant.some(step => (step.outcome === "outcome_unknown" || step.outcome === null)
    && step.operation !== "register" && step.operation !== "discover")) return {
    allowed: false, reason: "Reconcile the unresolved account operation before using another route." };
  return { allowed: true };
}

/** Eve's step identity and actual user text govern private sign-in ownership. */
interface ConnectionModelStepInput {
  stepId: string; turnId: string; continuation?: boolean; cancelBrowser?: boolean;
}
export interface ConnectionModelStepGate {
  stop: boolean; browserPaused?: boolean; reason?: string; activeService?: string;
}
export function observeConnectionModelStep(scope: ConnectionRecoveryScope,
  input: ConnectionModelStepInput & { continuation: boolean }): Promise<ConnectionModelStepGate>;
export function observeConnectionModelStep(scope: ConnectionRecoveryScope,
  input: ConnectionModelStepInput): Promise<ConnectionModelStepGate | { intentRequired: true }>;
export async function observeConnectionModelStep(scope: ConnectionRecoveryScope,
  input: ConnectionModelStepInput): Promise<ConnectionModelStepGate | { intentRequired: true }> {
  validate(scope);
  // This runs on every model step of every member session, and almost every
  // session has no recovery row, or one already marked for this turn with no
  // sign-in waiting. A plain read settles those cases with nothing to write;
  // the locked transaction below only runs when a write may be needed.
  const [current] = await query<{ source_turn: string | null; last_turn: string | null; browser_wait_turn: string | null }>(
    `SELECT source_turn,last_turn,browser_wait_turn FROM executor_connection_recovery WHERE ${where}`, values(scope));
  if (!current) return { stop: false };
  if (!current.browser_wait_turn && (current.source_turn || !input.turnId) && (!input.turnId || current.last_turn === input.turnId)) {
    return { stop: false };
  }
  return transaction(async client => {
    const row = (await client.query<BudgetRow & { active: boolean; task_service: string | null; source_turn: string | null; last_turn: string | null; model_steps: number; browser_wait_turn: string | null }>(
      `SELECT * FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0];
    if (!row) return { stop: false };
    // Only private sign-in needs human continuation classification. Ordinary
    // setup work must not add a classifier call to each model step.
    if (input.continuation === undefined && row.browser_wait_turn) return { intentRequired: true };
    let browserPaused = false;
    if (!row.source_turn && input.turnId) {
      await client.query(`UPDATE executor_connection_recovery SET source_turn=$4 WHERE ${where}`, [...values(scope), input.turnId]);
    }
    if (input.turnId && row.last_turn !== input.turnId) {
      // A later request can leave the old setup task. Explicit connection tools
      // reactivate its durable execution facts when needed.
      const unrelatedTurn = row.source_turn && row.source_turn !== input.turnId && !input.continuation;
      await client.query(`UPDATE executor_connection_recovery SET last_turn=$4,active=CASE WHEN $5 THEN FALSE ELSE active END
        WHERE ${where}`, [...values(scope), input.turnId, Boolean(unrelatedTurn)]);
      if (unrelatedTurn) row.active = false;
    }
    if (row.browser_wait_turn) {
      if (input.cancelBrowser && input.turnId && input.turnId !== row.browser_wait_turn) {
        await client.query(`UPDATE executor_connection_recovery SET browser_wait_turn=NULL,browser_service=NULL,active=FALSE,updated_at=now() WHERE ${where}`, values(scope));
        return { stop: false };
      }
      if (!input.continuation || !input.turnId || input.turnId === row.browser_wait_turn) {
        browserPaused = true;
      } else {
        await client.query(`UPDATE executor_connection_recovery SET browser_wait_turn=NULL WHERE ${where}`, values(scope));
      }
    }
    return { stop: false, ...(browserPaused ? { browserPaused: true } : {}) };
  });
}

export async function completeConnectionRecovery(scope: ConnectionRecoveryScope, service?: string): Promise<void> {
  await query(`UPDATE executor_connection_recovery SET active=FALSE,completed=TRUE,updated_at=now()
    WHERE ${where} AND ($4::text IS NULL OR task_service IS NULL OR task_service=$4
      OR EXISTS (SELECT 1 FROM executor_connection_steps step
        WHERE step.org_id=executor_connection_recovery.org_id AND step.member_id=executor_connection_recovery.member_id
          AND step.session_id=executor_connection_recovery.session_id AND step.generation=executor_connection_recovery.generation
          AND step.operation='register' AND step.outcome='definition_ready' AND step.canonical_service=$4))`, [...values(scope), service ?? null]);
}

/** A runtime-owned read-back may settle a parked/uncertain registration. */
export async function reconcileConnectionDefinition(scope: ConnectionRecoveryScope, endpoint: string, canonicalService?: unknown, authentication?: unknown): Promise<void> {
  const canonical = typeof canonicalService === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(canonicalService) ? canonicalService : null;
  const fingerprint = digest(`register\0${endpoint.replace(/\/$/u, "")}`);
  await query(`UPDATE executor_connection_steps SET outcome='definition_ready',finished_at=COALESCE(finished_at,now()),
      canonical_service=COALESCE($5,canonical_service),
      verified_authentication=COALESCE($6,verified_authentication),
      verified_authentication_at=CASE WHEN $6='api_key' THEN now() ELSE verified_authentication_at END
    WHERE ${where} AND fingerprint=$4 AND operation='register' AND outcome IN ('outcome_unknown','approval_pending','definition_ready')
      AND generation=(SELECT generation FROM executor_connection_recovery WHERE ${where})`,
    [...values(scope), fingerprint, canonical, authentication === "api_key" ? authentication : null]);
}

export async function openConnectionRecovery(scope: ConnectionRecoveryScope, turnId: string, service?: string,
  requestedProtocol?: "api" | "default"): Promise<void> {
  validate(scope);
  if (service !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(service)) throw new Error("invalid connection service");
  await transaction(async client => {
    await client.query(`INSERT INTO executor_connection_recovery (org_id,member_id,session_id,source_turn,task_service)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [...values(scope), turnId || null, service ?? null]);
    const row = (await client.query<{ source_turn: string | null; task_service: string | null; completed: boolean }>(
      `SELECT source_turn,task_service,completed FROM executor_connection_recovery WHERE ${where} FOR UPDATE`, values(scope))).rows[0]!;
    // Backfill the target from actual setup history, never from user phrasing.
    const priorService = row.task_service ?? (await client.query<{ service: string }>(
      `SELECT service FROM executor_connection_steps WHERE ${where} AND operation='connect' ORDER BY started_at DESC LIMIT 1`, values(scope))).rows[0]?.service;
    // A protocol suffix selects a route within the same unfinished task.
    // Compare it before deciding to reset the generation and its evidence.
    const sameProvider = !priorService || service?.replace(/-api$/u, "") === priorService.replace(/-api$/u, "");
    const permissionRetry = service && turnId && row.source_turn && row.source_turn !== turnId
      ? (await client.query(`SELECT 1 FROM executor_connection_steps step
          JOIN executor_connection_recovery recovery USING (org_id,member_id,session_id,generation)
          WHERE step.org_id=$1 AND step.member_id=$2 AND step.session_id=$3
            AND step.outcome='workspace_permission_denied' LIMIT 1`, values(scope))).rows.length > 0 : false;
    const newTask = Boolean(service && turnId && row.source_turn && row.source_turn !== turnId
      && (row.completed || !sameProvider || permissionRetry));
    if (newTask) {
      await client.query(`UPDATE executor_connection_recovery SET generation=generation+1,steps=0,active_ms=0,
        consecutive_failures=0,model_steps=0,active=TRUE,completed=FALSE,source_turn=$4,last_turn=$4,task_service=$5,
        requested_protocol=$6,updated_at=now()
        WHERE ${where}`, [...values(scope), turnId, service, requestedProtocol ?? null]);
    } else {
      // An unrelated service in this turn cannot change the active task's route.
      await client.query(`UPDATE executor_connection_recovery SET active=TRUE,last_turn=$4,
        task_service=COALESCE(task_service,$5),
        requested_protocol=COALESCE($6::text,requested_protocol),updated_at=now() WHERE ${where}`,
      [...values(scope), turnId || null, priorService ?? service ?? null, sameProvider ? requestedProtocol ?? null : null]);
    }
  });
}

/** Cross-session ownership for a new catalog endpoint. Existing definitions are
 * read and reused before this claim. No timeout can authorize a duplicate add. */
export async function claimDefinitionEndpoint(orgId: string, endpoint: string, claimId: string, bindingId = "legacy"): Promise<boolean> {
  if (!orgId || !claimId) throw new Error("registration identity missing");
  // Older runtimes retained claims even when catalog ambiguity stopped the
  // authored program before add. Reclaim only with both the trusted registration
  // step and its completed run result as proof. Arbitrary model-written run
  // results, unknown writes, timeouts, and pending approvals are not proof.
  const rows = await query(`INSERT INTO executor_definition_claims (org_id,endpoint_hash,claim_hash)
    VALUES ($1,$2,$3) ON CONFLICT (org_id,endpoint_hash) DO UPDATE
    SET claim_hash=EXCLUDED.claim_hash,created_at=now()
    WHERE EXISTS (
      SELECT 1 FROM executor_connection_steps s JOIN executor_runs r ON r.org_id=s.org_id
        AND r.run_key ~ ':[0-9a-f]{32}$'
        AND encode(sha256(convert_to(left(r.run_key,-33),'UTF8')),'hex')=s.call_hash
      WHERE s.org_id=executor_definition_claims.org_id
        AND s.call_hash=executor_definition_claims.claim_hash
        AND s.operation='register' AND s.outcome IN ('conflict','catalog_ambiguous') AND s.finished_at IS NOT NULL
        AND r.state='completed' AND r.result->>'status'='catalog_ambiguous'
    ) RETURNING endpoint_hash`,
  [orgId, digest(`${bindingId}\0${new URL(endpoint).href.replace(/\/$/u, "")}`), digest(claimId)]);
  return rows.length === 1;
}

/** Used only after Executor confirms that registration was never attempted. */
export async function releaseDefinitionEndpoint(orgId: string, endpoint: string, bindingId: string, claimId: string): Promise<void> {
  await query(`DELETE FROM executor_definition_claims WHERE org_id=$1 AND endpoint_hash=$2 AND claim_hash=$3`,
    [orgId, digest(`${bindingId}\0${new URL(endpoint).href.replace(/\/$/u, "")}`), digest(claimId)]);
}

export type DefinitionUpdateClaim =
  | { state: "fresh" }
  | { state: "completed"; targetRevision: string | null }
  | { state: "reconcile" }
  | { state: "conflict" };

/** Serializes one exact OpenAPI target across every session in a workspace.
 * The target hash names the submitted source while the digest is Executor's
 * authoritative preview of the resolved document. Neither contains spec text. */
export async function claimDefinitionUpdate(input: {
  scope: ConnectionRecoveryScope;
  bindingId: string;
  canonicalService: string;
  targetHash: string;
  targetDigest: string;
  callId: string;
}): Promise<DefinitionUpdateClaim> {
  validate(input.scope);
  if (!input.bindingId || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(input.canonicalService)
    || !/^[a-f0-9]{64}$/u.test(input.targetHash) || !/^[a-f0-9]{64}$/u.test(input.targetDigest)
    || !input.callId) {
    throw new Error("definition update identity is invalid");
  }
  return transaction(async client => {
    const identity = JSON.stringify([input.scope.orgId, input.bindingId, input.canonicalService]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [identity]);
    const recovery = (await client.query<{ generation: number }>(`SELECT generation FROM executor_connection_recovery
      WHERE org_id=$1 AND member_id=$2 AND session_id=$3`, values(input.scope))).rows[0];
    if (!recovery) throw new Error("definition update recovery is missing");
    const rows = (await client.query<{ target_hash: string; target_digest: string; state: string; target_revision: string | null }>(
      `SELECT target_hash,target_digest,state,target_revision FROM executor_definition_updates
       WHERE org_id=$1 AND executor_binding=$2 AND canonical_service=$3
       ORDER BY updated_at DESC,target_hash DESC FOR UPDATE`,
      [input.scope.orgId, input.bindingId, input.canonicalService]
    )).rows;
    const exact = rows.find(item => item.target_hash === input.targetHash);
    if (exact) {
      if (exact.target_digest !== input.targetDigest) return { state: "conflict" };
      if (exact.state === "completed") return { state: "completed", targetRevision: exact.target_revision };
      if (["applying", "outcome_unknown"].includes(exact.state)) return { state: "reconcile" };
      return { state: "conflict" };
    }
    if (rows.some(item => ["applying", "outcome_unknown"].includes(item.state))) return { state: "conflict" };
    await client.query(`INSERT INTO executor_definition_updates
      (org_id,executor_binding,canonical_service,target_hash,target_digest,call_hash,member_id,session_id,generation,state)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'applying')`,
    [input.scope.orgId, input.bindingId, input.canonicalService, input.targetHash, input.targetDigest,
      digest(input.callId), input.scope.memberId, input.scope.sessionId, recovery.generation]);
    return { state: "fresh" };
  });
}

/** Only the call that won the workspace claim may settle it. */
export async function settleDefinitionUpdate(input: {
  orgId: string;
  bindingId: string;
  canonicalService: string;
  targetHash: string;
  callId: string;
  state: "completed" | "outcome_unknown" | "rejected" | "definition_missing";
  targetRevision?: string;
}): Promise<void> {
  await query(`UPDATE executor_definition_updates SET state=$6,target_revision=$7,updated_at=now()
    WHERE org_id=$1 AND executor_binding=$2 AND canonical_service=$3 AND target_hash=$4
      AND call_hash=$5 AND state='applying'`,
  [input.orgId, input.bindingId, input.canonicalService, input.targetHash, digest(input.callId), input.state,
    input.targetRevision ?? null]);
}

/** An authoritative Executor read-back may close the exact target even when a
 * different process or call owns the attempt. Hash and digest together prevent
 * a later target from being settled by stale catalog state. The ledger's saved
 * call identity also closes its original session step, so that step cannot
 * keep blocking subsequent targets after the workspace write is reconciled. */
export async function reconcileDefinitionUpdate(input: {
  orgId: string;
  bindingId: string;
  canonicalService: string;
  targetHash: string;
  targetDigest: string;
  targetRevision: string;
}): Promise<boolean> {
  const rows = await query<{ target_hash: string }>(`WITH reconciled AS (
      UPDATE executor_definition_updates SET state='completed',target_revision=$6,updated_at=now()
      WHERE org_id=$1 AND executor_binding=$2 AND canonical_service=$3 AND target_hash=$4
        AND target_digest=$5 AND state IN ('applying','outcome_unknown','completed')
      RETURNING org_id,member_id,session_id,generation,call_hash,canonical_service,target_hash
    ), reconciled_steps AS (
      UPDATE executor_connection_steps step SET outcome='definition_ready',
        finished_at=COALESCE(step.finished_at,now()),canonical_service=target.canonical_service
      FROM reconciled target
      WHERE step.org_id=target.org_id AND step.member_id=target.member_id AND step.session_id=target.session_id
        AND step.generation=target.generation AND step.call_hash=target.call_hash
        AND step.operation='update' AND step.outcome IN ('outcome_unknown','approval_pending')
    ) SELECT target_hash FROM reconciled`,
  [input.orgId, input.bindingId, input.canonicalService, input.targetHash, input.targetDigest, input.targetRevision]);
  return rows.length === 1;
}

/** Legacy digest-only claims have no revision identity. Hold the same connector
 * lock as claim creation while obtaining fresh Executor proof, so a newer
 * legacy claim cannot be settled using a read taken before it existed. */
export async function reconcileLegacyDefinitionUpdate(
  input: Parameters<typeof reconcileDefinitionUpdate>[0],
  verifyCurrent: () => Promise<boolean>
): Promise<boolean> {
  return transaction(async client => {
    const identity = JSON.stringify([input.orgId, input.bindingId, input.canonicalService]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [identity]);
    const existing = await client.query(`SELECT 1 FROM executor_definition_updates
      WHERE org_id=$1 AND executor_binding=$2 AND canonical_service=$3 AND target_hash=$4
        AND target_digest=$5 AND state IN ('applying','outcome_unknown','completed')`,
    [input.orgId, input.bindingId, input.canonicalService, input.targetHash, input.targetDigest]);
    if (!existing.rows.length) return true;
    if (!await verifyCurrent()) return false;
    return reconcileDefinitionUpdate(input);
  });
}

/** Finishing independent work leaves pending person actions usable. Only an
 * explicit cancellation abandons them; newer setup claims supersede old ones. */
export async function endConnectionTurn(input: {
  orgId: string; sessionId: string; turnId: string; cancelled: boolean;
}): Promise<void> {
  if (!input.orgId || !input.sessionId || !input.turnId
    || [input.orgId, input.sessionId, input.turnId].some(value => value.length > 512)) return;
  // Runs at every turn end. The two markings are independent and idempotent,
  // so they need no transaction, and only a cancelled turn abandons steps.
  await query(`UPDATE executor_connection_steps SET turn_ended=TRUE
    WHERE org_id=$1 AND session_id=$2 AND turn_id=$3 AND NOT turn_ended`,
  [input.orgId, input.sessionId, input.turnId]);
  if (!input.cancelled) return;
  await query(`UPDATE executor_connection_steps step SET outcome='abandoned',finished_at=clock_timestamp()
    FROM executor_connection_recovery recovery
    WHERE step.org_id=$1 AND step.session_id=$2 AND step.turn_id=$3
      AND recovery.org_id=step.org_id AND recovery.member_id=step.member_id
      AND recovery.session_id=step.session_id AND recovery.generation=step.generation
      AND step.operation='connect' AND step.outcome IN ('sign_in','needs_key')`,
  [input.orgId, input.sessionId, input.turnId]);
}

function livePersonAction(row: {
  generation: number; turn_id: string | null; current_generation: number;
}): boolean {
  // A pending person action outlives model activity in this chat. Its outcome
  // and generation record explicit cancellation or supersession.
  return row.generation === row.current_generation && row.turn_id !== null;
}

/** Services whose connection card in this session has a dead setup: a pending
 * person action exists on record, but none of them is still live. */
export async function connectionDeadSetups(orgId: string, sessionId: string): Promise<string[]> {
  if (!orgId || !sessionId || orgId.length > 512 || sessionId.length > 512) return [];
  const rows = await query<{
    service: string; outcome: string | null; generation: number; turn_id: string | null; turn_ended: boolean;
    current_generation: number; active: boolean;
  }>(`SELECT step.service,step.outcome,step.generation,step.turn_id,step.turn_ended,
       recovery.generation AS current_generation,recovery.active
     FROM executor_connection_steps step
     JOIN executor_connection_recovery recovery
       ON recovery.org_id=step.org_id AND recovery.member_id=step.member_id AND recovery.session_id=step.session_id
     WHERE step.org_id=$1 AND step.session_id=$2 AND step.operation='connect'
       AND step.outcome IN ('sign_in','needs_key','superseded','abandoned',
                            'account_saved','tools_ready')`,
  [orgId, sessionId]);
  const live = new Set(rows
    .filter(row => ["account_saved", "tools_ready"].includes(row.outcome ?? "")
      || (["sign_in", "needs_key"].includes(row.outcome ?? "") && livePersonAction(row)))
    .map(row => row.service));
  return [...new Set(rows.map(row => row.service))].filter(service => !live.has(service));
}

/** Connector registrations that a setup flow created but nobody ever finished:
 * registered through run, with no successful or still-live connection setup for
 * them anywhere in the workspace. Callers must still check Executor for any
 * credentialed or once-active profile before treating one as an orphan. */
export async function abandonedConnectionRegistrations(orgId: string): Promise<string[]> {
  if (!orgId || orgId.length > 512) return [];
  const rows = await query<{
    service: string; operation: ConnectionOperation; outcome: string | null;
    generation: number; turn_ended: boolean; turn_id: string | null;
    current_generation: number; active: boolean;
  }>(`SELECT COALESCE(step.canonical_service,step.service) AS service,step.operation,step.outcome,
       step.generation,step.turn_ended,step.turn_id,
       recovery.generation AS current_generation,recovery.active
     FROM executor_connection_steps step
     JOIN executor_connection_recovery recovery
       ON recovery.org_id=step.org_id AND recovery.member_id=step.member_id AND recovery.session_id=step.session_id
     WHERE step.org_id=$1 AND step.operation IN ('register','connect')
       AND COALESCE(step.canonical_service,step.service) IN (
         SELECT COALESCE(canonical_service,service) FROM executor_connection_steps
         WHERE org_id=$1 AND operation='register' AND outcome='definition_ready')`,
  [orgId]);
  const registered = new Set<string>();
  const live = new Set<string>();
  for (const row of rows) {
    if (row.operation === "register" && row.outcome === "definition_ready") registered.add(row.service);
    if (row.operation === "connect" && ["account_saved", "tools_ready"].includes(row.outcome ?? "")) live.add(row.service);
    if (row.operation === "connect" && ["sign_in", "needs_key"].includes(row.outcome ?? "")
      && livePersonAction(row)) live.add(row.service);
    // A claim still holding its lease may be about to create the card, and
    // setup work in an unfinished turn is in flight. Neither is litter.
    if (row.generation === row.current_generation && row.turn_id !== null && !row.turn_ended) live.add(row.service);
  }
  return [...registered].filter(service => !live.has(service));
}
