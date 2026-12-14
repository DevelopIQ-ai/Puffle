/**
 * Production connector runtime: compile and run connector code on the puffle runner
 * Worker (see runner/), which loads each connector into a Cloudflare Dynamic Worker.
 *
 * This is Executor's own workerd client with a remote transport. The runner is the
 * same entry Worker Executor runs under local workerd, reached over the internet with
 * a bearer token instead of on loopback. It holds no tenant data: builds stay in the
 * tenant database and credentials arrive with each call.
 *
 * Not supported yet, by design: per-app databases (they would put customer data in
 * Durable Objects) and workflows. Both fail closed.
 */
import { Effect, Exit, Stream } from "effect";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import NodeWebSocket from "ws";
import { WorkflowFailure } from "apps/contracts";
import type { WorkerdAppApi } from "../../../vendor/executor/packages/sdk/src/contracts/workerd-host.ts";
import {
  connectedWorkerdApps,
  type WorkerdTransport,
} from "../../../vendor/executor/packages/sdk/src/implementation/workerd-client.ts";
import { RuntimeProtocolFailed } from "@executor-js/sdk/core";
import { runtimeAdapter, toEffectRuntime } from "../../../vendor/executor/packages/sdk/src/implementation/runtime.ts";
import type { ConnectorRuntime, ExecutorStageObserver } from "./tenant.ts";

export interface CloudflareRunnerOptions {
  /** The runner Worker's https origin. */
  readonly url: string;
  /** The runner's bearer token. It authorizes compute only; it carries no tenant identity. */
  readonly token: string;
  /** Maximum time for one runner request, before cancellation and socket disposal. Default 90 seconds. */
  readonly requestTimeoutMs?: number;
  /** Enable after the runner exposes invokeLazy. Existing runners use inline builds. */
  readonly lazyBuilds?: boolean;
  /** Timing of each runner round trip: durations only, never payloads or credentials. */
  readonly observe?: ExecutorStageObserver;
  /**
   * How many sockets to keep opened ahead of the next round trip. The runner
   * serves one invocation per socket, so a trip cannot reuse the last socket,
   * but the TLS handshake can happen while the previous trip is still running.
   * Default 1; 0 opens every socket on demand.
   */
  readonly warmSockets?: number;
  /** How long an unused warm socket stays open. Default 20 seconds. */
  readonly warmSocketIdleMs?: number;
}

interface WarmSocket {
  readonly socket: NodeWebSocket;
  readonly openedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Sockets opened ahead of time, per runner endpoint. The token authorizes
 * compute only and every call carries its own tenant data, so a socket is not
 * bound to a tenant until an invocation starts on it. Each socket is used once.
 */
const warmSockets = new Map<string, WarmSocket[]>();

function dropWarm(endpoint: string, entry: WarmSocket): void {
  const list = warmSockets.get(endpoint);
  if (list === undefined) return;
  const index = list.indexOf(entry);
  if (index >= 0) list.splice(index, 1);
  if (entry.timer !== undefined) clearTimeout(entry.timer);
}

function openWarm(endpoint: string, headers: Record<string, string>, handshakeTimeout: number, idleMs: number, max: number): void {
  const list = warmSockets.get(endpoint) ?? [];
  warmSockets.set(endpoint, list);
  if (list.length >= max) return;
  const socket = new NodeWebSocket(endpoint, { headers, handshakeTimeout });
  const entry: WarmSocket = { socket, openedAt: Date.now(), timer: undefined };
  list.push(entry);
  const discard = () => { dropWarm(endpoint, entry); socket.terminate(); };
  socket.once("error", discard);
  socket.once("close", () => dropWarm(endpoint, entry));
  entry.timer = setTimeout(discard, idleMs);
  entry.timer.unref?.();
}

function takeWarm(endpoint: string): NodeWebSocket | null {
  const list = warmSockets.get(endpoint);
  while (list !== undefined && list.length > 0) {
    const entry = list.shift()!;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    const { socket } = entry;
    socket.removeAllListeners("error");
    socket.removeAllListeners("close");
    if (socket.readyState === NodeWebSocket.OPEN || socket.readyState === NodeWebSocket.CONNECTING) return socket;
    socket.terminate();
  }
  return null;
}

/** Test hook: closes every warm socket. */
export function closeWarmRunnerSockets(): void {
  for (const [endpoint, list] of warmSockets) {
    for (const entry of list.slice()) { dropWarm(endpoint, entry); entry.socket.terminate(); }
  }
  warmSockets.clear();
}

const websocketUrl = (origin: string, pathname: string) => {
  const url = new URL(pathname, origin);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
    throw new Error("the connector runner must be reached over https");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
};

export const cloudflareRunnerRuntime = (options: CloudflareRunnerOptions): ConnectorRuntime => ({ blobs, orgId }) =>
  Effect.gen(function* () {
    const requestTimeoutMs = options.requestTimeoutMs ?? 90_000;
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0)
      return yield* Effect.fail(new RuntimeProtocolFailed());
    const endpoint = websocketUrl(options.url, "/rpc");
    const headers = { authorization: `Bearer ${options.token}` };
    const warm = options.warmSockets ?? 1;
    const warmIdleMs = options.warmSocketIdleMs ?? 20_000;

    const rpc: WorkerdTransport["rpc"] = (work) =>
      Effect.suspend(() => {
          const startedAt = Date.now();
          let connectMs: number | undefined;
          const report = (ok: boolean) => {
            if (options.observe === undefined) return;
            try {
              options.observe("runner_rpc", { startedAt, endedAt: Date.now(), ok,
                ...(connectMs === undefined ? {} : { connectMs }) });
            } catch {
              // Timing is advisory.
            }
          };
          return Effect.scoped(Effect.gen(function* () {
          const lifetime = yield* Effect.acquireRelease(
            Effect.sync(() => new AbortController()),
            (controller) => Effect.sync(() => controller.abort()),
          );
          const socket = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const prepared = warm > 0 ? takeWarm(endpoint) : null;
              const socket = prepared ?? new NodeWebSocket(endpoint, { headers, handshakeTimeout: requestTimeoutMs });
              if (socket.readyState === NodeWebSocket.OPEN) connectMs = 0;
              else socket.once("open", () => { connectMs = Date.now() - startedAt; });
              // The next trip's handshake overlaps this trip's work.
              if (warm > 0) openWarm(endpoint, headers, requestTimeoutMs, warmIdleMs, warm);
              return socket;
            }),
            (socket) => Effect.promise(() => new Promise<void>(resolve => {
              if (socket.readyState === NodeWebSocket.CLOSED) return resolve();
              // Give a healthy peer its close handshake. A stalled peer still
              // loses its socket within a bounded cleanup interval.
              const timer = setTimeout(() => { socket.terminate(); resolve(); }, 250);
              socket.once("close", () => { clearTimeout(timer); resolve(); });
              if (socket.readyState === NodeWebSocket.CONNECTING) socket.terminate();
              else socket.close();
            })),
          );
          const peer = yield* Effect.acquireRelease(
            Effect.sync(() => {
              // ws implements the WebSocket surface Cap'n Web uses; its Node constructor
              // is only here to send the authorization header.
              const peer: RpcStub<WorkerdAppApi> = newWebSocketRpcSession<WorkerdAppApi>(
                socket as unknown as WebSocket,
                undefined,
                { onSendError: () => new Error("Connector runner callback failed") },
              );
              peer.onRpcBroken(() => lifetime.abort());
              return peer;
            }),
            (peer) =>
              Effect.promise(async () => {
                lifetime.abort();
                await peer.cancel();
              }).pipe(
                // A broken runner may also ignore cancel. Never await its
                // acknowledgement forever; disposal revokes host capabilities
                // and socket closure aborts the runner's session lifetime.
                Effect.timeout(2_000),
                Effect.catchCause(() => Effect.void),
                Effect.ensuring(Effect.sync(() => peer[Symbol.dispose]())),
              ),
          );
          return yield* work(peer, lifetime.signal).pipe(
            Effect.timeout(requestTimeoutMs),
            Effect.catchTag("TimeoutError", () => Effect.fail(new RuntimeProtocolFailed())),
          );
        })).pipe(Effect.onExit(exit => Effect.sync(() => report(Exit.isSuccess(exit)))));
      });

    // Live data changes exist only for per-app databases, which this runtime refuses.
    const changes: WorkerdTransport["changes"] = () => Stream.fail(new RuntimeProtocolFailed());
    const backend: WorkerdTransport["backend"] = () =>
      Effect.fail(new WorkflowFailure({ reason: "engine", retryable: false }));

    const definition = yield* connectedWorkerdApps(blobs, { rpc, changes, backend,
      ...(options.lazyBuilds ? { lazyBuildScope: orgId } : {}),
    });
    const native = toEffectRuntime(definition.runtime, blobs);
    const timed = <A, E, R>(stage: "runtime_inspect" | "runtime_build" | "runtime_call", app: string | undefined, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      options.observe === undefined ? effect : Effect.suspend(() => {
        const startedAt = Date.now();
        const observe = options.observe!;
        return effect.pipe(Effect.onExit(exit => Effect.sync(() => {
          try { observe(stage, { startedAt, endedAt: Date.now(), ok: Exit.isSuccess(exit), ...(app === undefined ? {} : { app }) }); } catch { /* advisory */ }
        })));
      });
    return { ...definition, runtime: runtimeAdapter({ ...native,
      inspect: input => timed("runtime_inspect", String(input.app), native.inspect(input)),
      build: input => timed("runtime_build", undefined, native.build(input)),
      call: input => timed("runtime_call", String(input.app), native.call(input)).pipe(Effect.tapError(error => Effect.sync(() => {
        if (input.approval === undefined) return;
        // The SDK reports approved-call failures without their underlying cause.
        // Log fixed protocol categories only; never log input, accounts or bodies.
        const known = new Set(["RuntimeBuildUnavailable", "RuntimeProtocolFailed", "ProviderError",
          "HostRequestInvalid", "HostAccountsInvalid", "HostDeclarationInvalid", "HostEvaluationFailed",
          "HostToolNotFound", "HostOperationNotFound", "HostOperationFailed", "HostInputInvalid",
          "HostOutputInvalid", "HostToolBlocked", "HostToolApprovalRequired", "HostToolPolicyFailed",
          "WorkflowFailure", "ElicitationFailed"]);
        console.warn("Executor approved connector call failed", {
          category: known.has(error._tag) ? error._tag : "unknown",
          ...(error._tag === "ProviderError" ? { reason: error.reason,
            ...(error.status === undefined ? {} : { status: error.status }) } : {}),
        });
      }))),
    }) };
  });
