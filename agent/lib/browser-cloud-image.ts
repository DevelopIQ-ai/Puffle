import type { BrowserImageTiming } from "./browser-startup-timing.ts";

/**
 * Capture the currently visible page without navigating or changing tabs. With
 * `onlyTargetIds`, only those pages are considered, so a browser shared by
 * several chats never shows one chat the page of another. An empty list means
 * the chat has no page to show.
 */
export async function captureCloudBrowserCurrentImage(
  endpoint: string | null,
  connect: (url: string) => WebSocket = url => new WebSocket(url),
  signal?: AbortSignal,
  timing?: BrowserImageTiming,
  onlyTargetIds?: readonly string[]
): Promise<string | null> {
  if (endpoint === null || signal?.aborted || (onlyTargetIds !== undefined && onlyTargetIds.length === 0)) return null;
  const url = endpoint.replace(/^http/u, "ws");
  if (!/^wss?:\/\//u.test(url)) return null;
  const started = performance.now();
  const mark = (stage: keyof Omit<BrowserImageTiming, "outcome">) => {
    if (timing !== undefined) timing[stage] = performance.now() - started;
  };
  return new Promise(resolve => {
    let socket: WebSocket | undefined, sessionId: string | undefined;
    let finished = false, next = 0, streaming = false;
    const pending = new Map<number, { resolve(result: Record<string, unknown>): void; reject(error: Error): void }>();
    const finish = (image: string | null = null, outcome: BrowserImageTiming["outcome"] = image === null ? "unavailable" : "frame") => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (timing !== undefined) timing.outcome = outcome;
      for (const waiter of pending.values()) waiter.reject(new Error("capture ended"));
      pending.clear();
      try { if (streaming) socket?.send(JSON.stringify({ id: ++next, method: "Page.stopScreencast", sessionId })); }
      catch { /* Closing detaches every temporary session. */ }
      try { socket?.close(); } catch { /* A first image is optional. */ }
      resolve(image);
    };
    const abort = () => finish();
    const timer = setTimeout(() => finish(null, "timeout"), 1_000);
    const call = (method: string, params: Record<string, unknown> = {}, attached?: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
      if (finished) { reject(new Error("capture ended")); return; }
      const id = ++next;
      pending.set(id, { resolve, reject });
      try { socket!.send(JSON.stringify({ id, method, params, ...(attached === undefined ? {} : { sessionId: attached }) })); }
      catch { finish(); }
    });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      socket = connect(url);
      if (finished) { socket.close(); return; }
      socket.addEventListener("error", () => finish());
      socket.addEventListener("close", () => finish());
      socket.addEventListener("message", event => {
        if (finished) return;
        try {
          const message = JSON.parse(String(event.data));
          if (streaming && message.method === "Page.screencastFrame" && message.sessionId === sessionId) {
            const data = message.params?.data;
            if (typeof data !== "string" || data.length === 0 || data.length > 2_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) { finish(); return; }
            mark("frameMs");
            socket!.send(JSON.stringify({ id: ++next, method: "Page.screencastFrameAck", params: { sessionId: message.params.sessionId }, sessionId }));
            finish(data);
          } else {
            const waiter = pending.get(message.id);
            if (waiter === undefined) return;
            pending.delete(message.id);
            if (message.error || message.result == null) waiter.reject(new Error("capture command failed"));
            else waiter.resolve(message.result);
          }
        } catch { finish(); }
      });
      socket.addEventListener("open", () => {
        mark("socketOpenMs");
        void (async () => {
          const targets = await call("Target.getTargets");
          mark("targetsFoundMs");
          if (!Array.isArray(targets.targetInfos) || targets.targetInfos.length > 64) { finish(); return; }
          const pages = targets.targetInfos.filter(target => target?.type === "page" && typeof target.targetId === "string"
            && (onlyTargetIds === undefined || onlyTargetIds.includes(target.targetId)));
          // Probe in parallel, but retain target order when several browser
          // windows report visible pages. Never activate a background page.
          const candidates = await Promise.all(pages.map(async target => {
            try {
              const attached = await call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
              if (typeof attached.sessionId !== "string") return null;
              const visible = await call("Runtime.evaluate", { expression: "document.visibilityState === 'visible'", returnByValue: true }, attached.sessionId);
              return !visible.exceptionDetails && (visible.result as { value?: unknown } | undefined)?.value === true ? attached.sessionId : null;
            } catch { return null; }
          }));
          if (finished) return;
          sessionId = candidates.find(candidate => candidate !== null) ?? undefined;
          if (sessionId === undefined) { finish(); return; }
          mark("attachedMs");
          streaming = true;
          await Promise.all([
            call("Page.enable", {}, sessionId),
            call("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1200, maxHeight: 900, everyNthFrame: 1 }, sessionId)
              .then(() => { if (!finished) mark("streamStartedMs"); })
          ]);
        })().catch(() => finish());
      });
    } catch { finish(); }
  });
}
