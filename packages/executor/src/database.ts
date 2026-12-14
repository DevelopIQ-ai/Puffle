/** Reuse database infrastructure, never member execution state or credentials. */
import { PgClient } from "@effect/sql-pg";
import { Effect, Exit, Layer, Redacted, Scope } from "effect";
import type { TenantDatabase } from "./tenant.ts";
import { ensurePuffleExecutorSchema } from "./schema.ts";

// A tool call after a short pause used to find its pool retired and paid a new
// TLS connection plus the schema transaction again. Keep an idle pool for two
// minutes; the driver still closes each idle connection after 30 seconds.
const IDLE_MS = 120_000;
const MAX_IDLE_POOLS = 32;
// The Puffle tables are created with `if not exists` and never altered, so one
// successful apply per database per process is enough. A reopened pool skips
// the advisory lock and the DDL round trips.
const appliedSchemas = new Set<string>();
const openDatabase = async (database: TenantDatabase) => {
  const scope = Effect.runSync(Scope.make());
  try {
    const services = await Effect.runPromise(Layer.build(PgClient.layer({
      url: Redacted.make(database.url), maxConnections: 2,
      applicationName: "puffle-executor", idleTimeout: "30 seconds",
      ssl: database.ssl === false ? false : { ...database.ssl },
    })).pipe(Scope.provide(scope)));
    const schemaKey = JSON.stringify([database.url, database.ssl]);
    if (!appliedSchemas.has(schemaKey)) {
      await Effect.runPromise(ensurePuffleExecutorSchema.pipe(Effect.provideContext(services)));
      appliedSchemas.add(schemaKey);
    }
    return { services, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
};
type Database = Awaited<ReturnType<typeof openDatabase>>;
interface Entry {
  readonly ready: Promise<Database>;
  users: number;
  timer?: ReturnType<typeof setTimeout>;
}
const databases = new Map<string, Entry>();
const migrations = new WeakMap<object, Promise<void>>();

const retire = async (key: string, entry: Entry) => {
  if (entry.users !== 0 || databases.get(key) !== entry) return;
  databases.delete(key);
  clearTimeout(entry.timer);
  await entry.ready.then(database => database.close(), () => undefined);
};

/** The full verified database binding and TLS configuration are part of ownership. */
const acquire = async (orgId: string, database: TenantDatabase) => {
  const key = JSON.stringify([orgId, database.url, database.ssl]);
  let entry = databases.get(key);
  if (!entry) {
    entry = { ready: openDatabase(database), users: 0 };
    databases.set(key, entry);
  }
  clearTimeout(entry.timer);
  entry.users++;
  try {
    const opened = await entry.ready;
    const owned = entry;
    return { services: opened.services, release: async () => {
      if (--owned.users !== 0) return;
      owned.timer = setTimeout(() => {
        void retire(key, owned).catch(() => console.error("executor database close failed"));
      }, IDLE_MS);
      owned.timer.unref();
      const idle = [...databases].filter(([, value]) => value.users === 0);
      for (const [oldKey, old] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_POOLS))) {
        await retire(oldKey, old);
      }
    } };
  } catch (error) {
    entry.users--;
    if (databases.get(key) === entry) databases.delete(key);
    throw error;
  }
};

/** Each request retains its own scope and admission lease over a shared SQL pool. */
export const tenantDatabaseServices = (orgId: string, database: TenantDatabase) =>
  Effect.acquireRelease(
    Effect.tryPromise({ try: () => acquire(orgId, database), catch: error => error }),
    handle => Effect.promise(handle.release),
  ).pipe(Effect.map(handle => handle.services));

/** Called only after durable admission, so a frozen workspace cannot run migrations. */
export const migrateTenantStorage = (services: object, migrate: Effect.Effect<void, unknown>) =>
  Effect.tryPromise({ try: async () => {
    let ready = migrations.get(services);
    if (!ready) {
      ready = Effect.runPromise(migrate);
      migrations.set(services, ready);
      void ready.catch(() => { if (migrations.get(services) === ready) migrations.delete(services); });
    }
    await ready;
  }, catch: error => error });

/** Shutdown/test cleanup refuses to interrupt active execution or admission owners. */
export const closeTenantExecutorDatabases = async () => {
  if ([...databases.values()].some(entry => entry.users !== 0)) throw new Error("executor databases still in use");
  await Promise.all([...databases].map(([key, entry]) => retire(key, entry)));
};
