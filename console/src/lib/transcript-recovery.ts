import type { TranscriptMessage as EveMessage } from "./transcript-message";
import { messageDeliveryIds } from "./eve-chat";
import {
  prependHistoricalMessages,
  transcriptMessageMatchesKey,
  transcriptMessageSequence,
  transcriptMessageSessionId
} from "./historical-transcript";
import {
  messageContainsPendingText,
  messageFoldsPending,
  pendingMessageForTranscript,
  pendingMessageMatches,
  type PendingChatMessage
} from "./pending-chat-message";

function canonicalPendingMessage(message: EveMessage, pending: PendingChatMessage): boolean {
  return pending.attachments.length === 0 && (pending.attachmentSignatures?.length ?? 0) === 0
    ? messageContainsPendingText(message, pending)
    : pendingMessageMatches(message, pending, { allowMissingDigest: true });
}

function pendingBoundaryIndex(messages: readonly EveMessage[], previousId: string): number {
  return messages.findLastIndex((message) =>
    transcriptMessageMatchesKey(message, previousId)
  );
}

function belongsToPendingSession(message: EveMessage, pending: PendingChatMessage): boolean {
  return pending.sourceSessionId === undefined
    || message.metadata?.optimistic === true
    || transcriptMessageSessionId(message) === pending.sourceSessionId;
}

/** Whether the rendered projection already contains this safety prompt. */
export function projectedPendingMessage(
  messages: readonly EveMessage[],
  pending: PendingChatMessage,
  claimedOptimisticMessageIds?: Set<string>
): boolean {
  const previousId = pending.previousUserMessageId;
  let boundary = previousId == null
    ? -1
    : pendingBoundaryIndex(messages, previousId);
  // When the boundary cannot resolve (an optimistic row id, a live row not yet
  // in stored history, or a row above a compacted page), the last stored user
  // row the send saw bounds the scan instead: this send's copy can only land
  // after it. A missing anchor leaves the scan unbounded, as before.
  if (boundary < 0 && typeof pending.sentAfterStoredMessageId === "string") {
    boundary = pendingBoundaryIndex(messages, pending.sentAfterStoredMessageId);
  }
  const boundarySessionId = boundary < 0 ? undefined : transcriptMessageSessionId(messages[boundary]!);
  const boundarySequence = boundary < 0 ? undefined : transcriptMessageSequence(messages[boundary]!);
  // Inputs folded into an existing turn replace that turn's user row in place,
  // so the boundary row itself can contain this send's canonical copy. The row
  // must still hold another input besides the pending text, or the send is a
  // later repeat of an older message.
  const boundaryMessage = boundary < 0 ? undefined : messages[boundary];
  if (
    pending.turnId === undefined
    && boundaryMessage !== undefined
    && boundaryMessage.metadata?.optimistic !== true
    && belongsToPendingSession(boundaryMessage, pending)
    && messageFoldsPending(boundaryMessage, pending)
  ) return true;
  const firstCandidate = previousId != null && boundary < 0 ? 0 : boundary + 1;
  const deliveryId = pending.eveDeliveryId ?? (pending.deliveryIdSent === true ? pending.deliveryId : undefined);
  const lastCandidate = boundarySequence === undefined && deliveryId === undefined ? firstCandidate : 0;
  for (let index = messages.length - 1; index >= lastCandidate; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    if (!belongsToPendingSession(message, pending)) continue;
    if (message.metadata?.optimistic !== true && deliveryId !== undefined
      && messageDeliveryIds(message).includes(deliveryId) && canonicalPendingMessage(message, pending)) return true;
    // Steering drops the accepted copy into the same turn slot as the message
    // it replaced, so a turn's canonical row can be the proof even when it is
    // the boundary itself. The turn id pins the match before positional rules.
    if (
      pending.turnId !== undefined
      && message.metadata?.turnId === pending.turnId
      && canonicalPendingMessage(message, pending)
    ) return true;
    const sessionId = transcriptMessageSessionId(message);
    const sequence = transcriptMessageSequence(message);
    if (boundarySequence !== undefined && sessionId === boundarySessionId) {
      if (sequence === undefined || sequence < boundarySequence
        || (sequence === boundarySequence && index <= boundary)) continue;
      if (sequence === boundarySequence && pending.turnId === undefined
        && (pending.eveDeliveryId === undefined || pending.unconfirmed === true)
        && !canonicalPendingMessage(message, pending)) continue;
    } else if (index < firstCandidate) {
      continue;
    }
    if (pending.turnId !== undefined) {
      if (
        message.metadata?.optimistic === true
        && !claimedOptimisticMessageIds?.has(message.id)
        && (
          message.metadata.turnId === pending.turnId
          || (pending.deliveryId === undefined && message.metadata.turnId === undefined)
        )
        && messageContainsPendingText(message, pending)
      ) {
        claimedOptimisticMessageIds?.add(message.id);
        return true;
      }
      continue;
    }
    if (
      message.metadata?.optimistic === true
      && !claimedOptimisticMessageIds?.has(message.id)
      && messageContainsPendingText(message, pending)
    ) {
      claimedOptimisticMessageIds?.add(message.id);
      return true;
    }
    if (previousId !== undefined && canonicalPendingMessage(message, pending)) return true;
  }
  return false;
}

/** Carries delivery uncertainty to the same optimistic rows recovery matched. */
export function unconfirmedTranscriptMessageIds(
  messages: readonly EveMessage[],
  pending: PendingChatMessage | null
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (pending !== null) projectedPendingMessage(messages, pending, ids);
  return ids;
}

/** Inserts a safety prompt at its turn boundary without trusting a missing receipt. */
export function insertPendingMessage(
  messages: readonly EveMessage[],
  pendingState: PendingChatMessage,
  imagePreviews?: ReadonlyMap<number, string>
): readonly EveMessage[] {
  const pending = pendingMessageForTranscript(pendingState,
    imagePreviews === undefined ? {} : { imagePreviews });
  const previousId = pendingState.previousUserMessageId;
  const previousIndex = previousId == null
    ? -1
    : pendingBoundaryIndex(messages, previousId);
  const firstCandidate = previousId === undefined
    ? 0
    : previousId !== null && previousIndex < 0
      ? messages.length
      : previousIndex + 1;
  const sameTurn = pendingState.turnId === undefined
    ? -1
    : messages.findIndex((message, index) =>
        (index >= firstCandidate || (
          previousId != null && previousIndex < 0
          && pendingState.sourceSessionId !== undefined
          && transcriptMessageSessionId(message) === pendingState.sourceSessionId
        ))
        && message.metadata?.turnId === pendingState.turnId
        && belongsToPendingSession(message, pendingState)
      );
  if (sameTurn >= 0) {
    // A steer is drawn inside its turn's answer, after the text written before
    // it arrived, so its copy waits after the turn's rows, where that text ends.
    const turnEnd = pendingState.steer === true
      ? messages.findLastIndex((message) => message.metadata?.turnId === pendingState.turnId) + 1
      : sameTurn;
    return [...messages.slice(0, turnEnd), pending, ...messages.slice(turnEnd)];
  }
  if (pendingState.turnId === undefined && pendingState.sentAfterMessageId !== undefined) {
    const boundary = pendingState.sentAfterMessageId === null
      ? -1
      : pendingBoundaryIndex(messages, pendingState.sentAfterMessageId);
    const insertion = boundary < 0 && pendingState.sentAfterMessageId !== null ? messages.length : boundary + 1;
    return [...messages.slice(0, insertion), pending, ...messages.slice(insertion)];
  }
  if (pendingState.turnId !== undefined || previousId === undefined || previousId !== null && previousIndex < 0) {
    return [...messages, pending];
  }
  if (previousId === null) return [pending, ...messages];
  const previous = messages[previousIndex];
  if (previous?.metadata?.optimistic === true) return [...messages, pending];
  const previousTurnId = previous?.metadata?.turnId;
  let insertion = previousIndex + 1;
  while (insertion < messages.length && messages[insertion]?.metadata?.turnId === previousTurnId) insertion += 1;
  return [...messages.slice(0, insertion), pending, ...messages.slice(insertion)];
}

/** Drops failed optimistic copies that durable rows already prove arrived. */
function retireEchoedFailedRows(messages: readonly EveMessage[]): readonly EveMessage[] {
  const deliveredIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user" || message.metadata?.optimistic === true) continue;
    for (const id of messageDeliveryIds(message)) deliveredIds.add(id);
  }
  let changed = false;
  const kept = messages.filter((message) => {
    if (
      message.role !== "user"
      || message.metadata?.optimistic !== true
      || message.metadata?.status !== "failed"
    ) return true;
    if (!messageDeliveryIds(message).some(id => deliveredIds.has(id))) return true;
    changed = true;
    return false;
  });
  return changed ? kept : messages;
}

/** Composes stored rows with browser recovery copies at their shared turn boundary. */
export function composeRecoveredTranscript(
  historicalMessages: readonly EveMessage[],
  liveMessages: readonly EveMessage[],
  pendingMessages: readonly PendingChatMessage[],
  imagePreviewsFor?: (pending: PendingChatMessage) => ReadonlyMap<number, string> | undefined,
  retriedMessageIds: ReadonlySet<string> = new Set()
): readonly EveMessage[] {
  let displayed = retireEchoedFailedRows(prependHistoricalMessages(historicalMessages, liveMessages));
  const claimedOptimisticMessageIds = new Set<string>();
  for (const pending of pendingMessages) {
    if (!projectedPendingMessage(displayed, pending, claimedOptimisticMessageIds)) {
      displayed = insertPendingMessage(displayed, pending,
        pending.deliveryId === undefined ? undefined : imagePreviewsFor?.(pending));
    }
  }
  return displayed;
}
