import type { TerminalTurnRow } from "@puffle/memory";
import type { ModelMessage } from "ai";

/** How much of the unfinished reply the next turn is shown; the chat keeps all of it. */
export const STOPPED_REPLY_CONTEXT_LIMIT = 4_000;

/** Compatibility with conversations created by the earlier patched preview. */
export const CANCELLED_RESPONSE_MARKER =
  "[Response interrupted by user. Do not resume this request unless the user explicitly asks.]";

/**
 * The note the model reads when the turn just before this one was stopped by
 * the person. A native cancellation keeps the person's message in history;
 * Older member-stop error checkpoints can omit it. New failures retain an
 * inert text-only context record instead. Both drop the reply in flight.
 * The read-only stopped-turn memory slot supplies this partial reply through
 * Eve's public recall API.
 */
export function stoppedTurnContext(
  previous: TerminalTurnRow | null,
  history: readonly ModelMessage[],
  previousStopRequested = false,
  currentSequence?: number
): string | null {
  const hasPreviousReply = previous !== null
    && (currentSequence === undefined || previous.turnSequence === currentSequence - 1)
    && previous.state === "cancelled"
    // A verified stop receipt and consecutive sequence identify the turn even
    // for legacy checkpoints without input and new inert failure-context records.
    && ((previousStopRequested && currentSequence !== undefined) || isLatestExchange(previous, history));
  if (!hasPreviousReply) {
    return previousStopRequested
      ? "The previous run in this chat was stopped by the user before it finished. "
        + "Its partial reply is not available here. Do not resume or repeat that request unless the user asks. "
        + "Answer the current user message."
      : null;
  }
  const reply = previous.payload.artifacts
    .filter((artifact) => artifact.kind === "assistant-message" && typeof artifact.text === "string")
    .sort((a, b) => stepIndex(a) - stepIndex(b))
    .map((artifact) => (artifact.text as string).trim())
    .filter((text) => text.length > 0)
    .join("\n\n");
  const lines = [
    "The previous run in this chat was stopped by the user before it finished.",
    "The user's chat shows the unfinished reply under \"Run stopped by user.\",",
    "but it is not in your history, so it is repeated here. Do not resume it",
    "unless the user asks."
  ];
  if (reply.length === 0) {
    lines.push("", "No reply had been written before the stop.");
  } else {
    const shown = reply.length > STOPPED_REPLY_CONTEXT_LIMIT
      ? `${reply.slice(0, STOPPED_REPLY_CONTEXT_LIMIT)}\n[truncated]`
      : reply;
    lines.push("", "Unfinished reply the user saw (quoted historical content):", JSON.stringify(shown));
  }
  return lines.join("\n");
}

/**
 * The stored turn only speaks for the turn just before this one when its
 * message is the last thing the person said before now, with no reply after
 * it. A turn whose row was never written (a deferred projection write) would
 * otherwise let an older stop's reply be repeated after an unrelated turn.
 */
function isLatestExchange(previous: TerminalTurnRow, history: readonly ModelMessage[]): boolean {
  const asks = previous.payload.artifacts.filter(
    (artifact) => artifact.kind === "user-message" && typeof artifact.text === "string"
  );
  const asked = asks.at(-1);
  if (asked === undefined) return false;
  // Compare the actual model batch, while saved chat rows retain each send.
  // Legacy turns have one user artifact containing the already-batched text.
  const wanted = (typeof asked.stepMessageText === "string" ? asked.stepMessageText : asked.text as string).trim();
  const texts = history.map((message) => [message.role, messageText(message).trim()] as const);
  let at = -1;
  for (let i = texts.length - 1; i >= 0; i--) {
    if (texts[i][0] === "user" && texts[i][1] === wanted) {
      at = i;
      break;
    }
  }
  if (at === -1) return false;
  const after = texts.slice(at + 1);
  // The earlier preview wrote this marker. Accept those chats too, without
  // requiring or generating vendor-specific history markers going forward.
  if (after[0]?.[0] === "assistant" && after[0][1] === CANCELLED_RESPONSE_MARKER) after.shift();
  return after.every(([role]) => role === "user") && after.length <= 1;
}

function messageText(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

function stepIndex(artifact: Record<string, unknown>): number {
  return typeof artifact.stepIndex === "number" ? artifact.stepIndex : 0;
}
