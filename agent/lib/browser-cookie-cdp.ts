import { randomUUID } from "node:crypto";
import { BROWSER_CHROME_CDP_PORT } from "./browser-harness-manifest.mjs";
import { scopedBrowserCdpCommand } from "./browser-cdp-session.ts";
import { browserEvent } from "./browser-trace.ts";

/** Why a CDP command answered nothing. Callers see only null; the trace keeps the reason. */
export function noteCdpNoAnswer(method: string, reason: string, targeted: boolean, detail?: string): void {
  browserEvent("cdp.no_answer", { method: /^[A-Za-z]+\.[A-Za-z]+$/u.test(method) ? method : "other", reason, targeted, detail });
}

const COOKIE_TIMEOUT_MS = 10_000;
const VM_RELAY_SOURCE = `import asyncio, os, sys

async def pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    finally:
        writer.close()

async def handle(reader, writer):
    try:
        header = await asyncio.wait_for(reader.readuntil(b"\\r\\n\\r\\n"), 10)
        if len(header) > 16384:
            return
        lines = header.split(b"\\r\\n")
        lines = [b"Host: 127.0.0.1:${BROWSER_CHROME_CDP_PORT}" if line.lower().startswith(b"host:") else line for line in lines]
        upstream, outbound = await asyncio.open_connection("127.0.0.1", ${BROWSER_CHROME_CDP_PORT})
        outbound.write(b"\\r\\n".join(lines))
        await outbound.drain()
        await asyncio.gather(pipe(reader, outbound), pipe(upstream, writer))
    except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError):
        pass
    finally:
        writer.close()

async def main():
    server = await asyncio.start_server(handle, "0.0.0.0", 0)
    with open(sys.argv[1] + "/port", "w") as output:
        output.write(str(server.sockets[0].getsockname()[1]))
    async with server:
        await asyncio.sleep(60)

asyncio.run(main())
`;

interface CookieCdpComputer {
  readonly files: { uploadFile(bytes: Buffer, path: string): Promise<void> };
  readonly shell: { executeCommand(command: string, cwd?: string, env?: Record<string, string>, timeout?: number):
    Promise<{ readonly exitCode?: number; readonly result?: string }> };
  openPort(port: number, ttlSeconds: number): Promise<{ url: string; close(): Promise<void> }>;
}

/** Expose loopback Chrome to this runtime for one import without moving a cookie file. */
export async function openVmCookieCdp(computer: CookieCdpComputer): Promise<{ url: string; close(): Promise<void> }> {
  const directory = `/tmp/puffle-cookie-cdp-${randomUUID()}`;
  let preview: Awaited<ReturnType<CookieCdpComputer["openPort"]>> | undefined;
  const close = async () => {
    await Promise.allSettled([
      preview?.close(),
      computer.shell.executeCommand(
        `if [ -f ${directory}/pid ]; then kill "$(cat ${directory}/pid)" 2>/dev/null || true; fi; rm -rf ${directory}`,
        undefined, undefined, 10
      )
    ]);
  };
  try {
    const created = await computer.shell.executeCommand(`mkdir -m 700 ${directory}`, undefined, undefined, 10);
    if (created.exitCode !== 0) throw new Error("VM cookie CDP is unavailable");
    await computer.files.uploadFile(Buffer.from(VM_RELAY_SOURCE), `${directory}/relay.py`);
    const started = await computer.shell.executeCommand(
      `nohup python3 ${directory}/relay.py ${directory} >/dev/null 2>&1 </dev/null & echo $! >${directory}/pid; ` +
      `for i in $(seq 1 50); do if [ -s ${directory}/port ]; then cat ${directory}/port; exit 0; fi; sleep 0.1; done; exit 1`,
      undefined, undefined, 10
    );
    const port = Number((started.result ?? "").trim());
    if (started.exitCode !== 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("VM cookie CDP is unavailable");
    }
    preview = await computer.openPort(port, 60);
    return { url: preview.url, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The protocol's own error text for a refused command, such as "No target with given id found". */
export function cdpErrorMessage(answer: object): string | undefined {
  const error = "error" in answer ? (answer as { error?: { message?: unknown; code?: unknown } }).error : undefined;
  return typeof error?.message === "string" ? `${String(error.code ?? "")} ${error.message}`.trim() : undefined;
}

/** Send one browser-level CDP command from the trusted runtime. */
export async function cookieCdp(
  endpoint: string,
  method: string,
  params?: Record<string, unknown>,
  connect?: (url: string) => WebSocket,
  signal?: AbortSignal,
  targetId?: string
): Promise<Record<string, unknown> | null> {
  if (connect === undefined) {
    const scoped = scopedBrowserCdpCommand(endpoint, method, params, signal, targetId);
    if (scoped !== undefined) return scoped;
  }
  const url = endpoint.replace(/^http/u, "ws");
  if (!/^wss?:\/\//u.test(url)) { noteCdpNoAnswer(method, "invalid_endpoint", targetId !== undefined); return null; }
  return new Promise(resolve => {
    let socket: WebSocket;
    let finished = false;
    const onAbort = () => finish(null, "aborted");
    const finish = (result: Record<string, unknown> | null, reason?: string, detail?: string) => {
      if (finished) return;
      finished = true;
      if (result === null) noteCdpNoAnswer(method, reason ?? "no_result", targetId !== undefined, detail);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket?.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null, "timeout"), COOKIE_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { finish(null, "aborted"); return; }
    let sessionId: string | undefined;
    const send = () => socket.send(JSON.stringify({ id: 1, method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) }));
    try {
      socket = connect ? connect(url) : new WebSocket(url);
      socket.addEventListener("open", () => {
        try {
          if (targetId === undefined) send();
          else socket.send(JSON.stringify({ id: 2, method: "Target.attachToTarget", params: { targetId, flatten: true } }));
        }
        catch { finish(null, "send_failed"); }
      });
      socket.addEventListener("message", event => {
        try {
          const answer: unknown = JSON.parse(String(event.data));
          if (typeof answer !== "object" || answer === null || !("id" in answer)) return;
          if (answer.id === 2) {
            const attached = "result" in answer ? answer.result as { sessionId?: unknown } : null;
            if (typeof attached?.sessionId !== "string") { finish(null, "attach_failed", cdpErrorMessage(answer)); return; }
            sessionId = attached.sessionId;
            send();
            return;
          }
          if (answer.id !== 1) return;
          const result = "result" in answer ? answer.result : null;
          finish(typeof result === "object" && result !== null ? result as Record<string, unknown> : null, "error_reply", cdpErrorMessage(answer));
        } catch { finish(null, "unparsable_reply"); }
      });
      socket.addEventListener("error", () => finish(null, "socket_error"));
      socket.addEventListener("close", event => finish(null, "socket_closed", `code ${String((event as CloseEvent).code ?? "unknown")}`));
    } catch (error) { finish(null, "connect_failed", error instanceof Error ? error.message : undefined); }
  });
}
