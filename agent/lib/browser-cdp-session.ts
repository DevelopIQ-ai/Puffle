import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { browserEvent } from "./browser-trace.ts";

type CdpResult = Record<string, unknown> | null;
interface Connection {
  send(method: string, params?: Record<string, unknown>, signal?: AbortSignal, targetId?: string): Promise<CdpResult>;
  close(): void;
  isClosed(): boolean;
  /** Why the last command answered nothing, for the trace. */
  lastFailure(): string | undefined;
  watchNetwork(targetId: string, signal: AbortSignal): Promise<BrowserNetworkActivity | null>;
}
export interface BrowserNetworkActivity {
  /** Bounded readiness hint, never evidence that the website action succeeded. */
  settle(): Promise<boolean>;
  close(): void;
}
const operations = new AsyncLocalStorage<{ connections: Map<string, Connection>; closed: boolean }>();
const COMMAND_TIMEOUT_MS = 10_000;

/** Listen only on this operation's attached target; no request contents escape. */
export async function watchBrowserNetwork(endpoint: string, targetId: string, signal: AbortSignal): Promise<BrowserNetworkActivity | null> {
  const operation = operations.getStore();
  if (!operation || operation.closed || signal.aborted) return null;
  const url = endpoint.replace(/^http/u, "ws");
  return operation.connections.get(url)?.watchNetwork(targetId, signal) ?? null;
}

/** Connections belong to one operation, never to a tenant-wide or process-wide pool. */
export async function withBrowserCdpSession<T>(work: () => Promise<T>, options: { reuseCurrent?: boolean } = {}): Promise<T> {
  if (options.reuseCurrent && operations.getStore()?.closed === false) return work();
  const operation = { connections: new Map<string, Connection>(), closed: false };
  return operations.run(operation, async () => {
    try { return await work(); }
    finally {
      operation.closed = true;
      for (const connection of operation.connections.values()) connection.close();
      operation.connections.clear();
    }
  });
}

export function scopedBrowserCdpCommand(endpoint: string, method: string, params?: Record<string, unknown>,
  signal?: AbortSignal, targetId?: string): Promise<CdpResult> | undefined {
  const operation = operations.getStore();
  if (!operation) return undefined;
  if (operation.closed || signal?.aborted) return Promise.resolve(null);
  const url = endpoint.replace(/^http/u, "ws");
  if (!/^wss?:\/\//u.test(url)) return Promise.resolve(null);
  let connection = operation.connections.get(url);
  // A cancelled readiness probe closes its socket. A later explicit command
  // gets a new connection; the cancelled command itself is never replayed.
  if (!connection || connection.isClosed()) {
    connection = connect(url);
    operation.connections.set(url, connection);
  }
  const initial = connection;
  return initial.send(method, params, signal, targetId).then(result => {
    if (result === null) browserEvent("cdp.no_answer", { method: /^[A-Za-z]+\.[A-Za-z]+$/u.test(method) ? method : "other",
      reason: signal?.aborted ? "aborted" : operation.closed ? "operation_closed" : initial.lastFailure() ?? "no_result",
      targeted: targetId !== undefined, scoped: true });
    return result;
  }).then(async result => {
    // Only discovery is safe to repeat. Never replay an evaluation or navigation
    // whose side effects may already have reached the website.
    if (result !== null || method !== "Target.getTargets" || signal?.aborted || operation.closed) return result;
    let replacement = operation.connections.get(url);
    if (replacement === initial || !replacement) {
      initial.close();
      replacement = connect(url);
      operation.connections.set(url, replacement);
    }
    return replacement.send(method, params, signal, targetId);
  });
}

function connect(url: string): Connection {
  let socket: WebSocket | undefined;
  let closed = false;
  let failure: string | undefined;
  let nextId = 0;
  const pending = new Map<number, { sessionId?: string; finish(result: CdpResult): void }>();
  const targets = new Map<string, Promise<CdpResult>>();
  const networkListeners = new Map<string, Set<(method: string, params: Record<string, unknown>) => void>>();
  let opened: (ready: boolean) => void;
  const ready = new Promise<boolean>(resolve => { opened = resolve; });
  const close = (reason = "closed") => {
    if (closed) return;
    closed = true;
    failure ??= reason;
    clearTimeout(openTimer);
    opened(false);
    for (const request of pending.values()) request.finish(null);
    socket?.close();
  };
  const openTimer = setTimeout(() => close("connect_timeout"), COMMAND_TIMEOUT_MS);
  try {
    socket = new WebSocket(url);
    socket.addEventListener("open", () => { clearTimeout(openTimer); opened(true); });
    socket.addEventListener("close", event => close(`socket_closed_${String(event.code)}`));
    socket.addEventListener("error", () => close("socket_error"));
    socket.addEventListener("message", event => {
      let answer: { id?: number; sessionId?: string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: unknown } };
      try { answer = JSON.parse(String(event.data)); } catch { close("unparsable_reply"); return; }
      if (!answer) return;
      if (typeof answer.id !== "number") {
        if (answer.sessionId && typeof answer.method === "string" && answer.method.startsWith("Network.") && answer.params) {
          for (const listen of networkListeners.get(answer.sessionId) ?? []) listen(answer.method, answer.params);
        }
        return;
      }
      const request = pending.get(answer.id);
      if (!request || request.sessionId !== answer.sessionId) return;
      if (typeof answer.error?.message === "string") failure = `error_reply: ${answer.error.message.slice(0, 200)}`;
      request.finish(typeof answer.result === "object" && answer.result !== null ? answer.result as Record<string, unknown> : null);
    });
  } catch { close("connect_failed"); }

  const waitForReady = async (signal?: AbortSignal) => {
    if (signal?.aborted) return false;
    const onAbort = () => close("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    try { return await ready; }
    finally { signal?.removeEventListener("abort", onAbort); }
  };
  const rpc = async (method: string, params?: Record<string, unknown>, signal?: AbortSignal, sessionId?: string): Promise<CdpResult> => {
    if (closed || signal?.aborted || !await waitForReady(signal) || closed || signal?.aborted) return null;
    return new Promise(resolve => {
      const id = ++nextId;
      const onAbort = () => close("aborted");
      const finish = (result: CdpResult) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const timer = setTimeout(() => { failure = "command_timeout"; finish(null); close("command_timeout"); }, COMMAND_TIMEOUT_MS);
      pending.set(id, { sessionId, finish });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { finish(null); return; }
      try { socket!.send(JSON.stringify({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) })); }
      catch { failure = "send_failed"; finish(null); close("send_failed"); }
    });
  };
  const attach = async (targetId: string, signal?: AbortSignal) => {
    let attachment = targets.get(targetId);
    if (!attachment) {
      attachment = rpc("Target.attachToTarget", { targetId, flatten: true }, signal);
      targets.set(targetId, attachment);
    }
    const attached = await attachment;
    if (typeof attached?.sessionId !== "string") { failure ??= "attach_failed"; return undefined; }
    return attached.sessionId;
  };
  return {
    close: () => close(),
    isClosed: () => closed,
    lastFailure: () => failure,
    async send(method, params, signal, targetId) {
      failure = closed ? failure : undefined;
      if (!targetId) return rpc(method, params, signal);
      const sessionId = await attach(targetId, signal);
      return sessionId === undefined ? null : rpc(method, params, signal, sessionId);
    },
    async watchNetwork(targetId, signal) {
      const sessionId = await attach(targetId, signal);
      if (!sessionId) return null;
      const requests = new Set<string>();
      let lastActivity = Date.now(), stopped = false, overflow = false;
      const listeners = networkListeners.get(sessionId) ?? new Set();
      networkListeners.set(sessionId, listeners);
      const listen = (method: string, params: Record<string, unknown>) => {
        if (typeof params.requestId !== "string") return;
        if (method === "Network.requestWillBeSent" && ["Document", "XHR", "Fetch", "Script", "Stylesheet"].includes(String(params.type))) {
          if (requests.size >= 512) overflow = true;
          else requests.add(params.requestId);
          lastActivity = Date.now();
        } else if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && requests.delete(params.requestId)) lastActivity = Date.now();
      };
      listeners.add(listen);
      const stop = () => { stopped = true; listeners.delete(listen); if (!listeners.size) networkListeners.delete(sessionId); };
      if (await rpc("Network.enable", {}, signal, sessionId) === null) { stop(); return null; }
      return {
        close: stop,
        async settle() {
          const started = Date.now();
          let quietSince = started;
          while (Date.now() - started < 2500) {
            signal.throwIfAborted();
            if (closed || stopped || overflow) return false;
            if (requests.size) quietSince = Date.now();
            else if (Date.now() - Math.max(quietSince, lastActivity) >= 300) return true;
            await delay(25, undefined, { signal });
          }
          return false;
        }
      };
    }
  };
}
