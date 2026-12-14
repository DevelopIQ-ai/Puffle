/**
 * Build and deploy the connector runner Worker.
 *
 * The runner is Executor's own workerd entry Worker (compile and invoke over Cap'n Web,
 * Dynamic Workers through LOADER) plus a PublicFetch entrypoint that every connector
 * isolate's outbound fetch goes through. It is deployed with only the bindings puffle
 * uses: no Durable Objects and no Workflows, so no customer data lives on Cloudflare.
 *
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... PUFFLE_EXECUTOR_RUNNER_TOKEN=... \
 *     node runner/deploy.ts [--name puffle-executor-runner] [--dry-run]
 *
 * The API token needs Workers Scripts: Edit. The runner token is the bearer puffle sends;
 * it authorizes compute only and belongs in Infisical beside the runner URL.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { bundleWorkerdHost } from "../../../vendor/executor/packages/sdk/src/implementation/workerd-bundle.ts";

const COMPATIBILITY_DATE = "2026-07-30";
const MAIN = "puffle-runner.js";

const argument = (flag: string) => {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
};
const name = argument("--name") ?? "puffle-executor-runner";
const dryRun = process.argv.includes("--dry-run");

const required = (key: string) => {
  const value = process.env[key];
  if (value === undefined || value.length === 0) throw new Error(`${key} is not set`);
  return value;
};

// Every connector isolate's global fetch leaves through here: the one place to add
// destination policy or logging without touching connector code.
const wrapper = `import runner from "./main.js";
import { WorkerEntrypoint } from "cloudflare:workers";
export default runner;
export class PublicFetch extends WorkerEntrypoint {
  fetch(request) {
    return fetch(request);
  }
}
`;

const mimeType = (type: string) => {
  switch (type) {
    case "ESModule":
      return "application/javascript+module";
    case "Wasm":
      return "application/wasm";
    default:
      throw new Error(`unsupported runner module type ${type}`);
  }
};

const modules = await Effect.runPromise(bundleWorkerdHost.pipe(Effect.provide(NodeServices.layer)));

const form = new FormData();
let bytes = 0;
const add = (moduleName: string, content: string | Uint8Array, type: string) => {
  // A fresh copy is backed by a plain ArrayBuffer, which Blob requires.
  const body = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
  bytes += body.byteLength;
  form.append(moduleName, new Blob([body], { type }), moduleName);
};
add(MAIN, wrapper, "application/javascript+module");
for (const module of modules) {
  // The upload API has no JSON module type; an ES module default export imports the same.
  if (module.type === "Json") add(module.name, `export default ${module.content};\n`, mimeType("ESModule"));
  else add(module.name, module.content as string | Uint8Array, mimeType(module.type));
}
console.log(`${modules.length + 1} modules, ${(bytes / 1024 / 1024).toFixed(1)} MB`);

if (dryRun) process.exit(0);

const account = required("CLOUDFLARE_ACCOUNT_ID");
const apiToken = required("CLOUDFLARE_API_TOKEN");
const runnerToken = required("PUFFLE_EXECUTOR_RUNNER_TOKEN");
if (runnerToken.length < 32) throw new Error("PUFFLE_EXECUTOR_RUNNER_TOKEN must be at least 32 characters");

form.append(
  "metadata",
  new Blob(
    [
      JSON.stringify({
        main_module: MAIN,
        compatibility_date: COMPATIBILITY_DATE,
        compatibility_flags: ["nodejs_compat"],
        bindings: [
          { type: "worker_loader", name: "LOADER" },
          { type: "secret_text", name: "AUTH", text: runnerToken },
          { type: "json", name: "APPS_PRIVATE_FETCH", json: false },
          { type: "service", name: "PUBLIC_FETCH", service: name, entrypoint: "PublicFetch" },
        ],
        observability: { enabled: true },
      }),
    ],
    { type: "application/json" },
  ),
);

const api = `https://api.cloudflare.com/client/v4/accounts/${account}/workers`;
const call = async (path: string, init: RequestInit) => {
  const response = await fetch(`${api}${path}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${apiToken}` },
  });
  const body = (await response.json()) as { success: boolean; errors?: unknown; result?: unknown };
  if (!body.success) throw new Error(`${path}: ${JSON.stringify(body.errors)}`);
  return body.result;
};

await call(`/scripts/${name}`, { method: "PUT", body: form });
await call(`/scripts/${name}/subdomain`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ enabled: true, previews_enabled: false }),
});
const { subdomain } = (await call("/subdomain", { method: "GET" })) as { subdomain: string };
console.log(`deployed https://${name}.${subdomain}.workers.dev`);
