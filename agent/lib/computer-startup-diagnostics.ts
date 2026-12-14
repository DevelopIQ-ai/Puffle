import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { errorMonitor } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";

type Category = "puffle" | "daytona_sdk" | "http";
export interface ComputerStartupScope {
  readonly orgId: string;
  readonly sessionId: string;
  readonly sandboxId?: string;
}
interface TimingContext {
  readonly id: string;
  readonly origin: number;
  readonly originEpochMs: number;
  readonly parent: string | null;
  readonly emit: (record: StartupTimingRecord) => void;
  readonly state: { closed: boolean; scope?: ComputerStartupScope };
}
export interface StartupTimingRecord {
  readonly event: "computer_startup_timing";
  readonly traceId: string;
  readonly originEpochMs: number;
  readonly spanId: string;
  readonly parentId: string | null;
  readonly category: Category;
  readonly operation: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly outcome: "ok" | "error";
  readonly status?: number;
  readonly orgId?: string;
  readonly sessionId?: string;
  readonly sandboxId?: string;
}
const timing = new AsyncLocalStorage<TimingContext>();
let httpSubscribed = false;
const rounded = (value: number) => Math.round(value * 1_000) / 1_000;

const currentTiming = () => {
  const context = timing.getStore();
  return context?.state.closed ? undefined : context;
};

/** Metadata only, enabled by default. Zero disables it without changing provider work. */
export function withComputerStartupDiagnostics<T>(
  operation: "GET" | "POST" | "attach" | "command" | "diagnostic",
  work: () => Promise<T>,
  emit: (record: StartupTimingRecord) => void = (record) => console.info(JSON.stringify(record))
): Promise<T> {
  if (process.env.PUFFLE_COMPUTER_STARTUP_DIAGNOSTICS === "0") return work();
  const name = operation === "attach" || operation === "command" ? `computer.${operation}` : `request.${operation}`;
  if (currentTiming()) return timeComputerStartup("puffle", name, work);
  subscribeHttpTiming();
  const state: TimingContext["state"] = { closed: false };
  return timing.run({ id: randomUUID(), origin: performance.now(), originEpochMs: Date.now(), parent: null, emit, state }, async () => {
    try { return await timeComputerStartup("puffle", name, work); }
    finally { state.closed = true; }
  });
}

/** Call only after durable chat ownership and organization admission were verified. */
export function identifyComputerStartup(scope: ComputerStartupScope): void {
  const context = currentTiming();
  if (!context || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(scope.orgId)
    || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(scope.sessionId)) return;
  const existing = context.state.scope;
  if (existing && (existing.orgId !== scope.orgId || existing.sessionId !== scope.sessionId)) return;
  const sandboxId = scope.sandboxId && /^[A-Za-z0-9_-]{1,200}$/u.test(scope.sandboxId) ? scope.sandboxId : existing?.sandboxId;
  context.state.scope = { orgId: scope.orgId, sessionId: scope.sessionId, ...(sandboxId ? { sandboxId } : {}) };
}

export function computerStartupTraceId(): string | undefined { return currentTiming()?.id; }

/** The console auth wrapper supplies elapsed time after each existing await. */
export function noteComputerStartupScope(stage: "session" | "mapping" | "tenant", milliseconds: number): void {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return;
  begin("puffle", `scope.${stage}`, milliseconds)?.finish("ok");
}

export function noteComputerStreamOutput(stream: "stdout" | "stderr", milliseconds: number): void {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return;
  begin("daytona_sdk", `shell.first_${stream}`, milliseconds)?.finish("ok");
}

function begin(category: Category, operation: string, elapsedMs = 0) {
  const context = currentTiming();
  if (context === undefined) return undefined;
  const spanId = randomUUID();
  const startMs = Math.max(0, performance.now() - context.origin - elapsedMs);
  let ended = false;
  return {
    context: { ...context, parent: spanId },
    finish(outcome: "ok" | "error", status?: number) {
      if (ended) return;
      ended = true;
      const record: StartupTimingRecord = {
        event: "computer_startup_timing", traceId: context.id, originEpochMs: context.originEpochMs,
        spanId, parentId: context.parent,
        category, operation, startMs: rounded(startMs), endMs: rounded(performance.now() - context.origin),
        outcome, ...(status === undefined ? {} : { status }), ...context.state.scope
      };
      // Diagnostics must never turn a successful provider operation into a failure.
      try { context.emit(record); } catch { /* The caller's result is authoritative. */ }
    }
  };
}

export async function timeComputerStartup<T>(category: Category, operation: string, work: () => Promise<T>): Promise<T> {
  const span = begin(category, operation);
  if (span === undefined) return work();
  let outcome: "ok" | "error" = "ok";
  let status: number | undefined;
  try {
    const result = await timing.run(span.context, work);
    if (result instanceof Response) status = result.status;
    return result;
  } catch (cause) {
    outcome = "error";
    throw cause;
  } finally {
    span.finish(outcome, status);
  }
}

/** Only the adapter's fixed method names are recorded, not commands, paths or SDK values. */
export function timedDaytonaMethods<T extends object>(group: string, target: T): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value: unknown = Reflect.get(object, key, receiver);
      if (typeof value !== "function" || typeof key !== "string" || currentTiming() === undefined) return value;
      return (...args: unknown[]) => timeComputerStartup("daytona_sdk", `${group}.${key}`, () => (
        Reflect.apply(value, object, args) as Promise<unknown>
      ));
    }
  });
}

/** Observe transport inside SDK calls without copying request headers, URLs or payloads. */
function subscribeHttpTiming(): void {
  if (httpSubscribed) return;
  httpSubscribed = true;
  const requests = new WeakSet<ClientRequest>();
  const started = ({ request }: { request: ClientRequest }) => {
    if (requests.has(request) || currentTiming() === undefined) return;
    requests.add(request);
    const method = request.method === "GET" || request.method === "POST" || request.method === "DELETE" || request.method === "PUT" || request.method === "PATCH"
      ? request.method : "other";
    const span = begin("http", `http.${method}`);
    if (span === undefined) return;
    let receivedResponse = false;
    request.once(errorMonitor, () => span.finish("error"));
    request.once("upgrade", (response: IncomingMessage) => {
      receivedResponse = true;
      span.finish("ok", response.statusCode);
    });
    request.once("response", (response: IncomingMessage) => {
      receivedResponse = true;
      response.once("end", () => span.finish("ok", response.statusCode));
      response.once("aborted", () => span.finish("error", response.statusCode));
      response.once(errorMonitor, () => span.finish("error", response.statusCode));
    });
    request.once("close", () => {
      if (request.destroyed && !receivedResponse) span.finish("error");
    });
  };
  // Proxy-agent preparation can create an unused request that never starts.
  subscribe("http.client.request.start", (message) => started(message as { request: ClientRequest }));
}
