// eve build only prewarms sandbox templates for Vercel deploys. Self-hosted
// servers fail the first bash tool call with SandboxTemplateNotProvisionedError
// until the local backend's template (docker image or microsandbox snapshot)
// exists, so provision it as a build step.
// Set EVE_SKIP_SANDBOX_PREWARM=1 to defer prewarming to server start, for
// build contexts with no sandbox backend (e.g. docker image builds).
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (process.env.EVE_SKIP_SANDBOX_PREWARM === "1") {
  console.log("[prewarm] skipped (EVE_SKIP_SANDBOX_PREWARM=1)");
  process.exit(0);
}

const require = createRequire(import.meta.url);
const prewarmPath = require.resolve(
  "eve/package.json"
).replace(/package\.json$/, "dist/src/execution/sandbox/prewarm.js");
const { prewarmAppSandboxes } = await import(pathToFileURL(prewarmPath));

const appRoot = existsSync(join(process.cwd(), ".output", ".eve", "compile"))
  ? join(process.cwd(), ".output")
  : process.cwd();

await prewarmAppSandboxes({
  appRoot,
  log: (message) => console.log(`[prewarm] ${message}`),
});
