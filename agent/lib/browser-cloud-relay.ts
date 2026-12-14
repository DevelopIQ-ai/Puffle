import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import type { BrowserHarnessProvisionComputer } from "./browser-harness-provision";
import { CLOUD_BROWSER_RELAY_SOURCE, RELAY_TTL_SECONDS } from "./browser-cloud-relay-source";
import type { CloudTabFilter } from "./browser-cloud-tabs";
import { browserEvent, browserStep, browserTraceSnapshot, type BrowserTraceFields } from "./browser-trace.ts";
import { CloudBrowserRelayError } from "./browser-cloud-unresponsive.ts";

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const SAFE_CONNECTION_ERROR = "Cloud browser relay connection failed.";
const TRANSPORT_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_SSL_WRONG_VERSION_NUMBER", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_ABORTED"
]);
const ERROR_NAMES = new Set(["Error", "TypeError", "RangeError", "DOMException", "AbortError", "TimeoutError", "AggregateError"]);

function transportError(error: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  const pending = [error];
  for (let i = 0; pending.length > 0 && i < 8; i += 1) {
    const current = pending.shift();
    if (!(current instanceof Error)) continue;
    fields.socket_error_name ??= ERROR_NAMES.has(current.name) ? current.name : "other";
    const code: unknown = (current as Error & { code?: unknown }).code;
    if (typeof code === "string" && TRANSPORT_CODES.has(code)) fields.socket_error_code ??= code;
    if (current.cause !== undefined) pending.push(current.cause);
    if (current instanceof AggregateError) pending.push(...current.errors.slice(0, 4));
  }
  return fields;
}

const connecting = new AsyncLocalStorage<object>();

/** Native WebSocket hides HTTP upgrade status. Observe only this request, never its URLs or headers. */
function connectSocket(url: string, connect: (url: string) => WebSocket) {
  const fields: Record<string, string | number> = {};
  let request: object | undefined;
  const created = channel("undici:request:create");
  const headers = channel("undici:request:headers");
  const failed = channel("undici:request:error");
  const onCreate = (message: unknown) => {
    if (connecting.getStore() === fields) request = (message as { request: object }).request;
  };
  const onHeaders = (message: unknown) => {
    const event = message as { request: object; response: { statusCode: number } };
    if (request === undefined || event.request !== request) return;
    if (Number.isInteger(event.response.statusCode) && event.response.statusCode >= 100 && event.response.statusCode <= 599) {
      fields.socket_http_status = event.response.statusCode;
    }
  };
  const onError = (message: unknown) => {
    const event = message as { request: object; error: unknown };
    if (request !== undefined && event.request === request) Object.assign(fields, transportError(event.error));
  };
  const dispose = () => {
    created.unsubscribe(onCreate);
    headers.unsubscribe(onHeaders);
    failed.unsubscribe(onError);
  };
  created.subscribe(onCreate);
  headers.subscribe(onHeaders);
  failed.subscribe(onError);
  try {
    const socket = connecting.run(fields, () => connect(url));
    socket.addEventListener("open", dispose, { once: true });
    return { socket, fields, dispose };
  } catch (error) { dispose(); throw error; }
}

/**
 * Only the runtime opens the authenticated provider socket. Never forward
 * transport errors. Every frame in both directions passes the chat's tab
 * filter, and a frame the filter cannot classify closes both sockets. The
 * filter first makes sure the chat has a tab of its own, so the VM starts on
 * that tab and never on another chat's page.
 */
export async function connectCloudBrowserTransport(
  cdpUrl: string,
  previewUrl: string,
  filter: CloudTabFilter,
  signal?: AbortSignal,
  connect: (url: string) => WebSocket = url => new WebSocket(url)
): Promise<() => void> {
  const traced = browserTraceSnapshot();
  return new Promise((resolve, reject) => {
    let closed = false;
    let ready = false;
    let opened = 0;
    const sockets: WebSocket[] = [];
    const connections: ReturnType<typeof connectSocket>[] = [];
    const socketOpened = [false, false];
    const queues: string[][] = [[], []];
    const queuedBytes = [0, 0];
    const startedAt = performance.now();
    let readyAt: number | undefined;
    let bootstrapError: string | undefined;
    /* Frame counts and the reason the relay ended. Method names and sizes
       only; frame content never leaves the relay. */
    const stats = { vmFrames: 0, providerFrames: 0, vmBytes: 0, providerBytes: 0, replies: 0, dropped: 0 };
    const side = (index: number) => index === 0 ? "provider" : "vm";
    const timer = setTimeout(() => close(ready ? "timer" : "connect_timeout"), 15_000);
    const close = (reason = "released", fields: BrowserTraceFields = {}) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const connection of connections) connection.dispose();
      for (const socket of sockets) {
        try { socket.close(); } catch { /* No transport exceptions cross the boundary. */ }
      }
      traced(() => browserEvent("relay.closed", {
        reason,
        ready,
        provider_open: socketOpened[0], vm_open: socketOpened[1],
        ...fields,
        lifetime_ms: Math.round(performance.now() - startedAt),
        connect_ms: readyAt === undefined ? undefined : Math.round(readyAt - startedAt),
        bootstrap_error: bootstrapError,
        vm_frames: stats.vmFrames, provider_frames: stats.providerFrames,
        vm_bytes: stats.vmBytes, provider_bytes: stats.providerBytes,
        refusal_replies: stats.replies, dropped_frames: stats.dropped,
        ...filterFields(filter)
      }));
      reject(new CloudBrowserRelayError(SAFE_CONNECTION_ERROR, reason, socketOpened[0]!, socketOpened[1]!));
    };
    const onAbort = () => close("aborted");
    if (signal?.aborted) { close("aborted"); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const provider = new URL(cdpUrl.replace(/^http/u, "ws"));
      const preview = new URL(previewUrl.replace(/^http/u, "ws"));
      if (![provider, preview].every(url => url.protocol === "wss:" || url.protocol === "ws:")) {
        close("endpoint_not_websocket"); return;
      }
      preview.pathname = `${preview.pathname.replace(/\/$/u, "")}/runtime`;
      for (const [index, url] of [provider, preview].entries()) {
        const connection = connectSocket(url.href, connect);
        connections.push(connection);
        const { socket } = connection;
        sockets.push(socket);
        socket.addEventListener("error", event => close(`${side(index)}_socket_error`, {
          ...connection.fields, ...transportError((event as ErrorEvent).error)
        }));
        socket.addEventListener("close", event => close(`${side(index)}_socket_closed_${String((event as CloseEvent).code ?? "unknown")}`, connection.fields));
        socket.addEventListener("open", () => {
          if (closed) return;
          socketOpened[index] = true;
          for (const message of queues[index]!) {
            try { socket.send(message); } catch { close(`${side(index)}_send_failed`); return; }
          }
          queues[index] = [];
          queuedBytes[index] = 0;
          opened += 1;
          if (opened === 2) {
            filter.start(frame => { try { sockets[0]!.send(frame); } catch { close("provider_send_failed"); } }).then(() => {
              if (closed) return;
              ready = true;
              readyAt = performance.now();
              clearTimeout(timer);
              resolve(close);
            }, error => {
              bootstrapError = error instanceof Error ? error.message : String(error);
              close("tab_bootstrap_failed");
            });
          }
        });
        socket.addEventListener("message", event => {
          if (closed) return;
          const message: unknown = event.data;
          if (typeof message !== "string") { close(`${side(index)}_binary_frame`); return; }
          const bytes = Buffer.byteLength(message);
          if (index === 1) { stats.vmFrames += 1; stats.vmBytes += bytes; } else { stats.providerFrames += 1; stats.providerBytes += bytes; }
          if (bytes > MAX_FRAME_BYTES) { close(`${side(index)}_frame_too_large`); return; }
          let outgoing = message;
          let peerIndex = 1 - index;
          if (index === 1) {
            /* The VM may not speak before its tab exists. */
            if (!ready) { close("vm_spoke_before_ready"); return; }
            const verdict = filter.fromVm(message);
            if ("close" in verdict) { close("filter_closed_vm_frame"); return; }
            if ("reply" in verdict) { outgoing = verdict.reply; peerIndex = 1; stats.replies += 1; }
            else outgoing = verdict.forward;
          } else {
            const verdict = filter.fromProvider(message);
            if ("close" in verdict) { close("filter_closed_provider_frame"); return; }
            if ("drop" in verdict) { stats.dropped += 1; return; }
            outgoing = verdict.forward;
          }
          const outgoingBytes = Buffer.byteLength(outgoing);
          const peer = sockets[peerIndex];
          if (peer?.readyState === WebSocket.OPEN) {
            if (peer.bufferedAmount + outgoingBytes > MAX_BUFFER_BYTES) { close(`${side(peerIndex)}_buffer_full`); return; }
            try { peer.send(outgoing); } catch { close(`${side(peerIndex)}_send_failed`); }
          } else {
            queuedBytes[peerIndex] = queuedBytes[peerIndex]! + outgoingBytes;
            if (queuedBytes[peerIndex]! > MAX_BUFFER_BYTES) { close(`${side(peerIndex)}_queue_full`); return; }
            queues[peerIndex]!.push(outgoing);
          }
        });
      }
    } catch (error) {
      close("connect_threw", transportError(error));
    }
  });
}

function filterFields(filter: CloudTabFilter): Record<string, string | number | undefined> {
  try {
    const diagnostics = filter.diagnostics();
    const refused = Object.entries(diagnostics.refusedMethods);
    return {
      filter_close_reason: diagnostics.closeReason,
      refused_methods: refused.length === 0 ? undefined : refused.map(([method, count]) => `${method}:${String(count)}`).join(","),
      tabs_owned: diagnostics.tabsOwned,
      tabs_opened: diagnostics.tabsOpened,
      tabs_closed: diagnostics.tabsClosed,
      crashed_tabs: diagnostics.crashedTargets || undefined,
      tab_record_failures: diagnostics.tabRecordFailures || undefined,
      last_tab_record_error: diagnostics.lastTabRecordError
    };
  } catch { return {}; }
}

export interface CloudBrowserRelay {
  readonly environment: Record<string, string>;
  close(): Promise<void>;
}

/** Per-call daemon and relay directories prevent concurrent calls rebinding each other. */
export async function openCloudBrowserRelay(
  computer: BrowserHarnessProvisionComputer,
  cdpUrl: string,
  environment: (relay: { port: number; directory: string }) => Record<string, string>,
  filter: CloudTabFilter,
  signal?: AbortSignal
): Promise<CloudBrowserRelay> {
  if (!computer.openPort || signal?.aborted) throw new Error(SAFE_CONNECTION_ERROR);
  const directory = `/tmp/puffle-relay-${randomUUID()}`;
  let preview: Awaited<ReturnType<NonNullable<typeof computer.openPort>>> | undefined;
  let disconnect: (() => void) | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    disconnect?.();
    await Promise.allSettled([
      preview?.close(),
      computer.shell.executeCommand(
        `if [ -f ${directory}/pid ]; then kill "$(cat ${directory}/pid)" 2>/dev/null || true; fi`,
        undefined, undefined, 10
      )
    ]);
  };
  let stage = "mkdir";
  try {
    const prepared = await browserStep("relay.mkdir", () => computer.shell.executeCommand(`mkdir -m 700 ${directory}`, undefined, undefined, 10),
      result => ({ exit_code: result?.exitCode }));
    if (prepared.exitCode !== 0) throw new Error(SAFE_CONNECTION_ERROR);
    stage = "upload";
    await browserStep("relay.upload", () => computer.files.uploadFile(Buffer.from(CLOUD_BROWSER_RELAY_SOURCE), `${directory}/relay.py`));
    // Port zero is replaced after the listener binds. The child needs only daemon cleanup paths.
    stage = "start";
    const started = await browserStep("relay.start", () => computer.shell.executeCommand(
      `nohup /opt/puffle/browser-harness/.venv/bin/python ${directory}/relay.py ${directory} >/dev/null 2>&1 </dev/null & echo $! >${directory}/pid; ` +
      `for i in $(seq 1 100); do if [ -s ${directory}/port ]; then cat ${directory}/port; exit 0; fi; sleep 0.1; done; exit 1`,
      undefined, environment({ port: 0, directory }), 15
    ), result => ({ exit_code: result?.exitCode }));
    const port = Number((started.result ?? started.artifacts?.stdout ?? "").trim());
    if (started.exitCode !== 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
      stage = "port";
      throw new Error(SAFE_CONNECTION_ERROR);
    }
    stage = "open_port";
    preview = await browserStep("relay.open_port", () => computer.openPort!(port, RELAY_TTL_SECONDS));
    stage = "connect";
    disconnect = await browserStep("relay.connect", () => connectCloudBrowserTransport(cdpUrl, preview!.url, filter, signal));
    return { environment: environment({ port, directory }), close };
  } catch (error) {
    // The caller sees one safe sentence; the trace keeps the stage and the original error.
    browserEvent("relay.open_failed", { stage, error_name: error instanceof Error ? error.name : typeof error,
      error_message: error instanceof Error ? error.message : String(error) });
    await close();
    /* The reason a relay never became ready stays on the error, because the
       harness asks it whether the browser could be the cause. */
    throw error instanceof CloudBrowserRelayError ? error : new Error(SAFE_CONNECTION_ERROR);
  }
}
