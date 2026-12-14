import { settledRunFromEvents, type ChatHydration } from "./eve-chat";
import { historicalTranscriptHasCurrentTurn, type HistoricalTranscriptState } from "./historical-transcript";

export type ChatExecutionRecovery =
  | { readonly status: "ready"; readonly source: "session" | "history" }
  | { readonly status: "following"; readonly source: "session" }
  | { readonly status: "recovering" };

/** Session checkpoints own execution. Stored history recovers work absent from them. */
export function chatExecutionRecovery(input: {
  readonly sessionId: string;
  readonly sequence: number;
  readonly observedAt?: string;
  readonly checkpoint: ChatHydration | null;
  readonly history: HistoricalTranscriptState | null;
}): ChatExecutionRecovery {
  const { sessionId, sequence, observedAt, checkpoint, history } = input;
  if (sequence >= 0 && checkpoint?.session.sessionId === sessionId && checkpoint.session.closed !== true) {
    const events = checkpoint.events.slice(checkpoint.priorCount ?? 0);
    let latestSequence = -1;
    for (const event of events) {
      if (event.data !== undefined && "sequence" in event.data && typeof event.data.sequence === "number") {
        latestSequence = Math.max(latestSequence, event.data.sequence);
      }
    }
    const startObserved = events.some(event => event.type === "turn.started" && event.data.sequence === latestSequence);
    if (latestSequence >= sequence && startObserved) {
      const settled = settledRunFromEvents(events, sequence);
      return { status: checkpoint.session.waiting === true && settled !== null && settled.status !== "waiting"
        ? "ready" : "following", source: "session" };
    }
  }
  return historicalTranscriptHasCurrentTurn(history, sessionId, sequence, observedAt)
    ? { status: "ready", source: "history" }
    : { status: "recovering" };
}
