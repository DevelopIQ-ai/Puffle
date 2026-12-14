import { withControlPlaneTransaction } from "./control-plane";

export type WorkflowRequestFailureCode = "http_5xx" | "runtime_timeout" | "runtime_fatal" | "runtime_oom" | "quota_exhausted";
export interface WorkflowRequestTask { orgId: string; sessionId: string; runId: string }
export interface WorkflowRequestObservation {
  requestKey: string;
  requestId: string;
  deploymentId: string;
  route: string;
  failureCode?: WorkflowRequestFailureCode;
  failedAt?: Date;
  recoveredAt?: Date;
  task?: WorkflowRequestTask;
  accountScope?: { orgId: string; sessionId: string };
  accountConflict?: boolean;
  requestDiagnostics?: { httpStatus?: number; runtimeTraceId?: string; runtimeSpanId?: string };
}
export interface WorkflowRequestOutcome extends WorkflowRequestObservation {
  failureCode: WorkflowRequestFailureCode;
  failedAt: Date;
  lastFailureAt: Date;
  taskConflict?: boolean;
}

/** Allow queue retries and out-of-order log deliveries to settle before noticing. */
export const WORKFLOW_REQUEST_RECOVERY_WINDOW_MS = 5 * 60_000;
const validEnvironment = (value: string) => /^[a-zA-Z0-9_-]{1,80}$/u.test(value);
const validDate = (value: Date | undefined) => value === undefined || Number.isFinite(value.getTime());
export const validWorkflowRequestTask = (task: WorkflowRequestTask): boolean =>
  typeof task.orgId === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(task.orgId)
  && typeof task.sessionId === "string" && /^[A-Za-z0-9_.:-]{1,200}$/u.test(task.sessionId)
  && typeof task.runId === "string" && /^[A-Za-z0-9_.:-]{1,160}$/u.test(task.runId);

/** Called only after the platform drain's HMAC check; there is no tenant access. */
export async function recordWorkflowRequestObservations(environment: string, observations: readonly WorkflowRequestObservation[]): Promise<void> {
  if (!validEnvironment(environment) || observations.length > 500 || observations.some(row =>
    !/^[a-f0-9]{64}$/u.test(row.requestKey) || !/^[a-zA-Z0-9_.:-]{1,160}$/u.test(row.requestId)
    || !/^dpl_[a-zA-Z0-9]{1,100}$/u.test(row.deploymentId)
    || !/^\/[a-zA-Z0-9_/[\].:-]{1,159}$/u.test(row.route)
    || !validDate(row.failedAt) || !validDate(row.recoveredAt)
    || (row.failureCode !== undefined && !["http_5xx", "runtime_timeout", "runtime_fatal", "runtime_oom", "quota_exhausted"].includes(row.failureCode))
    || (row.failedAt === undefined) !== (row.failureCode === undefined)
    || (row.task !== undefined && !validWorkflowRequestTask(row.task))
    || (row.accountScope !== undefined && !validWorkflowRequestTask({ ...row.accountScope, runId: "scope" }))
    || (row.accountConflict !== undefined && typeof row.accountConflict !== "boolean")
    || (row.requestDiagnostics?.httpStatus !== undefined && (!Number.isInteger(row.requestDiagnostics.httpStatus) || row.requestDiagnostics.httpStatus < 500 || row.requestDiagnostics.httpStatus > 599))
    || (row.requestDiagnostics?.runtimeTraceId !== undefined && !/^[a-f0-9]{32}$/u.test(row.requestDiagnostics.runtimeTraceId))
    || (row.requestDiagnostics?.runtimeSpanId !== undefined && !/^[a-f0-9]{16}$/u.test(row.requestDiagnostics.runtimeSpanId))
    || (row.failedAt === undefined && row.recoveredAt === undefined && row.task === undefined && row.accountScope === undefined && !row.accountConflict))) throw new Error("invalid workflow request metadata");
  if (!observations.length) return;
  const rows = observations.map(row => ({ request_key: row.requestKey, request_id: row.requestId,
    deployment_id: row.deploymentId, route: row.route, failure_code: row.failureCode ?? null,
    failed_at: row.failedAt?.toISOString() ?? null, recovered_at: row.recoveredAt?.toISOString() ?? null,
    task: row.task ? { orgId: row.task.orgId, sessionId: row.task.sessionId, runId: row.task.runId } : null,
    account_scope: row.accountScope ? { orgId: row.accountScope.orgId, sessionId: row.accountScope.sessionId } : null,
    account_conflict: row.accountConflict === true,
    request_diagnostics: row.requestDiagnostics ? {
      ...(row.requestDiagnostics.httpStatus === undefined ? {} : { httpStatus: row.requestDiagnostics.httpStatus }),
      ...(row.requestDiagnostics.runtimeTraceId === undefined ? {} : { runtimeTraceId: row.requestDiagnostics.runtimeTraceId }),
      ...(row.requestDiagnostics.runtimeSpanId === undefined ? {} : { runtimeSpanId: row.requestDiagnostics.runtimeSpanId })
    } : null }));
  await withControlPlaneTransaction(async client => {
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    await client.query("SET LOCAL lock_timeout = '1000ms'");
    // A request may have several error lines and a later success in one batch.
    // Aggregate first: PostgreSQL cannot upsert the same row twice in one INSERT.
    await client.query(`INSERT INTO operator_workflow_requests
      (environment,request_key,request_id,deployment_id,route,failure_code,first_failure_at,last_failure_at,recovered_at,task,task_conflict,account_scope,account_conflict,request_diagnostics)
      SELECT $1,request_key,min(request_id),min(deployment_id),min(route),
        CASE WHEN bool_or(failure_code='runtime_oom') THEN 'runtime_oom'
          WHEN bool_or(failure_code='runtime_fatal') THEN 'runtime_fatal' ELSE max(failure_code) END,
        min(failed_at),max(failed_at),max(recovered_at),
        (jsonb_agg(DISTINCT task) FILTER (WHERE task IS NOT NULL))->0,count(DISTINCT task)>1,
        (jsonb_agg(DISTINCT account_scope) FILTER (WHERE account_scope IS NOT NULL))->0,
        bool_or(account_conflict) OR count(DISTINCT account_scope)>1,
        (jsonb_agg(request_diagnostics ORDER BY failed_at DESC) FILTER (WHERE request_diagnostics IS NOT NULL))->0
      FROM jsonb_to_recordset($2::jsonb) AS r(request_key text,request_id text,deployment_id text,route text,
        failure_code text,failed_at timestamptz,recovered_at timestamptz,task jsonb,account_scope jsonb,account_conflict boolean,request_diagnostics jsonb)
      GROUP BY request_key ORDER BY request_key
      ON CONFLICT (environment,request_key) DO UPDATE SET
        failure_code=CASE WHEN operator_workflow_requests.failure_code='runtime_oom' OR EXCLUDED.failure_code='runtime_oom' THEN 'runtime_oom'
          WHEN operator_workflow_requests.failure_code='runtime_fatal' OR EXCLUDED.failure_code='runtime_fatal' THEN 'runtime_fatal'
          WHEN operator_workflow_requests.failure_code='runtime_timeout' OR EXCLUDED.failure_code='runtime_timeout' THEN 'runtime_timeout'
          ELSE COALESCE(EXCLUDED.failure_code,operator_workflow_requests.failure_code) END,
        first_failure_at=LEAST(operator_workflow_requests.first_failure_at,EXCLUDED.first_failure_at),
        last_failure_at=GREATEST(operator_workflow_requests.last_failure_at,EXCLUDED.last_failure_at),
        recovered_at=GREATEST(operator_workflow_requests.recovered_at,EXCLUDED.recovered_at),
        task=COALESCE(operator_workflow_requests.task,EXCLUDED.task),
        task_conflict=operator_workflow_requests.task_conflict OR EXCLUDED.task_conflict
          OR COALESCE(operator_workflow_requests.task<>EXCLUDED.task,false),
        account_scope=COALESCE(operator_workflow_requests.account_scope,EXCLUDED.account_scope),
        account_conflict=operator_workflow_requests.account_conflict OR EXCLUDED.account_conflict
          OR COALESCE(operator_workflow_requests.account_scope<>EXCLUDED.account_scope,false),
        request_diagnostics=CASE WHEN EXCLUDED.last_failure_at>=operator_workflow_requests.last_failure_at
          THEN COALESCE(EXCLUDED.request_diagnostics,operator_workflow_requests.request_diagnostics)
          ELSE COALESCE(operator_workflow_requests.request_diagnostics,EXCLUDED.request_diagnostics) END,
        next_check_at=CASE WHEN EXCLUDED.task IS NOT NULL OR EXCLUDED.account_scope IS NOT NULL OR EXCLUDED.last_failure_at IS NOT NULL
          THEN now() ELSE operator_workflow_requests.next_check_at END,
        processed_at=CASE WHEN EXCLUDED.last_failure_at>operator_workflow_requests.last_failure_at
          OR (EXCLUDED.failure_code IN ('runtime_oom','runtime_fatal')
            AND operator_workflow_requests.failure_code IS DISTINCT FROM EXCLUDED.failure_code)
          OR (operator_workflow_requests.task IS NULL AND EXCLUDED.task IS NOT NULL)
          OR (NOT operator_workflow_requests.task_conflict AND (EXCLUDED.task_conflict
            OR COALESCE(operator_workflow_requests.task<>EXCLUDED.task,false)))
          OR (operator_workflow_requests.account_scope IS NULL AND EXCLUDED.account_scope IS NOT NULL)
          OR (NOT operator_workflow_requests.account_conflict AND (EXCLUDED.account_conflict
            OR COALESCE(operator_workflow_requests.account_scope<>EXCLUDED.account_scope,false)))
          THEN NULL ELSE operator_workflow_requests.processed_at END`, [environment, JSON.stringify(rows)]);
  });
}

/** Unacknowledged rows survive worker failure. Incident receipts fence parallel notices. */
export async function listPendingWorkflowRequestOutcomes(environment: string): Promise<WorkflowRequestOutcome[]> {
  if (!validEnvironment(environment)) throw new Error("invalid workflow alert environment");
  return withControlPlaneTransaction(async client => {
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    await client.query(`DELETE FROM operator_workflow_requests WHERE environment=$1 AND request_key IN
      (SELECT request_key FROM operator_workflow_requests WHERE environment=$1 AND created_at<now()-interval '1 day'
        AND (failure_code IS NULL OR processed_at IS NOT NULL) LIMIT 1000)`, [environment]);
    const result = await client.query<{
      request_key: string; request_id: string; deployment_id: string; route: WorkflowRequestObservation["route"];
      failure_code: WorkflowRequestFailureCode; first_failure_at: Date; last_failure_at: Date; recovered_at: Date | null;
      task: WorkflowRequestTask | null; task_conflict: boolean;
      account_scope: NonNullable<WorkflowRequestObservation["accountScope"]> | null; account_conflict: boolean;
      request_diagnostics: NonNullable<WorkflowRequestObservation["requestDiagnostics"]> | null;
    }>(`SELECT * FROM operator_workflow_requests WHERE environment=$1 AND processed_at IS NULL
      AND failure_code IS NOT NULL AND next_check_at<=now() AND last_failure_at<=now()-($2::int * interval '1 millisecond')
      ORDER BY next_check_at,last_failure_at,request_key LIMIT 20`, [environment, WORKFLOW_REQUEST_RECOVERY_WINDOW_MS]);
    return result.rows.map(row => ({ requestKey: row.request_key, requestId: row.request_id,
      deploymentId: row.deployment_id, route: row.route, failureCode: row.failure_code,
      failedAt: row.first_failure_at, lastFailureAt: row.last_failure_at,
      ...(row.task === null ? {} : { task: row.task }), taskConflict: row.task_conflict,
      ...(row.account_scope === null ? {} : { accountScope: row.account_scope }), accountConflict: row.account_conflict,
      ...(row.request_diagnostics === null ? {} : { requestDiagnostics: row.request_diagnostics }),
      ...(row.recovered_at === null ? {} : { recoveredAt: row.recovered_at }) }));
  });
}

export async function acknowledgeWorkflowRequestOutcome(environment: string, requestKey: string, lastFailureAt: Date,
  evidence: Pick<WorkflowRequestOutcome, "task" | "taskConflict" | "failureCode" | "accountScope" | "accountConflict">): Promise<void> {
  if (!validEnvironment(environment) || !/^[a-f0-9]{64}$/u.test(requestKey) || !validDate(lastFailureAt)) throw new Error("invalid workflow request receipt");
  await withControlPlaneTransaction(async client => {
    await client.query(`UPDATE operator_workflow_requests SET processed_at=now()
      WHERE environment=$1 AND request_key=$2 AND last_failure_at=$3
        AND task IS NOT DISTINCT FROM $4::jsonb AND task_conflict=$5 AND failure_code=$6
        AND account_scope IS NOT DISTINCT FROM $7::jsonb AND account_conflict=$8`,
    [environment, requestKey, lastFailureAt, evidence.task ? JSON.stringify(evidence.task) : null, evidence.taskConflict === true, evidence.failureCode,
      evidence.accountScope ? JSON.stringify(evidence.accountScope) : null, evidence.accountConflict === true]);
  });
}

/** Rotate unresolved accounts behind other work without marking them delivered. */
export async function deferWorkflowRequestOutcome(environment: string, requestKey: string, lastFailureAt: Date): Promise<void> {
  if (!validEnvironment(environment) || !/^[a-f0-9]{64}$/u.test(requestKey) || !validDate(lastFailureAt)) throw new Error("invalid workflow request deferral");
  await withControlPlaneTransaction(async client => {
    await client.query(`UPDATE operator_workflow_requests SET next_check_at=now()+interval '1 minute'
      WHERE environment=$1 AND request_key=$2 AND last_failure_at=$3 AND processed_at IS NULL`, [environment,requestKey,lastFailureAt]);
  });
}
