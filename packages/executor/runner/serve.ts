/**
 * Serve the connector runner Worker on loopback with a local workerd process.
 *
 * Same Worker deploy.ts uploads to Cloudflare: the bundled workerd host entry,
 * bound to LOADER, AUTH, APPS_PRIVATE_FETCH and a public-only PUBLIC_FETCH
 * egress service. It listens on 127.0.0.1. Unlike the remote runner, its local
 * app databases and workflows require a persistent directory. Self-host uses
 * --no-private-fetch; development tests
 * can use loopback fixtures without a Cloudflare account.
 *
 * The workerd process is spawned through Alchemy's local cloudflare-runtime
 * (the same layerLocalRuntime the vendored SDK uses for its own local host),
 * not a hand-rolled capnp config: its generated config terminates the capnweb
 * session inside a service-invoked worker, which is the only topology in which
 * workerd accepts dynamically loaded worker entrypoints over RPC.
 *
 *   node runner/serve.ts --token <32+ chars> [--directory ./.runner-work] [--no-private-fetch]
 * Shipped installations supply PUFFLE_EXECUTOR_RUNNER_TOKEN instead of argv.
 *
 * Prints `ready http://127.0.0.1:<port>` once workerd is accepting connections.
 * Unlike the deployed runner, APPS_PRIVATE_FETCH stays on so connector code in
 * dynamic workers can reach loopback fixtures; the PUBLIC_FETCH binding still
 * points at the public-only egress service for parity. --no-private-fetch
 * disables private and loopback access for shipped installations.
 */
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ConfigProvider, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/unstable/http";
import { memoryBlobStore } from "../../../vendor/executor/packages/sdk/src/blobs.ts";
import { bundleWorkerdHost } from "../../../vendor/executor/packages/sdk/src/implementation/workerd-bundle.ts";
import { workerdHostHandler } from "../../../vendor/executor/packages/sdk/src/implementation/workerd-client.ts";

const argument = (flag: string) => {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
};

const token = argument("--token") ?? process.env.PUFFLE_EXECUTOR_RUNNER_TOKEN;
if (token === undefined || token.length < 32) throw new Error("--token must be at least 32 characters");

const privateFetch = !process.argv.includes("--no-private-fetch");

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.resolve(here, "../../../vendor/executor");
const directory = argument("--directory") ?? mkdtempSync(path.join(tmpdir(), "puffle-runner-serve-"));
mkdirSync(directory, { recursive: true });

const { Runtime: LocalRuntime, layerLocalRuntime } = await import(
  "@alchemy.run/cloudflare-runtime/core"
);
const { DurableObjectNamespace, Json: JsonBinding, Loopback, WorkerLoader, Workflows } = await import(
  "@alchemy.run/cloudflare-runtime/core/bindings"
);
const AlchemyPlugin = await import("@alchemy.run/cloudflare-runtime/core/Plugin");
const { Internet, InternetLive } = await import("@alchemy.run/cloudflare-runtime/core/globals/Internet");

// Same public-only egress service the vendored workerdApps registers locally:
// PUBLIC_FETCH semantics on the runner ("fetch only public addresses") are
// exactly workerd's internet:public network.
const PUBLIC_EGRESS_SERVICE = "internet:public";
class PublicEgress extends AlchemyPlugin.Service<PublicEgress>()(
  "cloudflare-runtime/plugin/executor-public-egress",
) {}
const publicEgress = Layer.effect(
  PublicEgress,
  Effect.map(Internet, (internet) => ({
    services: [
      {
        name: PUBLIC_EGRESS_SERVICE,
        get network() {
          return {
            ...("network" in internet ? internet.network : undefined),
            allow: ["public"],
            deny: [],
          };
        },
      },
    ],
  })),
).pipe(Layer.provide(InternetLive));

const program = Effect.scoped(
  Effect.gen(function* () {
    const modules = yield* bundleWorkerdHost;
    // Dev-only: the host rewrites every server-side RPC failure to
    // "App runtime request failed"; drop the rewrite in the in-memory bundle
    // so failures in this process surface their real messages.
    for (const module of privateFetch ? modules : []) {
      if (module.name === "main.js" && module.type === "ESModule") {
        module.content = (module.content as string)
          .replace(
            'onSendError: () => new Error("App runtime request failed")',
            "onSendError: (e) => e",
          )
          .replaceAll(
            '() => new WorkflowFailure({ reason: "engine", retryable: true })',
            '(e) => (console.log("[runner-dbg]", e && (e.stack || e.message || e)), new WorkflowFailure({ reason: "engine", retryable: true }))',
          );
      }
    }
    const runtimeContext = yield* Layer.build(
      layerLocalRuntime({ directory }).pipe(
        Layer.provide(publicEgress),
        Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              CLOUDFLARE_RUNTIME_HOME: path.join(directory, "runtime"),
            }),
          ),
        ),
      ),
    );
    const handler = yield* workerdHostHandler({
      // Workflow host callbacks are unused by the runner's AppApi surface; the
      // backend that answers them lives in the tenant executor, not the runner.
      executor: Effect.never,
      blobs: memoryBlobStore(),
    });
    const engine = yield* LocalRuntime.pipe(Effect.provideContext(runtimeContext));
    const origin = yield* engine.start({
      name: "puffle-runner",
      compatibilityDate: "2026-07-30",
      compatibilityFlags: ["nodejs_compat"],
      modules,
      durableObjectNamespaces: [
        { className: "AppDataSupervisor", sql: true, uniqueKey: "executor-app-data" },
      ],
      workflows: [{ workflowName: "executor-app-workflows", className: "AppWorkflows" }],
      bindings: [
        WorkerLoader.local("LOADER"),
        DurableObjectNamespace.local({ binding: "DATA", className: "AppDataSupervisor" }),
        Workflows.local({
          binding: "RUNS",
          workflowName: "executor-app-workflows",
          className: "AppWorkflows",
        }),
        JsonBinding.local("AUTH", token),
        // Local fixtures need loopback; shipped installs pass --no-private-fetch.
        JsonBinding.local("APPS_PRIVATE_FETCH", privateFetch),
        Effect.succeed({
          name: "PUBLIC_FETCH",
          service: { name: PUBLIC_EGRESS_SERVICE },
        }),
        Loopback.local({ binding: "HOST", name: "executor-workflow-host", handler }),
      ],
      // workerd's own chatter belongs on stderr so `ready` stays parseable on stdout.
      logging: {
        verbose: privateFetch,
        onOutput: (chunk: Uint8Array | string) => {
          if (privateFetch) process.stderr.write(chunk.toString());
        },
      },
    }).pipe(Effect.provideContext(runtimeContext));
    console.log(`ready ${origin.href.replace(/\/$/, "")}`);
    yield* Effect.never;
  }),
);

await Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)));
