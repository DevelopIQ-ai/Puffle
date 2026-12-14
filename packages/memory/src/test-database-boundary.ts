/** Also protect direct node --test / tsx --test invocations which bypass npm scripts. */
export function assertTestDatabaseBoundary(): void {
  if (!process.env.NODE_TEST_CONTEXT) return;
  if (!/^puffle_test_[a-f0-9]{24}$/.test(process.env.PUFFLE_TEST_DATABASE_SESSION ?? "")) {
    throw new Error("Database tests must run through scripts/isolated-tests.mjs");
  }
  for (const key of ["MEMORY_POSTGRES_URL", "CONTROL_PLANE_POSTGRES_URL", "TENANT_POSTGRES_ADMIN_URL"]) {
    const value = process.env[key];
    if (!value) continue;
    const url = new URL(value);
    if ((!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !(process.env.CI === 'true' && url.hostname === 'postgres'))
      || [...url.searchParams.keys()].some(k => k !== "sslmode")) {
      throw new Error(`${key}: automated tests require isolated local Postgres`);
    }
  }
}

/**
 * A test process cannot exit while a pool still holds idle connections, so
 * every file that touches the database would otherwise wait out the full
 * production idle timeout before ending. The launcher sets a short value for
 * test runs. It only applies inside a node test process, never in production.
 */
export function databasePoolIdleMs(productionMs: number): number {
  if (!process.env.NODE_TEST_CONTEXT) return productionMs;
  const override = Number(process.env.PUFFLE_TEST_POOL_IDLE_MS);
  return Number.isInteger(override) && override > 0 ? override : productionMs;
}

/**
 * A test that proves work outlives a database limit would otherwise wait the
 * full production limit. Inside a node test process only, `name` may lower
 * the limit; it can never raise it, and production always uses its value.
 */
export function testLoweredLimitMs(productionMs: number, name: "PUFFLE_TEST_IDLE_IN_TRANSACTION_MS" | "PUFFLE_TEST_CONNECTION_TIMEOUT_MS" | "PUFFLE_TEST_LOCK_TIMEOUT_MS"): number {
  if (!process.env.NODE_TEST_CONTEXT) return productionMs;
  const override = Number(process.env[name]);
  return Number.isInteger(override) && override > 0 && override < productionMs ? override : productionMs;
}
