export interface OptimisticRun {
  acknowledged: boolean;
  previousSequence: number;
}

export function updateOptimisticRun(
  current: ReadonlyMap<string, OptimisticRun>,
  sessionId: string,
  running: boolean,
  previousSequence: number
): ReadonlyMap<string, OptimisticRun> {
  if (running && current.has(sessionId)) return current;
  if (!running && !current.has(sessionId)) return current;
  const next = new Map(current);
  if (running) next.set(sessionId, { acknowledged: false, previousSequence });
  else next.delete(sessionId);
  return next;
}

export function reconcileOptimisticRuns(
  current: ReadonlyMap<string, OptimisticRun>,
  chats: ReadonlyMap<string, { runSequence: number; status: string }>
): ReadonlyMap<string, OptimisticRun> {
  let next: Map<string, OptimisticRun> | undefined;
  for (const [chatId, run] of current) {
    const chat = chats.get(chatId);
    if (chat === undefined || chat.runSequence <= run.previousSequence) continue;
    if (chat.status === "running" && !run.acknowledged) {
      next ??= new Map(current);
      next.set(chatId, { ...run, acknowledged: true });
    } else if (chat.status !== "running") {
      next ??= new Map(current);
      next.delete(chatId);
    }
  }
  return next ?? current;
}

/**
 * Clears a reload-time running hint only when Eve proved that exact sequence
 * terminal and a later chat-list read agrees. The paired evidence is stronger
 * than an ordinary same-sequence idle row, which may predate a new send.
 */
export function reconcileTerminalRepairs(
  current: ReadonlyMap<string, OptimisticRun>,
  chats: ReadonlyMap<string, { runSequence: number; status: string }>,
  terminalSequences: ReadonlyMap<string, number>
): ReadonlyMap<string, OptimisticRun> {
  let next: Map<string, OptimisticRun> | undefined;
  for (const [chatId, sequence] of terminalSequences) {
    if (!current.has(chatId)) continue;
    const chat = chats.get(chatId);
    if (chat === undefined || chat.runSequence !== sequence) continue;
    if (chat.status === "running" || chat.status === "queued") continue;
    next ??= new Map(current);
    next.delete(chatId);
  }
  return next ?? current;
}
