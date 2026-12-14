/** Durable admission for rollback. Leases never expire or disappear on process restart. */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Effect, Exit, Scope } from "effect";
import { SqlClient } from "effect/unstable/sql";
import type { TenantDatabase } from "./tenant.ts";
import { tenantDatabaseServices } from "./database.ts";

export interface TenantAdmissionOptions {
  /** From verified route auth, or a trusted operator's verified control-plane binding. */
  readonly orgId: string;
  readonly database: TenantDatabase;
}
export interface TenantAdmissionProof {
  readonly orgId: string;
  readonly state: "open" | "frozen";
  readonly fenceId: string | null;
  readonly epoch: number;
  readonly activeLeases: number;
}
export interface TenantAdmissionFence {
  readonly fenceId: string;
  readonly epoch: number;
}
export interface TenantAdmissionLeaseProof extends TenantAdmissionFence {
  readonly orgId: string;
  readonly leaseId: string;
}

const checkedOrg = (orgId: string) => {
  if (!orgId) throw new Error("executor admission needs a verified org");
  return orgId;
};
const gateRow = (sql: SqlClient.SqlClient, orgId: string) => Effect.gen(function* () {
  yield* sql`insert into puffle_executor_admission (org_id) values (${orgId}) on conflict do nothing`;
  const rows = yield* sql<{ state: "open" | "frozen"; fence_id: string | null; epoch: string | number }>`
    select state, fence_id, epoch from puffle_executor_admission where org_id=${orgId} for update`;
  const row = rows[0];
  if (!row) throw new Error("executor admission row missing");
  return row;
});

/**
 * Ordinary admission in one statement each way. The upsert takes the same gate
 * row lock as `gateRow`, so it still serializes with freeze, drain proof and
 * resume, and a frozen gate inserts no lease. It saves eight round trips on
 * every opened executor, which every connection read pays.
 */
const openLease = (sql: SqlClient.SqlClient, orgId: string) => Effect.gen(function* () {
  const leaseId = randomUUID();
  const rows = yield* sql<{ state: "open" | "frozen" | null; leased: string | number }>`
    with gate as (
      insert into puffle_executor_admission (org_id) values (${orgId})
      on conflict (org_id) do update set org_id = excluded.org_id
      returning state, epoch
    ), lease as (
      insert into puffle_executor_admission_leases (org_id, lease_id, epoch)
      select ${orgId}, ${leaseId}, epoch from gate where state = 'open'
      returning lease_id
    )
    select (select state from gate) as state, (select count(*) from lease) as leased`;
  const row = rows[0];
  if (!row?.state) throw new Error("executor admission row missing");
  if (row.state !== "open" || Number(row.leased) !== 1) throw new Error("executor migration admission fence mismatch");
  return leaseId;
});
const closeLease = (sql: SqlClient.SqlClient, orgId: string, leaseId: string) => Effect.gen(function* () {
  const deleted = yield* sql`
    with gate as (select org_id from puffle_executor_admission where org_id=${orgId} for update)
    delete from puffle_executor_admission_leases
    where org_id=${orgId} and lease_id=${leaseId} and exists (select 1 from gate)
    returning lease_id`;
  if (deleted.length !== 1) throw new Error("executor admission lease missing on release");
});

/** Acquire before SDK construction. Release only after every owned execution scope closes. */
export const scopedTenantAdmission = (sql: SqlClient.SqlClient, orgId: string, fence?: TenantAdmissionFence) => {
  checkedOrg(orgId);
  if (fence === undefined) {
    return Effect.acquireRelease(openLease(sql, orgId), (leaseId) => closeLease(sql, orgId, leaseId).pipe(Effect.orDie));
  }
  return Effect.acquireRelease(
    sql.withTransaction(Effect.gen(function* () {
      const row = yield* gateRow(sql, orgId);
      if (fence === undefined ? row.state !== "open" :
          row.state !== "frozen" || row.fence_id !== fence.fenceId || Number(row.epoch) !== fence.epoch)
        throw new Error("executor migration admission fence mismatch");
      if (fence !== undefined) {
        const counts = yield* sql<{ count: string | number }>`select count(*) as count
          from puffle_executor_admission_leases where org_id=${orgId}`;
        if (Number(counts[0]?.count) !== 0) throw new Error("executor frozen writer needs a drained fence");
      }
      const leaseId = randomUUID();
      yield* sql`insert into puffle_executor_admission_leases (org_id, lease_id, epoch)
        values (${orgId}, ${leaseId}, ${row.epoch})`;
      return leaseId;
    })),
    (leaseId, exit) => {
      // An uncertain privileged restore must never look drained after failure.
      // Persist its lease for explicit reconciliation; normal settled requests can release.
      if (fence !== undefined && Exit.isFailure(exit)) return Effect.void;
      return sql.withTransaction(Effect.gen(function* () {
      // Serialize with freeze, drain proof and resume, including on scope shutdown.
      yield* gateRow(sql, orgId);
      const deleted = yield* sql`delete from puffle_executor_admission_leases
        where org_id=${orgId} and lease_id=${leaseId} returning lease_id`;
      if (deleted.length !== 1) throw new Error("executor admission lease missing on release");
      })).pipe(Effect.orDie);
    },
  );
};

const withDatabase = <A, E>(options: TenantAdmissionOptions, work: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, Scope.Scope>) => {
  checkedOrg(options.orgId);
  const host = new URL(options.database.url).hostname;
  if (options.database.ssl === false && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)
      && process.env.MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS !== "1")
    throw new Error("executor admission database needs TLS off loopback");
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const services = yield* tenantDatabaseServices(options.orgId, options.database);
    const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(services));
    return yield* work(sql).pipe(Effect.provideContext(services));
  })));
};

/** External credential renewal must hold the same admission through remote work and persistence. */
export const withTenantExecutorAdmission = <A>(options: TenantAdmissionOptions, work: () => Promise<A>, fence?: TenantAdmissionFence): Promise<A> => {
  // Effect fibers must retain the verified caller's async database context.
  const boundWork = AsyncLocalStorage.bind(work);
  return withDatabase(options, (sql) => Effect.gen(function* () {
    yield* scopedTenantAdmission(sql, options.orgId, fence);
    return yield* Effect.tryPromise({ try: boundWork, catch: (error) => error }).pipe(Effect.uninterruptible);
  }));
};

const proof = (sql: SqlClient.SqlClient, orgId: string) => Effect.gen(function* () {
  const row = yield* gateRow(sql, orgId);
  const counts = yield* sql<{ count: string | number }>`select count(*) as count
    from puffle_executor_admission_leases where org_id=${orgId}`;
  const epoch = Number(row.epoch);
  const activeLeases = Number(counts[0]?.count);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(activeLeases))
    throw new Error("invalid executor admission proof");
  return { orgId, state: row.state, fenceId: row.fence_id, epoch, activeLeases } satisfies TenantAdmissionProof;
});

export const readTenantExecutorAdmission = (options: TenantAdmissionOptions): Promise<TenantAdmissionProof> =>
  withDatabase(options, (sql) => sql.withTransaction(proof(sql, options.orgId)));

export const freezeTenantExecutorAdmission = (options: TenantAdmissionOptions): Promise<TenantAdmissionProof> =>
  withDatabase(options, (sql) => sql.withTransaction(Effect.gen(function* () {
    const row = yield* gateRow(sql, options.orgId);
    if (row.state !== "open") throw new Error("executor admission already frozen; retain its original fence");
    yield* sql`update puffle_executor_admission set state='frozen', fence_id=${randomUUID()}, epoch=epoch+1
      where org_id=${options.orgId}`;
    return yield* proof(sql, options.orgId);
  })));

export const resumeTenantExecutorAdmission = (options: TenantAdmissionOptions, fence: TenantAdmissionFence): Promise<void> =>
  withDatabase(options, (sql) => sql.withTransaction(Effect.gen(function* () {
    const current = yield* proof(sql, options.orgId);
    if (current.state !== "frozen" || current.fenceId !== fence.fenceId || current.epoch !== fence.epoch || current.activeLeases !== 0)
      throw new Error("executor admission resume needs its exact drained fence");
    yield* sql`update puffle_executor_admission set state='open', fence_id=null where org_id=${options.orgId}`;
  })));

/** The lease lives in a separate scope, released only after successful SDK shutdown. */
export const acquireTenantExecutorAdmission = async (options: TenantAdmissionOptions, fence?: TenantAdmissionFence): Promise<{ release: (outcome?: "settled" | "uncertain") => Promise<void>; assertOwnedFence: () => Promise<TenantAdmissionLeaseProof> }> => {
  checkedOrg(options.orgId);
  if (fence !== undefined && (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(fence.fenceId)
      || !Number.isSafeInteger(fence.epoch) || fence.epoch < 1))
    throw new Error("executor migration admission needs a reviewed fence");
  const scope = Effect.runSync(Scope.make());
  let closed = false;
  let readOwned: (() => Promise<TenantAdmissionLeaseProof>) | undefined;
  try {
    await Effect.runPromise(Effect.gen(function* () {
      const services = yield* tenantDatabaseServices(options.orgId, options.database);
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(services));
      const leaseId = yield* scopedTenantAdmission(sql, options.orgId, fence).pipe(Effect.provideContext(services));
      readOwned = () => Effect.runPromise(sql.withTransaction(Effect.gen(function* () {
        if (closed || fence === undefined) throw new Error("executor migration trial admission is not active");
        const rows = yield* sql<{ state: string; fence_id: string | null; epoch: string | number }>`
          select state,fence_id,epoch from puffle_executor_admission where org_id=${options.orgId} for update`;
        const row = rows[0];
        if (!row || row.state !== "frozen" || row.fence_id !== fence.fenceId || Number(row.epoch) !== fence.epoch)
          throw new Error("executor migration trial owned fence mismatch");
        const leases = yield* sql<{ lease_id: string; epoch: string | number }>`
          select lease_id,epoch from puffle_executor_admission_leases where org_id=${options.orgId}`;
        if (leases.length !== 1 || leases[0]?.lease_id !== leaseId || Number(leases[0]?.epoch) !== fence.epoch || closed)
          throw new Error("executor migration trial owned lease mismatch");
        return { orgId: options.orgId, fenceId: fence.fenceId, epoch: fence.epoch, leaseId };
      })).pipe(Effect.provideContext(services), Scope.provide(scope)));
    }).pipe(Scope.provide(scope)));
    return { assertOwnedFence: () => {
      if (closed || fence === undefined || readOwned === undefined)
        return Promise.reject(new Error("executor migration trial admission is not active"));
      return readOwned();
    }, release: (outcome = "settled") => {
      closed = true;
      return Effect.runPromise(Scope.close(scope,
        fence !== undefined && outcome === "uncertain" ? Exit.fail(new Error("executor migration trial outcome uncertain")) : Exit.void));
    } };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
};
