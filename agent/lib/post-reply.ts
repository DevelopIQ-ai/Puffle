import { registerShutdownTask } from "./shutdown.ts";

const VERCEL_REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

interface VercelRequestContext {
  get?: () => { waitUntil?: (task: Promise<unknown>) => void } | undefined;
}

/**
 * Keeps work alive past the response or hook that started it. On Vercel the
 * invocation is told to wait for it; everywhere the shutdown drain covers it.
 * Rejections are handled so retained work cannot become an unhandled rejection.
 * Each owner keeps its own pending list, so local drains do not join unrelated work.
 */
export function createPostReplyTracker() {
  const pendingReleases: Array<Promise<unknown>> = [];
  registerShutdownTask(async () => {
    while (pendingReleases.length > 0) {
      const batch = pendingReleases.splice(0);
      await Promise.allSettled(batch);
    }
  });

  /** Whether the request host or long-lived local process retains the task. */
  function runAfterReply(
    task: Promise<unknown>,
    waitUntil: ((task: Promise<unknown>) => void) | undefined = vercelWaitUntil()
  ): boolean {
    const tracked = task.catch((error: unknown) => {
      console.error("post-reply cleanup failed", error instanceof Error ? error.message : String(error));
    });
    pendingReleases.push(tracked);
    void tracked.finally(() => {
      const index = pendingReleases.indexOf(tracked);
      if (index >= 0) pendingReleases.splice(index, 1);
    });
    waitUntil?.(tracked);
    // The local Node server keeps running between requests and drains this
    // list on shutdown. It does not need a request-scoped waitUntil. Vercel
    // still requires explicit retention, including when its context is absent.
    return waitUntil !== undefined || (!process.env.VERCEL && !process.env.VERCEL_ENV);
  }
  return { runAfterReply, pendingReleases };
}

export const { runAfterReply } = createPostReplyTracker();

function vercelWaitUntil(): ((task: Promise<unknown>) => void) | undefined {
  const context = (globalThis as Record<symbol, VercelRequestContext | undefined>)[VERCEL_REQUEST_CONTEXT];
  const waitUntil = context?.get?.()?.waitUntil;
  return typeof waitUntil === "function" ? waitUntil : undefined;
}
