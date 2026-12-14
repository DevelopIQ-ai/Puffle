import { CLOUD_BROWSER_START_URL } from "./browser-cloud-start-page.ts";
import type { BrowserImageTiming } from "./browser-startup-timing.ts";
export { CLOUD_BROWSER_START_URL };

/**
 * Points a new cloud browser's only tab at its start page. A provider browser
 * opens on about:blank, so the page is opened in a fresh tab and the empty one
 * it was born with is closed behind it. Reuse one connection for the setup so
 * the person does not wait for a new handshake before every command.
 *
 * The whole dance is cosmetic: any step that fails leaves the browser on
 * whatever page it had, which is still a working browser, so nothing here
 * throws.
 */
export async function openCloudBrowserHome(
  endpoint: string | null,
  homeUrl: string | null,
  connect: (url: string) => WebSocket = url => new WebSocket(url),
  signal?: AbortSignal,
  opened?: { targetId?: string }
): Promise<void> {
  await initializeHome(endpoint, homeUrl, connect, signal, false, undefined, opened);
}

/** Set up and capture the new start tab on one bounded connection. */
export async function captureCloudBrowserHomeImage(
  endpoint: string | null,
  connect: (url: string) => WebSocket = url => new WebSocket(url),
  signal?: AbortSignal,
  timing?: BrowserImageTiming,
  opened?: { targetId?: string }
): Promise<string | null> {
  return initializeHome(endpoint, CLOUD_BROWSER_START_URL, connect, signal, true, timing, opened);
}

async function initializeHome(
  endpoint: string | null, homeUrl: string | null,
  connect: (url: string) => WebSocket, signal: AbortSignal | undefined,
  capture: boolean, timing?: BrowserImageTiming, opened?: { targetId?: string }
): Promise<string | null> {
  if (endpoint === null || homeUrl === null || signal?.aborted) return null;
  const url = endpoint.replace(/^http/u, "ws");
  if (!/^wss?:\/\//u.test(url)) return null;
  const startedAt = performance.now();
  const mark = (stage: "socketOpenMs" | "targetsFoundMs" | "attachedMs" | "streamStartedMs" | "frameMs") => {
    if (timing !== undefined) timing[stage] = performance.now() - startedAt;
  };
  // Keep image commands separate from the IDs used for closing blank tabs.
  const ATTACH = 1_000_001, ENABLE = 1_000_002;
  const READY = 1_000_004, STREAM = 1_000_005, ACTIVATE = 1_000_006;
  const ACK = 1_000_007, STOP = 1_000_008;
  return new Promise(resolve => {
    let socket: WebSocket | undefined;
    let finished = false;
    let blankTargets: string[] = [];
    let sessionId: string | undefined;
    let pageReady = false;
    let image: string | null = null;
    const pendingCloses = new Set<number>();
    const finish = (result: string | null = null, outcome: BrowserImageTiming["outcome"] = result === null ? "unavailable" : "frame") => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (capture && timing !== undefined) timing.outcome = outcome;
      try {
        if (sessionId !== undefined) socket?.send(JSON.stringify({ id: STOP, method: "Page.stopScreencast", sessionId }));
      } catch { /* Closing also detaches the temporary capture session. */ }
      try { socket?.close(); } catch { /* The start page is optional. */ }
      resolve(result);
    };
    const onAbort = () => finish();
    const timer = setTimeout(() => finish(image, image === null ? "timeout" : "frame"), 1_000);
    const send = (id: number, method: string, params?: Record<string, unknown>, attached = false) => {
      if (finished) return;
      try { socket!.send(JSON.stringify({ id, method, params, ...(attached ? { sessionId } : {}) })); }
      catch { finish(); }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      socket = connect(url);
      socket.addEventListener("error", () => finish());
      socket.addEventListener("close", () => finish());
      socket.addEventListener("open", () => { mark("socketOpenMs"); send(1, "Target.getTargets"); });
      socket.addEventListener("message", event => {
        if (finished) return;
        try {
          const message = JSON.parse(String(event.data));
          if (capture && pageReady && message.method === "Page.screencastFrame" && sessionId !== undefined && message.sessionId === sessionId) {
            const data = message.params?.data;
            if (typeof data !== "string" || data.length === 0 || data.length > 2_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) { finish(); return; }
            if (image === null) { mark("frameMs"); image = data; }
            send(ACK, "Page.screencastFrameAck", { sessionId: message.params.sessionId }, true);
            if (pendingCloses.size === 0) finish(image);
            return;
          }
          if (![1, 2, ATTACH, ENABLE, READY, STREAM, ACTIVATE].includes(message.id) && !pendingCloses.has(message.id)) return;
          if (message.error !== undefined || message.result == null) { finish(); return; }
          if (message.id === 1) {
            mark("targetsFoundMs");
            if (!Array.isArray(message.result.targetInfos)) { finish(); return; }
            blankTargets = message.result.targetInfos.filter((target: { type?: unknown; url?: unknown; targetId?: unknown } | null) =>
              target?.type === "page" && target.url === "about:blank" && typeof target.targetId === "string"
            ).map((target: { targetId: string }) => target.targetId);
            send(2, "Target.createTarget", { url: homeUrl, background: false });
          } else if (message.id === 2) {
            if (typeof message.result.targetId !== "string") { finish(); return; }
            if (opened !== undefined) opened.targetId = message.result.targetId;
            blankTargets.forEach((targetId, index) => {
              const id = index + 3;
              pendingCloses.add(id);
              send(id, "Target.closeTarget", { targetId });
            });
            if (capture) {
              send(ACTIVATE, "Target.activateTarget", { targetId: message.result.targetId });
              send(ATTACH, "Target.attachToTarget", { targetId: message.result.targetId, flatten: true });
            } else if (pendingCloses.size === 0) finish();
          } else if (message.id === ATTACH) {
            if (typeof message.result.sessionId !== "string") { finish(); return; }
            sessionId = message.result.sessionId;
            mark("attachedMs");
            send(ENABLE, "Page.enable", undefined, true);
          } else if (message.id === ENABLE && capture) {
            send(READY, "Runtime.evaluate", {
              expression: `(document.readyState === 'loading' ? new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once:true})) : Promise.resolve()).then(() => location.hostname === ${JSON.stringify(new URL(homeUrl).hostname)})`,
              awaitPromise: true, returnByValue: true
            }, true);
          } else if (message.id === READY) {
            if (message.result.exceptionDetails || message.result.result?.value !== true) { finish(); return; }
            pageReady = true;
            send(STREAM, "Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1200, maxHeight: 900, everyNthFrame: 1 }, true);
          } else if (message.id === STREAM) {
            mark("streamStartedMs");
          } else if (pendingCloses.has(message.id)) {
            pendingCloses.delete(message.id);
            if (pendingCloses.size === 0 && (!capture || image !== null)) finish(image);
          }
        } catch { finish(); }
      });
    } catch { finish(); }
  });
}

/**
 * Closes tabs by id on a short connection. Used when a chat leaves a browser
 * that stays up for other chats. It waits briefly for each answer and never
 * throws: a tab that is already gone is the outcome the caller wanted.
 */
export async function closeCloudBrowserTabs(
  endpoint: string,
  targetIds: readonly string[],
  connect: (url: string) => WebSocket = url => new WebSocket(url)
): Promise<void> {
  const url = endpoint.replace(/^http/u, "ws");
  if (!/^wss?:\/\//u.test(url) || targetIds.length === 0) return;
  await new Promise<void>(resolve => {
    let socket: WebSocket | undefined;
    const waiting = new Set<number>();
    const finish = () => {
      clearTimeout(timer);
      try { socket?.close(); } catch { /* Closing is best effort. */ }
      resolve();
    };
    const timer = setTimeout(finish, 3_000);
    try {
      socket = connect(url);
      socket.addEventListener("error", finish);
      socket.addEventListener("close", finish);
      socket.addEventListener("open", () => {
        targetIds.forEach((targetId, index) => {
          waiting.add(index + 1);
          try { socket!.send(JSON.stringify({ id: index + 1, method: "Target.closeTarget", params: { targetId } })); }
          catch { finish(); }
        });
      });
      socket.addEventListener("message", event => {
        try {
          const message = JSON.parse(String(event.data));
          if (typeof message.id === "number") waiting.delete(message.id);
        } catch { /* An unreadable frame is not an answer. */ }
        if (waiting.size === 0) finish();
      });
    } catch { finish(); }
  });
}

/**
 * Opens one new tab on the start page and returns its target id, for a chat
 * that joins a browser other chats are using. It never touches an existing
 * tab. Null when the browser does not answer, in which case the chat's relay
 * opens its tab on the first script call.
 */
export async function openCloudBrowserTab(
  endpoint: string | null,
  homeUrl: string | null,
  connect: (url: string) => WebSocket = url => new WebSocket(url),
  foreground = false
): Promise<string | null> {
  if (endpoint === null || homeUrl === null) return null;
  const url = endpoint.replace(/^http/u, "ws");
  if (!/^wss?:\/\//u.test(url)) return null;
  return new Promise<string | null>(resolve => {
    let socket: WebSocket | undefined;
    const finish = (targetId: string | null) => {
      clearTimeout(timer);
      try { socket?.close(); } catch { /* The tab is optional. */ }
      resolve(targetId);
    };
    const timer = setTimeout(() => finish(null), 3_000);
    try {
      socket = connect(url);
      socket.addEventListener("error", () => finish(null));
      socket.addEventListener("close", () => finish(null));
      socket.addEventListener("open", () => {
        try { socket!.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: homeUrl, background: !foreground } })); }
        catch { finish(null); }
      });
      socket.addEventListener("message", event => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id !== 1) return;
          finish(typeof message.result?.targetId === "string" ? message.result.targetId : null);
        } catch { finish(null); }
      });
    } catch { finish(null); }
  });
}

export async function navigateCloudBrowserTab(
  endpoint: string | null,
  targetId: string,
  pageUrl: string,
  connect: (url: string) => WebSocket = url => new WebSocket(url)
): Promise<boolean> {
  if (endpoint === null) return false;
  const url = endpoint.replace(/^http/u, "ws");
  if (!/^wss?:\/\//u.test(url)) return false;
  return new Promise<boolean>(resolve => {
    let socket: WebSocket | undefined;
    const finish = (navigated: boolean) => {
      clearTimeout(timer);
      try { socket?.close(); } catch {   }
      resolve(navigated);
    };
    const timer = setTimeout(() => finish(false), 5_000);
    const send = (message: Record<string, unknown>) => {
      try { socket!.send(JSON.stringify(message)); } catch { finish(false); }
    };
    try {
      socket = connect(url);
      socket.addEventListener("error", () => finish(false));
      socket.addEventListener("close", () => finish(false));
      socket.addEventListener("open", () => send({ id: 1, method: "Target.attachToTarget", params: { targetId, flatten: true } }));
      socket.addEventListener("message", event => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id === 1) {
            const sessionId = message.result?.sessionId;
            if (typeof sessionId !== "string") { finish(false); return; }
            send({ id: 2, method: "Page.navigate", params: { url: pageUrl }, sessionId });
          } else if (message.id === 2) {
            finish(message.error === undefined && typeof message.result?.errorText !== "string");
          }
        } catch { finish(false); }
      });
    } catch { finish(false); }
  });
}
