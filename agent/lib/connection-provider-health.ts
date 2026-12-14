import { query } from "@puffle/memory";
import type { ProviderCallFailure, ProviderCallTarget } from "@puffle/executor";
import { withOrgScope, type OrgCaller, type OrgScopedContext } from "./org.ts";

export interface ConnectionProviderHealth {
  reason: ProviderCallFailure["reason"];
  authenticationRejected: boolean;
  httpStatus?: number;
  checkedAt: string;
}

interface HealthRow {
  identity: string;
  generation: string;
  started_at: string;
  reason: ConnectionProviderHealth["reason"] | null;
  authentication_rejected: boolean;
  http_status: number | null;
  observed_at: Date | null;
}

const context = (caller: OrgCaller): OrgScopedContext => ({ session: { auth: { current: {
  principalId: caller.principalId, principalType: caller.principalType,
  attributes: { orgId: caller.orgId, ...(caller.clerkUserId === undefined ? {} : { clerkUserId: caller.clerkUserId }) },
} } } });

/** Captured before dispatch so a late failure cannot reject newly saved credentials. */
export async function observeProviderCall(caller: OrgCaller, target: ProviderCallTarget) {
  const identities = target.accountIds.map(id => `${target.profileId}:${id}`);
  // Runs before every provider call. The row exists after an account's first
  // call, so one statement inserts any missing identity and returns every
  // generation, with no transaction around it. A row a concurrent first call
  // committed after this statement's snapshot is read once more.
  const select = `SELECT identity,generation,clock_timestamp()::text AS started_at
    FROM executor_provider_health WHERE org_id=$1 AND integration=$2 AND identity=ANY($3::text[])`;
  const captured = !identities.length ? [] : await withOrgScope(context(caller), async () => {
    const rows = await query<HealthRow>(`WITH inserted AS (
        INSERT INTO executor_provider_health (org_id,integration,identity)
        SELECT $1,$2,identity FROM unnest($3::text[]) AS identity
        ON CONFLICT DO NOTHING
        RETURNING identity,generation
      )
      SELECT identity,generation,clock_timestamp()::text AS started_at FROM inserted
      UNION ALL
      SELECT identity,generation,clock_timestamp()::text AS started_at
        FROM executor_provider_health
       WHERE org_id=$1 AND integration=$2 AND identity=ANY($3::text[])
         AND identity NOT IN (SELECT identity FROM inserted)`,
    [caller.orgId, target.connector, identities]);
    if (identities.every(identity => rows.some(row => row.identity === identity))) return rows;
    return query<HealthRow>(select, [caller.orgId, target.connector, identities]);
  });
  return async (failure: ProviderCallFailure): Promise<void> => {
    const identity = `${target.profileId}:${failure.accountId}`;
    const row = captured.find(item => item.identity === identity);
    if (row === undefined) return;
    await withOrgScope(context(caller), () => query(`UPDATE executor_provider_health
      SET reason=$5,http_status=$6,observed_at=$7,recorded_at=clock_timestamp(),
        authentication_rejected=authentication_rejected OR $5='unauthorized',
        authentication_verified_at=CASE WHEN $5='unauthorized' THEN NULL ELSE authentication_verified_at END
      WHERE org_id=$1 AND integration=$2 AND identity=$3 AND generation=$4
        AND (observed_at IS NULL OR observed_at<=$7)`,
    [caller.orgId, target.connector, identity, row.generation, failure.reason,
      failure.status ?? null, row.started_at]));
  };
}

/** Called only after the secure flow has successfully saved credentials.
 * `authenticationVerified` records that setup reached the provider with these
 * credentials on an endpoint that refuses unauthenticated requests. */
export async function resetProviderHealth(caller: OrgCaller, integration: string, identity: string,
  options: { authenticationVerified?: boolean } = {}): Promise<void> {
  await withOrgScope(context(caller), () => query(`INSERT INTO executor_provider_health (org_id,integration,identity,authentication_verified_at)
    VALUES ($1,$2,$3,CASE WHEN $4::boolean THEN now() END) ON CONFLICT (org_id,integration,identity) DO UPDATE
    SET generation=executor_provider_health.generation+1,authentication_rejected=FALSE,reason=NULL,http_status=NULL,observed_at=NULL,recorded_at=NULL,
      authentication_verified_at=EXCLUDED.authentication_verified_at`,
  [caller.orgId, integration, identity, options.authenticationVerified === true]));
}

/** Accounts whose current credentials setup verified and no call has rejected since. */
export async function verifiedProviderAuthentication(caller: OrgCaller): Promise<Set<string>> {
  const result = await withOrgScope(context(caller), () => query<{ integration: string; identity: string }>(
    `SELECT integration,identity FROM executor_provider_health
     WHERE org_id=$1 AND authentication_verified_at IS NOT NULL AND NOT authentication_rejected`, [caller.orgId]));
  return new Set(result.map(row => `${row.integration}\0${row.identity}`));
}

export async function providerHealth(caller: OrgCaller): Promise<Map<string, ConnectionProviderHealth>> {
  const result = await withOrgScope(context(caller), () => query<HealthRow & { integration: string }>(
    `SELECT integration,identity,reason,authentication_rejected,http_status,observed_at FROM executor_provider_health
     WHERE org_id=$1 AND reason IS NOT NULL`, [caller.orgId]));
  return new Map(result.flatMap(row => row.reason === null || row.observed_at === null ? [] : [[
    `${row.integration}\0${row.identity}`, { reason: row.reason, authenticationRejected: row.authentication_rejected,
      ...(row.http_status === null ? {} : { httpStatus: row.http_status }),
      checkedAt: row.observed_at.toISOString() },
  ] as const]));
}
