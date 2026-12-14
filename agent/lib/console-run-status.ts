import type { ChatRunStatus } from "./console-store";
import { registerShutdownTask } from "./shutdown";

const pendingWrites = new Set<Promise<void>>();
const sessionWriteChains = new Map<string, Promise<void>>();
const SHUTDOWN_TIMEOUT_MS = 2_000;

/**
 * Starts an advisory chat-status write without putting it in Eve's event path.
 * Eve calls channel event handlers before it appends the event to the durable
 * stream, so awaiting this database write can hide a terminal turn event even
 * after the final answer is visible.
 */
export function reportChatRunStatus(write: () => Promise<void>, warn: (message: string) => void = console.warn): void {
  let pending: Promise<void>;
  try {
    pending = write().catch((cause: unknown) => {
      warn(`[eve-channel] could not record chat run status: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
  } catch (cause) {
    warn(`[eve-channel] could not record chat run status: ${cause instanceof Error ? cause.message : String(cause)}`);
    return;
  }
  pendingWrites.add(pending);
  void pending.finally(() => pendingWrites.delete(pending));
}

/**
 * Like reportChatRunStatus, but serializes one session's writes in emission
 * order. A turn's registration insert and its waiting/running transitions are
 * separate detached writes; unordered, a transition update can commit before
 * the insert and silently apply to zero rows, leaving the chat stuck on
 * `running` while it is actually parked on input.
 */
export function reportSessionChatRunStatus(
  sessionId: string,
  write: () => Promise<void>,
  warn: (message: string) => void = console.warn
): void {
  const prior = sessionWriteChains.get(sessionId) ?? Promise.resolve();
  const next = prior.then(() => new Promise<void>((resolve) => {
    reportChatRunStatus(async () => {
      try {
        await write();
      } finally {
        resolve();
      }
    }, warn);
  }));
  sessionWriteChains.set(sessionId, next);
  pendingWrites.add(next);
  void next.finally(() => {
    pendingWrites.delete(next);
    if (sessionWriteChains.get(sessionId) === next) sessionWriteChains.delete(sessionId);
  });
}

export async function waitForSessionChatRunStatusWrites(sessionId: string): Promise<void> {
  await sessionWriteChains.get(sessionId);
}

/** Waits briefly for detached writes during a graceful process shutdown. */
export async function drainChatRunStatusWrites(timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (pendingWrites.size > 0) {
    const batch = [...pendingWrites];
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      for (const pending of batch) pendingWrites.delete(pending);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      Promise.allSettled(batch).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining);
      })
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (completed) continue;
    for (const pending of batch) pendingWrites.delete(pending);
    return;
  }
}

registerShutdownTask(drainChatRunStatusWrites);

/**
 * Every tool result, tool request, partial result and finished message reports
 * `running`, and almost all of them land on a chat this process already marked
 * running for the same turn: the update then matches no row and is only a round
 * trip. A repeat is skipped for a while instead. Every other status is always
 * written. A wait recorded by another instance is not visible here, so the
 * repeat is still sent once the last one is older than the reassert window: a
 * chat another instance parked returns to running within that window of its
 * next activity here.
 */
export const RUNNING_REASSERT_MS = 15_000;
const RUN_WRITE_MEMORY = 2_000;
const lastRunWrites = new Map<string, { status: ChatRunStatus; sequence: number; at: number }>();

export function noteChatRunWrite(sessionId: string, status: ChatRunStatus, sequence: number, now = Date.now()): void {
  lastRunWrites.delete(sessionId);
  if (lastRunWrites.size >= RUN_WRITE_MEMORY) {
    const oldest = lastRunWrites.keys().next().value;
    if (oldest !== undefined) lastRunWrites.delete(oldest);
  }
  lastRunWrites.set(sessionId, { status, sequence, at: now });
}

/** Whether a reported transition still needs its database write. Records the write it allows. */
export function shouldWriteChatRunTransition(
  sessionId: string,
  status: ChatRunStatus,
  sequence: number,
  now = Date.now()
): boolean {
  const last = lastRunWrites.get(sessionId);
  if (status === "running" && last !== undefined && last.sequence === sequence) {
    // A settled turn never returns to running at the same sequence; the
    // update's own guard would refuse it.
    if (last.status === "done" || last.status === "failed") return false;
    if (last.status === "running" && now - last.at < RUNNING_REASSERT_MS) return false;
  }
  noteChatRunWrite(sessionId, status, sequence, now);
  return true;
}

/** Test seam. */
export function forgetChatRunWrites(): void {
  lastRunWrites.clear();
}
