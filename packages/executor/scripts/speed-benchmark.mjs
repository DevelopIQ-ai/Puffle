/** Synthetic read-only comparison. Requires a disposable Postgres server and test runner. */
import pg from "pg";
import { performance } from "node:perf_hooks";
import { Effect } from "effect";
import { cloudflareRunnerRuntime, openTenantExecutor } from "../src/index.ts";
import { closeTenantExecutorDatabases } from "../src/database.ts";

const server = process.env.EXECUTOR_TEST_POSTGRES_URL;
const runner = { url: process.env.EXECUTOR_TEST_RUNNER_URL, token: process.env.EXECUTOR_TEST_RUNNER_TOKEN };
if (!server || !runner.url || !runner.token) throw new Error("A disposable Executor test database and runner are required");
const name = `executor_speed_${process.pid}`;
const admin = new pg.Client({ connectionString: `${server}/postgres` });
await admin.connect();
await admin.query(`create database ${name}`);
const options = { orgId: name, subject: "benchmark", database: { url: `${server}/${name}`, ssl: false }, credentialKey: "ef".repeat(32) };
const results = [];
let slug;
try {
  const setup = await openTenantExecutor({ ...options, runtime: cloudflareRunnerRuntime(runner) });
  try {
    for (let i = 0; i < 8; i++) {
      const { app } = await setup.executor.apps.deploy({ owner: "benchmark", name: `Service ${i}`, files: [{ path: "index.ts", content:
        'import { defineApp, object, query } from "apps"; export default defineApp({ accounts: {} }, { queries: { read: query({ input: object({}) }, async () => ({ count: 4 })) } });' }] });
      if (i === 0) slug = app.slug;
    }
  } finally { await setup.close(); }
  for (const lazyBuilds of [false, true]) for (const focused of [false, true]) {
    let buildReads = 0;
    const runtime = input => cloudflareRunnerRuntime({ ...runner, lazyBuilds })({ ...input,
      blobs: { ...input.blobs, get: key => input.blobs.get(key).pipe(Effect.tap(() => Effect.sync(() => { if (key.startsWith("bld_")) buildReads++; }))) },
    });
    const tenant = await openTenantExecutor({ ...options, runtime });
    try {
      const code = focused ? `return await tools[${JSON.stringify(slug)}].queries.read({});`
        : `const catalog = tools; return await catalog[${JSON.stringify(slug)}].queries.read({});`;
      const start = performance.now();
      const cold = await tenant.execute(code);
      const coldMs = performance.now() - start;
      if (!cold.execution.ok || cold.execution.value.count !== 4) throw new Error(JSON.stringify(cold));
      buildReads = 0;
      const times = [];
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        const result = await tenant.execute(code);
        times.push(performance.now() - start);
        if (!result.execution.ok || result.execution.value.count !== 4) throw new Error(JSON.stringify(result));
      }
      times.sort((a, b) => a - b);
      results.push({ transport: lazyBuilds ? "on-demand" : "inline", discovery: focused ? "focused" : "eager", firstCallMs: Math.round(coldMs), warmP50Ms: Math.round(times[4]), warmP95Ms: Math.round(times[9]), warmBuildReads: buildReads, samples: times.length });
    } finally { await tenant.close(); }
  }
  const runtimeName = new URL(runner.url).hostname === "127.0.0.1" ? "local workerd" : "remote Cloudflare worker";
  console.log(JSON.stringify({ environment: `local Postgres and ${runtimeName}, eight synthetic apps, no model or external provider`, results }, null, 2));
} finally {
  await closeTenantExecutorDatabases();
  await admin.query(`drop database ${name} with (force)`);
  await admin.end();
}
