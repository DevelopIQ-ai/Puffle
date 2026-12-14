/** Own a real runner for compatibility checks; every test uses disposable tenant databases. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.EXECUTOR_TEST_POSTGRES_URL) throw new Error("EXECUTOR_TEST_POSTGRES_URL must name a disposable test server");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const directory = mkdtempSync(path.join(tmpdir(), "puffle-speed-runner-"));
const token = randomBytes(32).toString("hex");
const runner = spawn(process.execPath, ["packages/executor/runner/serve.ts", "--token", token, "--directory", directory], {
  cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"],
});
let diagnostics = "";
runner.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-8_000); });
try {
  const url = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Runner startup timed out: ${diagnostics}`)), 30_000);
    runner.once("exit", code => { clearTimeout(timer); reject(new Error(`Runner exited ${code}: ${diagnostics}`)); });
    runner.stdout.on("data", chunk => {
      output = (output + chunk).slice(-8_000);
      const ready = output.match(/ready (http:\/\/127\.0\.0\.1:\d+)/);
      if (ready) { clearTimeout(timer); resolve(ready[1]); }
    });
  });
  const tests = spawn(process.execPath, ["--test",
    "packages/executor/test/cloudflare-runtime.test.mjs", "packages/executor/test/tenant.test.mjs",
    "packages/executor/test/lazy-runner.test.mjs", "packages/executor/test/dist.test.mjs",
    "vendor/executor/packages/mcp/test/scoped-discovery.test.ts", "vendor/executor/packages/mcp/test/paths.test.ts",
    "vendor/executor/packages/mcp/test/resume.test.ts",
  ], { cwd: root, stdio: "inherit", env: { ...process.env, EXECUTOR_TEST_RUNNER_URL: url, EXECUTOR_TEST_RUNNER_TOKEN: token } });
  process.exitCode = await new Promise((resolve, reject) => {
    tests.once("error", reject);
    tests.once("exit", code => resolve(code ?? 1));
  });
} finally {
  try { process.kill(-runner.pid, "SIGTERM"); } catch { /* Already stopped. */ }
  await new Promise(resolve => { if (runner.exitCode !== null || runner.signalCode !== null) resolve(); else runner.once("exit", resolve); });
  rmSync(directory, { recursive: true, force: true });
}
