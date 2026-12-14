import { withControlPlaneTransaction } from "./control-plane";
import type { PoolClient } from "pg";

async function pruneIncidentMetadata(client: PoolClient, environment: string): Promise<void> {
  await client.query("DELETE FROM operator_incident_events WHERE environment=$1 AND created_at < now()-interval '7 days'", [environment]);
  await client.query("DELETE FROM operator_incident_notices WHERE environment=$1 AND next_notice_at < now()-interval '7 days'", [environment]);
}

/** Retention must run even when no operational Slack destination is configured. */
export async function pruneOperatorIncidents(environment: string): Promise<void> {
  await withControlPlaneTransaction(async client => {
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    await pruneIncidentMetadata(client, environment);
  });
}

export interface OperatorIncidentInput {
  environment: string;
  occurrenceId: string;
  /** Verified workspace identity; absent only for HMAC-authenticated platform logs. */
  orgId?: string;
  fingerprint: string;
  failureCode: string;
  operation: string;
  severity: "critical" | "error" | "warning" | "quality";
  notificationsEnabled: boolean;
  /**
   * First notice only once the same fingerprint has this many occurrences in
   * the receipt window. Absent means the first occurrence may already notice.
   */
  noticeAfterOccurrences?: number;
}
export interface OperatorIncidentAdmission {
  notice: "first" | "summary" | "suppressed" | "duplicate";
  occurrences: number;
  sinceLastNotice: number;
  affectedWorkspaces: number;
  windowStart: string;
  windowEnd: string;
}

/** Internal operational aggregation only. Never reads a tenant database or customer content. */
export async function claimOperatorIncident(input: OperatorIncidentInput): Promise<OperatorIncidentAdmission> {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(input.environment)
    || !/^[a-f0-9]{64}$/.test(input.occurrenceId) || !/^[a-f0-9]{64}$/.test(input.fingerprint)
    || (input.orgId !== undefined && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.orgId))
    || !/^[a-z0-9_]{1,64}$/.test(input.failureCode)
    || !/^[a-zA-Z0-9_/[\].:-]{1,160}$/.test(input.operation)
    || (input.noticeAfterOccurrences !== undefined
      && (!Number.isSafeInteger(input.noticeAfterOccurrences) || input.noticeAfterOccurrences < 1 || input.noticeAfterOccurrences > 1_000))) throw new Error("invalid operator metadata");
  return withControlPlaneTransaction(async client => {
    await client.query("SET LOCAL statement_timeout = '1500ms'");
    await client.query("SET LOCAL lock_timeout = '1000ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`operator-incidents:${input.environment}`]);
    const inserted = await client.query(
      `INSERT INTO operator_incident_events (environment,occurrence_id,org_id,fingerprint,failure_code,operation,severity)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING occurrence_id`,
      [input.environment,input.occurrenceId,input.orgId ?? null,input.fingerprint,input.failureCode,input.operation,input.severity]);
    // If the platform arrived first, attach only this caller's verified workspace
    // to the shared trace receipt. A conflicting identity never overwrites it.
    if (inserted.rowCount === 0 && input.orgId) await client.query(
      `UPDATE operator_incident_events SET org_id=$3 WHERE environment=$1 AND occurrence_id=$2 AND org_id IS NULL`,
      [input.environment,input.occurrenceId,input.orgId]);
    const totals = await client.query<{ occurrences: string; workspaces: string; start: Date; end: Date }>(
      `SELECT count(*) AS occurrences, count(DISTINCT org_id) AS workspaces,
       now()-interval '30 minutes' AS start, now() AS end FROM operator_incident_events
       WHERE environment=$1 AND fingerprint=$2 AND created_at >= now()-interval '30 minutes'`,
      [input.environment,input.fingerprint]);
    const row = totals.rows[0]!;
    const counts = { occurrences: Number(row.occurrences), sinceLastNotice: Number(row.occurrences),
      affectedWorkspaces: Number(row.workspaces), windowStart: row.start.toISOString(), windowEnd: row.end.toISOString() };
    if (!inserted.rowCount) return { notice: "duplicate", ...counts };
    if (!input.notificationsEnabled || input.severity === "quality") return { notice: "suppressed", ...counts };
    const previous = await client.query<{ due: boolean }>(
      `SELECT next_notice_at <= now() AS due FROM operator_incident_notices WHERE environment=$1 AND notice_key=$2`,
      [input.environment,input.fingerprint]);
    if (previous.rows[0]?.due === false) return { notice: "suppressed", ...counts };
    // A transient-class problem earns its first notice only after repeating
    // inside the receipt window; each blip is still recorded as an event.
    if (previous.rowCount === 0 && input.noticeAfterOccurrences !== undefined
      && counts.occurrences < input.noticeAfterOccurrences) return { notice: "suppressed", ...counts };
    // Critical incidents have their own allowance. Ten distinct problems per
    // five minutes per severity; a noisy ordinary problem cannot spend it.
    const budget = await client.query(
      `INSERT INTO operator_incident_notices (environment,notice_key,next_notice_at) VALUES ($1,$2,now()+interval '5 minutes')
       ON CONFLICT (environment,notice_key) DO UPDATE SET
         occurrences=CASE WHEN operator_incident_notices.next_notice_at <= now() THEN 1 ELSE operator_incident_notices.occurrences+1 END,
         next_notice_at=CASE WHEN operator_incident_notices.next_notice_at <= now() THEN EXCLUDED.next_notice_at ELSE operator_incident_notices.next_notice_at END
       WHERE operator_incident_notices.next_notice_at <= now() OR operator_incident_notices.occurrences < 10 RETURNING notice_key`,
      [input.environment,`budget:${input.severity}`]);
    if (!budget.rowCount) return { notice: "suppressed", ...counts };
    await client.query(
      `INSERT INTO operator_incident_notices (environment,notice_key,next_notice_at) VALUES ($1,$2,now()+interval '30 minutes')
       ON CONFLICT (environment,notice_key) DO UPDATE SET next_notice_at=EXCLUDED.next_notice_at`,
      [input.environment,input.fingerprint]);
    return { notice: previous.rowCount ? "summary" : "first", ...counts };
  });
}

/** One aggregate for the previous UTC day, fenced across scheduler replicas. */
export async function claimOperatorQualityDigest(environment: string): Promise<Array<{
  failureCode: string; operation: string; occurrences: number; affectedWorkspaces: number; windowStart: string; windowEnd: string;
}>> {
  return withControlPlaneTransaction(async client => {
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`operator-incidents:${environment}`]);
    const result = await client.query<{ failure_code: string; operation: string; occurrences: string; workspaces: string; start: Date; end: Date }>(
      `SELECT failure_code,operation,count(*) AS occurrences,count(DISTINCT org_id) AS workspaces,
        date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'-interval '1 day' AS start,
        date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS end
       FROM operator_incident_events WHERE environment=$1 AND severity='quality'
        AND created_at >= date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'-interval '1 day'
        AND created_at < date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       GROUP BY failure_code,operation ORDER BY count(*) DESC, failure_code,operation`, [environment]);
    await pruneIncidentMetadata(client, environment);
    if (!result.rowCount) return [];
    const claim = await client.query(
      `INSERT INTO operator_incident_notices (environment,notice_key,next_notice_at)
       VALUES ($1,$2,now()+interval '2 days') ON CONFLICT DO NOTHING RETURNING notice_key`,
      [environment,`quality:${result.rows[0]!.end.toISOString()}`]);
    return claim.rowCount ? result.rows.map(row => ({ failureCode: row.failure_code, operation: row.operation,
      occurrences: Number(row.occurrences), affectedWorkspaces: Number(row.workspaces), windowStart: row.start.toISOString(), windowEnd: row.end.toISOString() })) : [];
  });
}
