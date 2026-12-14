import type { PoolClient } from "pg";
import { query, transaction } from "./db";
import { automationRunPredatesResolution } from "./automation-run-resolution";
import { requireAutomationAdmission } from "./automation-admission";
import { withBrowserLoginStore, browserLoginTransaction } from "./browser-login-store";
import { lockBrowserLoginOwner } from "./browser-login-authority";
import { browserLoginAccessProblem } from "./browser-login-access";
import {
  automationFailureClass,
  automationFailureCounts,
  AUTOMATION_NON_FAILURE_CODES,
  type AutomationFailureClass,
  type AutomationPauseReason
} from "./automation-failure-classes";

// Expiry can signal a dispatcher backlog and must still alert operators.
// It did not execute the task, so it does not replace its last outcome badge.
const HEALTH_NON_FAILURE_CODES = [...AUTOMATION_NON_FAILURE_CODES, "automation_event_expired"];
// Attention is recent operational work. The full last-run outcome and history
// stay visible, but deploying a new badge must not revive months-old failures.

export interface AutomationBrowserSessionBlocker {
  failureToken: string;
  origin: string | null;
  outcomeUnknown: boolean;
  problemId?: string;
  reuseUnsupported?: boolean;
}

/** Older action-verification failures have no browser marker. Derive it only
 * from the browser run that created the current pause, without clearing it. */
export const AUTOMATION_BROWSER_SESSION_BLOCKER_SQL = `COALESCE(h.browser_session_blocker,(SELECT jsonb_build_object(
      'failureToken',browser_failure.run_id,'origin',browser_failure.result_repair_state->>'browserSignInOrigin','outcomeUnknown',true)
    FROM automation_definition_runs browser_failure
    WHERE browser_failure.org_id=h.org_id AND browser_failure.agent_id=h.agent_id
      AND h.pause_failure_code='automation_action_verification_required' AND h.pause_reason='needs_owner'
      AND browser_failure.status='failed' AND browser_failure.error_code=h.pause_failure_code
      AND browser_failure.pause_reason='needs_owner' AND browser_failure.finished_at=h.paused_at
      AND browser_failure.result_repair_state->>'browserWriteAttempted'='true'
    LIMIT 1))`;

/**
 * Bind the opaque site-level access problem to the exact failed run after the
 * run has settled. The marker is read from the private tenant database and the
 * id is persisted only in owner-visible automation health, never in a model
 * result or recovery checkpoint.
 */
export async function bindAutomationBrowserAccessProblem(input: {
  orgId: string; automationId: string; principalId: string; failureToken: string; origin: string; problemId: string;
}): Promise<boolean> {
  const principalId = input.principalId.startsWith("clerk:") ? input.principalId : `clerk:${input.principalId}`;
  return withBrowserLoginStore(input.orgId, principalId, () => browserLoginTransaction(async control => {
    await lockBrowserLoginOwner(control, input.orgId, principalId);
    const url = new URL(input.origin);
    const rows = await control.query<{ access_problem_id: string | null; access_problem_origin: string | null;
      access_problem_resolved_at: Date | null; removal_epoch: string | number; access_problem_removal_epoch: string | number | null;
      confirmed_version: string | number; access_problem_confirmed_version: string | number | null; sealed_login: string | null;
      removal_status: "pending" | "completed" | null }>(`SELECT access_problem_id,access_problem_origin,access_problem_resolved_at,
        removal_epoch,access_problem_removal_epoch,confirmed_version,access_problem_confirmed_version,sealed_login,removal_status FROM tenant_person_browser_logins
      WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`, [input.orgId, principalId, url.hostname]);
    const marker = rows.rows[0];
    if (!marker || marker.access_problem_id !== input.problemId || marker.access_problem_origin !== input.origin
        || marker.removal_status === "pending" || Number(marker.removal_epoch) !== Number(marker.access_problem_removal_epoch)
        || (marker.access_problem_resolved_at !== null && (marker.sealed_login === null
          || Number(marker.confirmed_version) <= Number(marker.access_problem_confirmed_version)))) return false;
    return transaction(async client => {
      await requireAutomationAdmission(client, input.orgId);
      const owner = await client.query(`SELECT 1 FROM automation_definitions WHERE org_id=$1 AND agent_id=$2
        AND owner_principal_id=$3 FOR UPDATE`, [input.orgId, input.automationId, principalId]);
      if (!owner.rowCount) return false;
      const updated = await client.query(`UPDATE automation_definition_health SET browser_session_blocker=
        jsonb_set(COALESCE(browser_session_blocker,'{}'::jsonb),'{problemId}',to_jsonb($5::text),true),updated_at=now()
        WHERE org_id=$1 AND agent_id=$2 AND browser_session_blocker->>'failureToken'=$3
          AND browser_session_blocker->>'origin'=$4 RETURNING agent_id`,
      [input.orgId, input.automationId, input.failureToken, input.origin, input.problemId]);
      return updated.rowCount === 1;
    });
  }));
}

/** Resolve every known-safe run blocked by one owner's exact site problem.
 *  The tenant row stays locked through the tenant transaction, so a
 *  concurrent removal cannot be mistaken for a fresh Done. Uncertain runs
 *  remain paused for their own read-back proof. */
export async function confirmAutomationBrowserAccessProblem(input: {
  orgId: string; principalId: string; problemId: string; origin: string; verifiedAt: Date;
}): Promise<string[]> {
  const principalId = input.principalId.startsWith("clerk:") ? input.principalId : `clerk:${input.principalId}`;
  const url = new URL(input.origin);
  if (url.protocol !== "https:" || url.origin !== input.origin || url.username || url.password) return [];
  return withBrowserLoginStore(input.orgId, principalId, () => browserLoginTransaction(async control => {
    await lockBrowserLoginOwner(control, input.orgId, principalId);
    const rows = await control.query<{ access_problem_id: string | null; access_problem_origin: string | null;
      access_problem_resolved_at: Date | null; access_problem_confirmed_version: string | number | null;
      access_problem_removal_epoch: string | number | null; confirmed_version: string | number;
      removal_epoch: string | number; removal_status: "pending" | "completed" | null; sealed_login: string | null }>(
    `SELECT access_problem_id,access_problem_origin,access_problem_resolved_at,access_problem_confirmed_version,
       access_problem_removal_epoch,confirmed_version,removal_epoch,removal_status,sealed_login
       FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
    [input.orgId, principalId, url.hostname]);
    const marker = rows.rows[0];
    if (!marker || marker.access_problem_id !== input.problemId || marker.access_problem_origin !== input.origin
      || marker.access_problem_resolved_at === null || marker.removal_status === "pending" || marker.sealed_login === null
      || Number(marker.removal_epoch) !== Number(marker.access_problem_removal_epoch)
      || Number(marker.confirmed_version) <= Number(marker.access_problem_confirmed_version)
      || input.verifiedAt.getTime() > Date.now() || Date.now() - input.verifiedAt.getTime() > 2 * 60_000) return [];
    return transaction(async client => {
      await requireAutomationAdmission(client, input.orgId);
      const matching = await client.query<{ agent_id: string }>(`SELECT d.agent_id FROM automation_definitions d
        JOIN automation_definition_health h ON h.org_id=d.org_id AND h.agent_id=d.agent_id
        JOIN automation_definition_runs r ON r.org_id=d.org_id AND r.agent_id=d.agent_id
          AND r.run_id=h.browser_session_blocker->>'failureToken' AND r.status='failed'
        WHERE d.org_id=$1 AND d.owner_principal_id=$2 AND h.browser_session_blocker->>'problemId'=$3
          AND h.browser_session_blocker->>'origin'=$4 AND COALESCE((h.browser_session_blocker->>'outcomeUnknown')::boolean,false)=false
        FOR UPDATE OF d,h`, [input.orgId, principalId, input.problemId, input.origin]);
      const resolved: string[] = [];
      for (const { agent_id } of matching.rows) {
        const cleared = await client.query(`UPDATE automation_definition_health SET browser_session_blocker=NULL,
          legacy_work_review_required=false,
          paused_at=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE paused_at END,
          pause_reason=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE pause_reason END,
          attention_message=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE attention_message END,
          pause_failure_code=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE pause_failure_code END,
          resolved_at=clock_timestamp(),updated_at=now()
          WHERE org_id=$1 AND agent_id=$2 AND browser_session_blocker->>'problemId'=$3
            AND COALESCE((browser_session_blocker->>'outcomeUnknown')::boolean,false)=false
            AND EXISTS (SELECT 1 FROM automation_definition_runs r WHERE r.org_id=$1 AND r.agent_id=$2
              AND r.run_id=browser_session_blocker->>'failureToken' AND r.status='failed') RETURNING agent_id`,
        [input.orgId, agent_id, input.problemId]);
        if (!cleared.rowCount) continue;
        await client.query(`UPDATE automation_definitions SET updated_at=now() WHERE org_id=$1 AND agent_id=$2`, [input.orgId, agent_id]);
        resolved.push(agent_id);
      }
      // Removal cannot race the central marker lock above. This exact marker
      // resolution is the one private Done proof shared by these safe runs.
      return resolved;
    });
  }));
}

/** Replace a stale sign-in blocker as soon as the owner installs a removal
 *  fence. The website problem marker is deliberately gone by then, so this
 *  uses the removal row as the sole authority and leaves uncertain runs
 *  visibly marked in the generic owner message. */
export async function markAutomationBrowserAccessRemoved(input: {
  orgId: string; principalId: string; site: string;
}): Promise<string[]> {
  const principalId = input.principalId.startsWith("clerk:") ? input.principalId : `clerk:${input.principalId}`;
  const site = input.site.toLowerCase();
  return withBrowserLoginStore(input.orgId, principalId, () => browserLoginTransaction(async control => {
    await lockBrowserLoginOwner(control, input.orgId, principalId);
    const rows = await control.query<{ removal_status: "pending" | "completed" | null; sealed_login: string | null }>(`SELECT removal_status,sealed_login
      FROM tenant_person_browser_logins WHERE tenant_id=$1 AND principal_id=$2 AND kind='site' AND site=$3 FOR UPDATE`,
    [input.orgId, principalId, site]);
    const authority = rows.rows[0];
    if (authority?.removal_status !== "pending" && !(authority?.removal_status === "completed" && authority.sealed_login === null)) return [];
    return transaction(async client => {
      await requireAutomationAdmission(client, input.orgId);
      const matching = await client.query<{ agent_id: string; origin: string | null; outcome_unknown: boolean }>(`SELECT d.agent_id,
          h.browser_session_blocker->>'origin' AS origin,
          COALESCE((h.browser_session_blocker->>'outcomeUnknown')::boolean,false) AS outcome_unknown
        FROM automation_definitions d JOIN automation_definition_health h ON h.org_id=d.org_id AND h.agent_id=d.agent_id
        WHERE d.org_id=$1 AND d.owner_principal_id=$2 AND h.browser_session_blocker->>'origin' IS NOT NULL FOR UPDATE OF d,h`,
      [input.orgId, principalId]);
      const changed: string[] = [];
      for (const item of matching.rows) {
        if (item.origin === null) continue;
        let blockerOrigin: URL;
        try { blockerOrigin = new URL(item.origin); } catch { continue; }
        if (blockerOrigin.protocol !== "https:" || blockerOrigin.username || blockerOrigin.password
            || blockerOrigin.hostname.toLowerCase() !== site || blockerOrigin.origin !== item.origin) continue;
        const message = item.outcome_unknown
          ? "Website access was removed by its owner. A browser action may already have happened. Verify that failed run before retrying; do not repeat it."
          : "Website access was removed by its owner. Update this task before its next scheduled occurrence.";
        const updated = await client.query(`UPDATE automation_definition_health SET browser_session_blocker=NULL,
          legacy_work_review_required=false,
          paused_at=NULL,pause_reason=NULL,pause_failure_code=NULL,
          attention_message=$4,updated_at=now()
          WHERE org_id=$1 AND agent_id=$2 AND browser_session_blocker->>'origin'=$3 RETURNING agent_id`,
        [input.orgId, item.agent_id, item.origin, message]);
        if (updated.rowCount) {
          await client.query(`UPDATE automation_definitions SET updated_at=now() WHERE org_id=$1 AND agent_id=$2`, [input.orgId, item.agent_id]);
          changed.push(item.agent_id);
        }
      }
      return changed;
    });
  }));
}

/** Keep a failed-run blocker visible without offering the expired-login CTA
 * after a fresh browser has conclusively shown that this saved copy cannot be
 * reused. The caller holds the matching control-plane owner lock and site
 * authority transaction; this helper only updates tenant metadata. */
export async function markAutomationBrowserReuseUnsupported(input: {
  orgId: string; principalId: string; site: string;
}): Promise<string[]> {
  const principalId = input.principalId.startsWith("clerk:") ? input.principalId : `clerk:${input.principalId}`;
  const site = input.site.toLowerCase();
  let siteUrl: URL;
  try { siteUrl = new URL(`https://${site}`); } catch { return []; }
  if (site.length === 0 || siteUrl.hostname !== site || siteUrl.host !== site || siteUrl.origin !== `https://${site}`) return [];
  return transaction(async client => {
    await requireAutomationAdmission(client, input.orgId);
    const matching = await client.query<{ agent_id: string; origin: string | null; outcome_unknown: boolean }>(`SELECT d.agent_id,
        h.browser_session_blocker->>'origin' AS origin,
        COALESCE((h.browser_session_blocker->>'outcomeUnknown')::boolean,false) AS outcome_unknown
      FROM automation_definitions d JOIN automation_definition_health h ON h.org_id=d.org_id AND h.agent_id=d.agent_id
      WHERE d.org_id=$1 AND d.owner_principal_id=$2 AND h.browser_session_blocker->>'origin' IS NOT NULL
      FOR UPDATE OF d,h`, [input.orgId, principalId]);
    const changed: string[] = [];
    for (const item of matching.rows) {
      if (item.origin === null) continue;
      let blockerOrigin: URL;
      try { blockerOrigin = new URL(item.origin); } catch { continue; }
      if (blockerOrigin.protocol !== "https:" || blockerOrigin.username || blockerOrigin.password
          || blockerOrigin.hostname.toLowerCase() !== site || blockerOrigin.origin !== item.origin) continue;
      const message = item.outcome_unknown
        ? "A browser action may already have happened. Verify that failed run before retrying. Fresh-browser reuse for this website is unsupported."
        : "Fresh-browser reuse for this website is unsupported. Update this task before its next run.";
      const updated = await client.query(`UPDATE automation_definition_health SET
          browser_session_blocker=jsonb_set(COALESCE(browser_session_blocker,'{}'::jsonb),'{reuseUnsupported}','true'::jsonb,true),
          legacy_work_review_required=false,
          paused_at=NULL,pause_reason=NULL,pause_failure_code=NULL,
          attention_message=$4,updated_at=now()
        WHERE org_id=$1 AND agent_id=$2 AND browser_session_blocker->>'origin'=$3 RETURNING agent_id`,
      [input.orgId, item.agent_id, item.origin, message]);
      if (updated.rowCount) {
        await client.query(`UPDATE automation_definitions SET updated_at=now() WHERE org_id=$1 AND agent_id=$2`,
          [input.orgId, item.agent_id]);
        changed.push(item.agent_id);
      }
    }
    return changed;
  });
}

export interface AutomationDefinitionHealthSummary {
  status: "enabled" | "paused" | "needs_attention";
  message: string | null;
  blockedAt: string | null;
  pendingRuns: number;
  oldestPendingAt: string | null;
  missedScheduleCount: number;
  reviewRuns: number;
  /**
   * The newest finished run and how many runs in a row have failed. This only
   * makes failures visible: it never pauses the agent or blocks its next run.
   */
  lastRun: { runId: string; status: "completed" | "failed"; errorCode: string | null; finishedAt: string } | null;
  consecutiveFailures: number;
  browserSession?: AutomationBrowserSessionBlocker | null;
  dependencies: { connection: string; tool: string; code: string; automaticCheck: boolean;
    accountConfirmation?: { fingerprint: string; failureToken: string; verificationToken: string | null; canCheckReadAccess: boolean } | null }[];
}

export async function automationDefinitionHealthSummaries(orgId: string, ids: string[]): Promise<Map<string, AutomationDefinitionHealthSummary>> {
  if (ids.length === 0) return new Map();
  const rows = await query<{
    agent_id: string; enabled: boolean;
    missed_schedule_count: number | null; pending: string; oldest: Date | null; review: string;
    dependencies: AutomationDefinitionHealthSummary["dependencies"];
    browser_session_blocker: AutomationBrowserSessionBlocker | null;
    last_run_id: string | null; last_status: "completed" | "failed" | null; last_error_code: string | null;
    last_finished_at: Date | null; consecutive_failures: string;
  }>(`SELECT d.agent_id,d.enabled,h.missed_schedule_count,
       ${AUTOMATION_BROWSER_SESSION_BLOCKER_SQL} AS browser_session_blocker,
       work.pending,work.oldest,work.review,
       last.run_id AS last_run_id,last.status AS last_status,last.error_code AS last_error_code,last.finished_at AS last_finished_at,
       streak.failures AS consecutive_failures,
       '[]'::jsonb AS dependencies
     FROM automation_definitions d LEFT JOIN automation_definition_health h ON h.org_id=d.org_id AND h.agent_id=d.agent_id
     CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE r.status='queued') AS pending,
       min(r.created_at) FILTER (WHERE r.status='queued') AS oldest,
       count(*) FILTER (WHERE r.error_code IN ('automation_event_expired','automation_definition_changed','automation_connection_review_required')) AS review
       FROM automation_definition_runs r WHERE r.org_id=d.org_id AND r.agent_id=d.agent_id) work
     LEFT JOIN LATERAL (SELECT r.run_id,r.status,r.error_code,r.finished_at
       FROM automation_definition_runs r
       WHERE r.org_id=d.org_id AND r.agent_id=d.agent_id AND r.status IN ('completed','failed') AND r.finished_at IS NOT NULL
         AND r.occurrence->>'source' IS DISTINCT FROM 'agent-mention'
         AND (r.error_code IS NULL OR r.error_code<>ALL($3::text[]))
       ORDER BY r.finished_at DESC,r.run_id DESC LIMIT 1) last ON true
     CROSS JOIN LATERAL (SELECT count(*) AS failures FROM automation_definition_runs r
       WHERE r.org_id=d.org_id AND r.agent_id=d.agent_id AND r.status='failed' AND r.finished_at IS NOT NULL
         AND r.finished_at >= now()-interval '7 days'
         AND r.occurrence->>'source' IS DISTINCT FROM 'agent-mention'
         AND (r.error_code IS NULL OR r.error_code<>ALL($3::text[]))
         AND r.finished_at > COALESCE((SELECT max(c.finished_at) FROM automation_definition_runs c
           WHERE c.org_id=d.org_id AND c.agent_id=d.agent_id AND c.status='completed'
             AND c.finished_at IS NOT NULL
             AND c.occurrence->>'source' IS DISTINCT FROM 'agent-mention'), '-infinity'::timestamptz)) streak
     WHERE d.org_id=$1 AND d.agent_id=ANY($2::text[])`, [orgId, ids,
    HEALTH_NON_FAILURE_CODES]);
  return new Map(rows.map(row => [row.agent_id, {
    status: row.enabled ? "enabled" : "paused",
    message: null,
    blockedAt: null, pendingRuns: Number(row.pending), oldestPendingAt: row.oldest?.toISOString() ?? null,
    missedScheduleCount: row.missed_schedule_count ?? 0, reviewRuns: Number(row.review), dependencies: row.dependencies,
    lastRun: row.last_run_id === null || row.last_status === null || row.last_finished_at === null ? null : {
      runId: row.last_run_id, status: row.last_status, errorCode: row.last_error_code, finishedAt: row.last_finished_at.toISOString()
    },
    consecutiveFailures: Number(row.consecutive_failures),
    browserSession: row.browser_session_blocker
  }]));
}

export async function retireAutomationVerificationPauses(client: PoolClient, orgId: string,
  scope: { runId?: string; automationId?: string } = {}): Promise<void> {
  // User control lives in definition.enabled. Retire policy locks without
  // changing that choice, historical outcomes or execution receipts.
  await client.query(`UPDATE automation_definition_health h SET browser_session_blocker=${AUTOMATION_BROWSER_SESSION_BLOCKER_SQL},
    paused_at=NULL,pause_reason=NULL,
    pause_failure_code=NULL,attention_message=NULL,legacy_work_review_required=false,updated_at=now()
    WHERE h.org_id=$1 AND ($2::text IS NULL OR h.agent_id=$2)
      AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM automation_definition_runs r
        WHERE r.org_id=h.org_id AND r.agent_id=h.agent_id AND r.run_id=$3))
      AND (h.paused_at IS NOT NULL OR h.pause_reason IS NOT NULL OR h.pause_failure_code IS NOT NULL OR h.legacy_work_review_required)`,
    [orgId, scope.automationId ?? null, scope.runId ?? null]);
}

export interface AutomationDefinitionHealth {
  orgId: string;
  automationId: string;
  consecutiveFailures: number;
  lastFailureCode: string | null;
  lastFailureClass: AutomationFailureClass | null;
  lastFailureAt: Date | null;
  lastSuccessAt: Date | null;
  pausedAt: Date | null;
  pauseReason: AutomationPauseReason | null;
  pauseFailureCode: string | null;
  attentionMessage: string | null;
  missedScheduleCount: number;
  resolvedAt: Date | null;
  browserSession: AutomationBrowserSessionBlocker | null;
}

interface HealthRow {
  org_id: string;
  agent_id: string;
  consecutive_failures: number;
  last_failure_code: string | null;
  last_failure_class: string | null;
  last_failure_at: Date | null;
  last_success_at: Date | null;
  paused_at: Date | null;
  pause_reason: string | null;
  pause_failure_code: string | null;
  attention_message: string | null;
  missed_schedule_count: number;
  resolved_at: Date | null;
  browser_session_blocker: AutomationBrowserSessionBlocker | null;
}

const healthFromRow = (row: HealthRow): AutomationDefinitionHealth => ({
  orgId: row.org_id,
  automationId: row.agent_id,
  consecutiveFailures: row.consecutive_failures,
  lastFailureCode: row.last_failure_code,
  lastFailureClass: row.last_failure_class as AutomationFailureClass | null,
  lastFailureAt: row.last_failure_at,
  lastSuccessAt: row.last_success_at,
  pausedAt: row.paused_at,
  pauseReason: row.pause_reason as AutomationPauseReason | null,
  pauseFailureCode: row.pause_failure_code,
  attentionMessage: row.attention_message,
  missedScheduleCount: row.missed_schedule_count,
  resolvedAt: row.resolved_at,
  browserSession: row.browser_session_blocker
});

const HEALTH_STATE_COLUMNS = `org_id,agent_id,consecutive_failures,last_failure_code,last_failure_class,
  last_failure_at,last_success_at,paused_at,pause_reason,pause_failure_code,
  attention_message,missed_schedule_count,resolved_at`;
const HEALTH_COLUMNS = `${HEALTH_STATE_COLUMNS},browser_session_blocker`;

export interface AutomationDefinitionRunOutcome {
  consecutiveFailures: number;
  failureClass: AutomationFailureClass | null;
  paused: boolean;
  pauseReason: AutomationPauseReason | null;
}

export async function recordAutomationDefinitionRunOutcome(client: PoolClient, input: {
  orgId: string;
  automationId: string;
  runId: string;
  status: "completed" | "failed";
  errorCode?: string | null;
  errorMessage?: string | null;
}): Promise<AutomationDefinitionRunOutcome> {
  const failureClass = input.status === "failed" ? automationFailureClass(input.errorCode) : null;
  const counted = failureClass !== null && automationFailureCounts(failureClass);
  const rows = await client.query<{ consecutive_failures: number }>(
    `INSERT INTO automation_definition_health
      (org_id,agent_id,consecutive_failures,last_failure_code,last_failure_class,last_failure_at,last_success_at)
     SELECT $1,$2,CASE WHEN $5 THEN 1 ELSE 0 END,$3,$4,
       CASE WHEN $5 THEN now() ELSE NULL END,CASE WHEN $6 THEN now() ELSE NULL END
     WHERE EXISTS (SELECT 1 FROM automation_definitions WHERE org_id=$1 AND agent_id=$2)
     ON CONFLICT(org_id,agent_id) DO UPDATE SET
       consecutive_failures=CASE WHEN $6 THEN 0 WHEN $5 THEN automation_definition_health.consecutive_failures+1
         ELSE automation_definition_health.consecutive_failures END,
       last_failure_code=CASE WHEN $5 OR $6 THEN EXCLUDED.last_failure_code ELSE automation_definition_health.last_failure_code END,
       last_failure_class=CASE WHEN $5 OR $6 THEN EXCLUDED.last_failure_class ELSE automation_definition_health.last_failure_class END,
       last_failure_at=COALESCE(EXCLUDED.last_failure_at,automation_definition_health.last_failure_at),
       last_success_at=COALESCE(EXCLUDED.last_success_at,automation_definition_health.last_success_at),
       paused_at=NULL,pause_reason=NULL,pause_failure_code=NULL,attention_message=NULL,legacy_work_review_required=false,updated_at=now()
     RETURNING consecutive_failures`,
    [input.orgId,input.automationId,input.errorCode ?? null,failureClass,counted,input.status === "completed"]
  );
  return { consecutiveFailures: rows.rows[0]?.consecutive_failures ?? 0, failureClass, paused: false, pauseReason: null };
}

export async function getAutomationDefinitionHealth(orgId: string, automationId: string): Promise<AutomationDefinitionHealth | null> {
  const rows = await query<HealthRow>(
    `SELECT ${HEALTH_STATE_COLUMNS},${AUTOMATION_BROWSER_SESSION_BLOCKER_SQL} AS browser_session_blocker
      FROM automation_definition_health h WHERE org_id=$1 AND agent_id=$2`,
    [orgId, automationId]
  );
  return rows[0] ? healthFromRow(rows[0]) : null;
}

/** Every automation this breaker has stopped, for the owner-facing report. */
export async function listPausedAutomationDefinitions(orgId: string, limit = 50): Promise<AutomationDefinitionHealth[]> {
  const rows = await query<HealthRow>(
    `SELECT ${HEALTH_STATE_COLUMNS},${AUTOMATION_BROWSER_SESSION_BLOCKER_SQL} AS browser_session_blocker FROM automation_definition_health h
      WHERE org_id=$1 AND paused_at IS NOT NULL ORDER BY paused_at DESC,agent_id LIMIT $2`,
    [orgId, limit]
  );
  return rows.map(healthFromRow);
}

/** A save can retire policy locks, never the owner's enabled choice or receipts. */
export async function clearAutomationDefinitionPause(client: PoolClient, orgId: string, automationId: string,
  retiredIntegrations: readonly string[] = []): Promise<void> {
  // An authorized owner save accepts current connections. Retired readiness
  // checks must not pin the agent forever to a disconnected account.
  await client.query(`DELETE FROM automation_definition_dependencies
    WHERE org_id=$1 AND agent_id=$2 AND readiness_check IS NOT NULL`, [orgId, automationId]);
  if (retiredIntegrations.length > 0) await client.query(`DELETE FROM automation_definition_dependencies
    WHERE org_id=$1 AND agent_id=$2 AND split_part(connection,'.',1)=ANY($3::text[])`, [orgId, automationId, [...retiredIntegrations]]);
  await retireAutomationVerificationPauses(client, orgId, { automationId });
}

export async function confirmAutomationBrowserSession(input: {
  orgId: string; automationId: string; principalId: string; failureToken: string; verifiedOrigin: string; verifiedAt: Date; confirmedOrigin?: string;
}): Promise<boolean> {
  return transaction(async client => {
    await requireAutomationAdmission(client, input.orgId);
    const owner = await client.query(`SELECT agent_id FROM automation_definitions WHERE org_id=$1 AND agent_id=$2
      AND regexp_replace(owner_principal_id,'^clerk:','')=$3 FOR UPDATE`,
    [input.orgId, input.automationId, input.principalId.replace(/^clerk:/u, "")]);
    if (!owner.rowCount) return false;
    const cleared = await client.query(`UPDATE automation_definition_health SET browser_session_blocker=NULL,
      legacy_work_review_required=false,
      paused_at=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE paused_at END,
      pause_reason=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE pause_reason END,
      attention_message=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE attention_message END,
      pause_failure_code=CASE WHEN pause_failure_code IN ('browser_sign_in_required','browser_reuse_unsupported') THEN NULL ELSE pause_failure_code END,
      resolved_at=clock_timestamp(),updated_at=now()
      WHERE org_id=$1 AND agent_id=$2 AND browser_session_blocker->>'failureToken'=$3
        AND (browser_session_blocker->>'origin' IS NULL OR browser_session_blocker->>'origin'=$4 OR $6::text=$4)
        AND (browser_session_blocker->>'outcomeUnknown')::boolean=false
        AND $5::timestamptz>now()-interval '2 minutes' AND $5::timestamptz<=now()
      RETURNING agent_id`, [input.orgId, input.automationId, input.failureToken, input.verifiedOrigin, input.verifiedAt, input.confirmedOrigin ?? null]);
    if (!cleared.rowCount) return false;
    await client.query(`UPDATE automation_definitions SET updated_at=now() WHERE org_id=$1 AND agent_id=$2`, [input.orgId, input.automationId]);
    return true;
  });
}
