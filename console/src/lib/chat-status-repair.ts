import type { SettledRunStatus } from "./eve-chat";

export interface ChatStatusRepairTarget {
  readonly id: string;
  readonly runSequence: number;
}

export type ChatStatusRepairState = "error" | "unchanged" | "unsettled" | "updated";

export interface ChatStatusRepairOutcome extends ChatStatusRepairTarget {
  readonly state: ChatStatusRepairState;
}

/** Delay after consecutive inconclusive probes, capped at one minute. */
export function statusRepairDelay(failures: number): number {
  const attempts = Math.max(1, Math.floor(failures));
  return Math.min(10_000 * (2 ** (attempts - 1)), 60_000);
}

/**
 * Reconciles chat statuses with bounded concurrency. Each chat is isolated, so
 * one unreadable Eve stream cannot discard the successful results of the rest.
 */
export async function repairChatStatuses(
  chats: readonly ChatStatusRepairTarget[],
  inspect: (chat: ChatStatusRepairTarget) => Promise<SettledRunStatus | null>,
  settle: (chat: ChatStatusRepairTarget, status: SettledRunStatus) => Promise<boolean>,
  concurrency = 4
): Promise<ChatStatusRepairOutcome[]> {
  if (chats.length === 0) return [];
  const outcomes = Array.from<ChatStatusRepairOutcome>({ length: chats.length });
  const workerCount = Math.min(chats.length, Math.max(1, Math.floor(concurrency)));
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const chat = chats[index];
      if (chat === undefined) return;
      try {
        const status = await inspect(chat);
        if (status === null) {
          outcomes[index] = { ...chat, state: "unsettled" };
          continue;
        }
        const updated = await settle(chat, status);
        outcomes[index] = { ...chat, state: updated ? "updated" : "unchanged" };
      } catch {
        outcomes[index] = { ...chat, state: "error" };
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, worker));
  return outcomes;
}
