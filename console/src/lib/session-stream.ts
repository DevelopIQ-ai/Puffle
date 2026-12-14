import { resolveSessionToken, type SessionToken } from "./session-auth";
import { authTraceHeaders } from "./session-replay";

/** A rejected stream read can refresh once without replaying a message send. */
export async function fetchSessionStream(
  token: SessionToken,
  url: string | URL,
  init: Omit<RequestInit, "method" | "body">,
  fetcher: typeof fetch = fetch
): Promise<Response> {
  const request = async (forceRefresh: boolean): Promise<Response> => {
    if (forceRefresh) init.signal?.throwIfAborted();
    const bearer = await resolveSessionToken(token, forceRefresh);
    if (forceRefresh) init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${bearer}`);
    for (const [name, value] of Object.entries(authTraceHeaders())) headers.set(name, value);
    return fetcher(url, { ...init, method: "GET", headers });
  };
  const response = await request(false);
  if (response.status !== 401) return response;
  await response.body?.cancel().catch(() => undefined);
  return request(true);
}

const PARKED_SESSION_RETRY_MS = 1_000;
const PARKED_SESSION_RETRY_MAX_MS = 30_000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Resolves as soon as a parked session records a new event, such as a turn
 * a teammate, another tab or an agent started. The stream is opened at its
 * tail, so the first event read is the one already seen; the server ends an
 * idle stream after a while and this reopens it. Resolves false when aborted.
 */
export async function waitForSessionActivity(
  token: SessionToken,
  sessionId: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  const url = `/eve/v1/session/${encodeURIComponent(sessionId)}/stream?startIndex=-1&includeTailIndex=1`;
  let seen: string | undefined;
  let failures = 0;
  while (!signal.aborted) {
    try {
      const response = await fetchSessionStream(token, url, { signal }, fetcher);
      if (!response.ok || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`session stream ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const tailHeader = response.headers.get("x-eve-stream-tail-index");
      const tail = tailHeader === null ? undefined : Number(tailHeader);
      let cursor = tail !== undefined && Number.isSafeInteger(tail) && tail >= -1 ? Math.max(0, tail) : undefined;
      if (response.headers.get("x-eve-stream-version") === "27" && cursor !== undefined) {
        seen ??= `native:${tail}`;
      }
      let buffered = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim() === "") continue;
          let id: string | undefined;
          try {
            const record = JSON.parse(line) as { $eve?: string; next?: number; facts?: unknown[]; progress?: unknown; meta?: { id?: string } };
            if (record.$eve === "position" && Number.isSafeInteger(record.next) && record.next! >= 0) {
              cursor = record.next;
              continue;
            }
            if (record.$eve !== undefined) continue;
            if (Array.isArray(record.facts) || record.progress !== undefined) {
              id = cursor === undefined ? `native:${line}` : `native:${cursor++}`;
            } else {
              id = record.meta?.id;
            }
          } catch {
            continue;
          }
          if (typeof id !== "string") continue;
          if (seen === undefined) {
            seen = id;
            continue;
          }
          if (id !== seen) {
            await reader.cancel().catch(() => undefined);
            return true;
          }
        }
      }
      failures = 0;
    } catch {
      if (signal.aborted) return false;
      failures += 1;
    }
    await pause(Math.min(PARKED_SESSION_RETRY_MAX_MS, PARKED_SESSION_RETRY_MS * 2 ** failures), signal);
  }
  return false;
}
