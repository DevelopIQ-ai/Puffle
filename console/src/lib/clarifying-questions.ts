import type { TranscriptToolPart as EveDynamicToolPart, TranscriptMessage as EveMessage, TranscriptInputRequest as EveMessageInputRequest, TranscriptPart as EveMessagePart, TranscriptAnswer as InputResponse } from "./transcript-message";
import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";
import type { ChatRun } from "./console-api";
import { stripModelCitationTokens } from "./channel-message";
import { copyTranscriptIdentity } from "./historical-transcript";

/**
 * A request's prompt and option labels are model text, so grounded-search
 * citation marks can be embedded in them and must not reach the card. Stored
 * requests are cleaned by the agent's transcript projection; live parts still
 * carry the marks, so text the card shows is cleaned at the render seam.
 */
export function sanitizedInputRequest(request: EveMessageInputRequest): EveMessageInputRequest;
export function sanitizedInputRequest(request: EveMessageInputRequest | undefined): EveMessageInputRequest | undefined;
export function sanitizedInputRequest(request: EveMessageInputRequest | undefined): EveMessageInputRequest | undefined {
  if (request === undefined) return undefined;
  return {
    ...request,
    prompt: stripModelCitationTokens(request.prompt).trim(),
    ...(request.options === undefined ? {} : {
      options: request.options.map((option) => ({
        ...option,
        label: stripModelCitationTokens(option.label).trim(),
        ...(option.description === undefined ? {} : { description: stripModelCitationTokens(option.description).trim() })
      }))
    })
  };
}

/** Stored resolutions omit the response body but still settle the tool part. */
export function inputRequestSettled(part: EveDynamicToolPart): boolean {
  return part.toolMetadata?.eve?.inputResponse !== undefined
    || part.state === "approval-responded"
    || part.state === "output-available"
    || part.state === "output-error"
    || part.state === "output-denied";
}

/**
 * A question eve closed without an answer: the person sent a message that
 * fit none of its options instead of answering, and eve moved on.
 */
export function inputRequestSkipped(part: EveDynamicToolPart, sentPast = false): boolean {
  const eve = part.toolMetadata?.eve;
  if (eve?.inputRequest?.kind !== "question" || eve.inputResponse !== undefined) return false;
  if (part.state === "output-error" || part.state === "output-denied") return false;
  return sentPast || inputRequestSettled(part);
}

/**
 * Whether a message was sent after this one, which is what closes an open
 * question live: eve does not rewrite the parked part until the chat is
 * reloaded, but the card is gone from the dock as soon as a newer message owns
 * the turn, and the question it left should read as skipped rather than vanish.
 */
export function sentPastMessage(messages: readonly EveMessage[], messageIndex: number): boolean {
  return messages.some((message, index) => index > messageIndex && message.role === "user");
}

/** A turn status beyond which the turn's open questions can no longer be answered. */
export function inputRequestTurnDead(status: string | undefined): boolean {
  return status === "failed" || status === "stopped" || status === "cancelled";
}

/**
 * A question nobody can answer anymore: the run or session that owned it ended
 * while the ask was still open, so showing it as live invites an answer that
 * goes nowhere. `gone` is the caller's dead signal, taken from state the
 * console already reads (the turn's terminal run status, a closed or
 * rolled-over session, or the chat row that says the run is over), never a
 * timer guess.
 */
export function inputRequestExpired(part: EveDynamicToolPart, gone: boolean): boolean {
  const eve = part.toolMetadata?.eve;
  if (eve?.inputRequest?.kind !== "question" || eve.inputResponse !== undefined) return false;
  if (inputRequestSettled(part)) return false;
  return gone;
}

/**
 * The answers eve would read out of a composer message while questions are
 * open, matching eve's own `resolveTextToResponses`: an option id, label or
 * 1-based number, or the text itself where the question allows freeform. Eve
 * consumes such a message as the answer but the transcript would still hold it
 * as a user message, so the console sends those responses itself and the words
 * appear once, on the card.
 */
export function composerAnswers(text: string, open: readonly EveDynamicToolPart[]): readonly InputResponse[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  const lowered = trimmed.toLowerCase();
  return open.flatMap((part): InputResponse[] => {
    const request = part.toolMetadata?.eve?.inputRequest;
    if (part.toolMetadata?.eve?.inputSubmitted === true) return [];
    if (request?.kind !== "question") return [];
    const options = request.options ?? [];
    const option = options.find((candidate) => candidate.id.toLowerCase() === lowered)
      ?? options.find((candidate) => candidate.label.toLowerCase() === lowered)
      ?? optionAt(options, Number(lowered));
    if (option !== undefined) return [{ optionId: option.id, requestId: request.requestId }];
    if (request.allowFreeform === true || options.length === 0) return [{ requestId: request.requestId, text: trimmed }];
    return [];
  });
}

function optionAt<T>(options: readonly T[], index: number): T | undefined {
  return Number.isInteger(index) && index > 0 && index <= options.length ? options[index - 1] : undefined;
}

/**
 * Finds every unanswered question that parked the current chat. A continuation
 * may retain the original part without rewriting it with response metadata, so
 * only the newest message can still own a live question card.
 */
export function pendingClarifyingQuestions(
  messages: readonly EveMessage[],
  runs: readonly ChatRun[] = [],
  events: readonly MessageStreamEvent[] = []
): EveDynamicToolPart[] {
  const pending = messages.flatMap((message, messageIndex) => {
    const turnId = message.metadata?.turnId;
    if (turnId !== undefined && runs.some((run) => run.id === turnId && inputRequestTurnDead(run.status))) {
      return [];
    }
    if (messageIndex < messages.length - 1) return [];
    return message.parts.filter((part): part is EveDynamicToolPart => {
      if (part.type !== "dynamic-tool") return false;
      const metadata = part.toolMetadata?.eve;
      return metadata?.inputRequest?.kind === "question" && metadata.inputSubmitted !== true && !inputRequestSettled(part);
    });
  });
  if (pending.length < 2 || events.length === 0) return pending;
  const callOrder = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "actions.requested") continue;
    for (const action of event.data.actions) {
      if (!callOrder.has(action.callId)) callOrder.set(action.callId, callOrder.size);
    }
  }
  if (pending.some((part) => !callOrder.has(part.toolCallId))) return pending;
  return pending.sort((left, right) => callOrder.get(left.toolCallId)! - callOrder.get(right.toolCallId)!);
}

export interface RetainedInputQuestionMessage {
  readonly message: EveMessage;
  readonly index: number;
  readonly previousMessageId?: string;
  readonly nextMessageId?: string;
}

/** A submitted answer batch awaiting confirmation in the durable transcript. */
export interface PendingClarifyingResponses {
  readonly responses: readonly InputResponse[];
  readonly questions: readonly RetainedInputQuestionMessage[];
  readonly minimumSequence: number;
  readonly delivery: "parked" | "dispatched" | "unconfirmed";
}

const PENDING_RESPONSES_PREFIX = "console-pending-question-responses:";

function pendingResponsesKey(tenantKey: string, sessionId: string): string {
  return `${PENDING_RESPONSES_PREFIX}${tenantKey}:${sessionId}`;
}

/** Session storage survives a reload without sharing answers with another tab. */
export function readPendingClarifyingResponses(
  tenantKey: string,
  sessionId: string | undefined
): readonly PendingClarifyingResponses[] {
  if (typeof window === "undefined" || sessionId === undefined) return [];
  try {
    const stored = window.sessionStorage.getItem(pendingResponsesKey(tenantKey, sessionId));
    if (stored === null) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((batch): batch is PendingClarifyingResponses =>
      typeof batch === "object" && batch !== null
      && Number.isSafeInteger(batch.minimumSequence) && batch.minimumSequence >= 0
      && (batch.delivery === "parked" || batch.delivery === "dispatched" || batch.delivery === "unconfirmed")
      && Array.isArray(batch.responses) && batch.responses.length > 0
      && batch.responses.every((response: unknown) =>
        typeof response === "object" && response !== null
        && typeof (response as InputResponse).requestId === "string"
      )
      && Array.isArray(batch.questions)
    );
  } catch {
    return [];
  }
}

export function keepPendingClarifyingResponses(
  tenantKey: string,
  sessionId: string,
  batches: readonly PendingClarifyingResponses[]
): boolean {
  if (typeof window === "undefined") return false;
  try {
    const key = pendingResponsesKey(tenantKey, sessionId);
    if (batches.length === 0) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(batches));
    return true;
  } catch {
    return false;
  }
}

/** Native responses resume their question's owner; legacy answers start a new turn. */
export function nextClarifyingResponseSequence(events: readonly MessageStreamEvent[], requestIds: readonly string[] = []): number {
  let latest = -1;
  const requested = new Set(requestIds);
  const owners = new Map<string, number>();
  for (const event of events) {
    if (!("data" in event) || event.data === undefined || !("sequence" in event.data)) continue;
    const sequence = event.data.sequence;
    if (typeof sequence === "number" && Number.isSafeInteger(sequence)) {
      latest = Math.max(latest, sequence);
      if (sequence >= 0 && event.type === "input.requested" && event.meta?.position !== undefined) {
        for (const request of event.data.requests) {
          if (requested.has(request.requestId)) owners.set(request.requestId, sequence);
        }
      }
    }
  }
  if (requested.size > 0 && owners.size === requested.size && new Set(owners.values()).size === 1) {
    return owners.values().next().value!;
  }
  return latest + 1;
}

/**
 * Keep a browser copy until stored history can render every answer itself.
 * An answered or ignored `input.resolved` proves eve accepted the answer, but that event
 * only re-reads while it sits inside the transcript page: a long turn's
 * answers fall out of the page long before the turn is stored, so the copy
 * has to outlive stream confirmation. It retires on stored coverage, the
 * same rule the retained question snapshots already prune on.
 */
export function pendingClarifyingResponsesAwaitingHistory(
  batches: readonly PendingClarifyingResponses[],
  historical: readonly EveMessage[],
  events: readonly MessageStreamEvent[] = []
): readonly PendingClarifyingResponses[] {
  // A skipped question stores no response, only its settled state.
  const stored = new Set(historical.flatMap((message) => message.parts.flatMap((part) => {
    if (part.type !== "dynamic-tool" || !inputRequestSettled(part)) return [];
    const requestId = part.toolMetadata?.eve?.inputRequest?.requestId;
    return requestId === undefined ? [] : [requestId];
  })));
  const streamConfirmed = new Set<string>();
  for (const event of events) {
    if (event.type !== "input.resolved") continue;
    for (const resolution of event.data.resolutions) {
      if (resolution.kind === "question" && (resolution.outcome === "answered" || resolution.outcome === "ignored")) {
        streamConfirmed.add(resolution.requestId);
      }
    }
  }
  return batches
    .map((batch) => {
      // A confirmed delivery no longer needs the unconfirmed-send reconcile;
      // the copy stays only to render until the turn is stored.
      if (
        batch.delivery === "unconfirmed"
        && batch.responses.every((response) => stored.has(response.requestId) || streamConfirmed.has(response.requestId))
      ) return { ...batch, delivery: "dispatched" as const };
      return batch;
    })
    .filter((batch) => batch.responses.some((response) => !stored.has(response.requestId)));
}

function questionRequestId(part: EveMessagePart): string | undefined {
  if (part.type !== "dynamic-tool") return undefined;
  const request = part.toolMetadata?.eve?.inputRequest;
  return request?.kind === "question" ? request.requestId : undefined;
}

/**
 * A compact history or live update can briefly carry only part of a question
 * batch. Keep the questions this browser answered in their original turn until
 * the canonical transcript includes them again.
 */
export function retainAnsweredQuestions(
  messages: readonly EveMessage[],
  answered: ReadonlyMap<string, InputResponse>,
  retained: readonly RetainedInputQuestionMessage[]
): readonly EveMessage[] {
  if (answered.size === 0 || retained.length === 0) return messages;
  const visible = [...messages];
  for (const snapshot of retained) {
    const questions = snapshot.message.parts.filter((part) => {
      const requestId = questionRequestId(part);
      return requestId !== undefined && answered.has(requestId);
    });
    if (questions.length === 0) continue;
    const existingIndex = visible.findIndex((message) =>
      message.id === snapshot.message.id && message.metadata?.turnId === snapshot.message.metadata?.turnId
    );
    if (existingIndex < 0) {
      const beforeIndex = snapshot.nextMessageId === undefined
        ? -1 : visible.findIndex((message) => message.id === snapshot.nextMessageId);
      const afterIndex = snapshot.previousMessageId === undefined
        ? -1 : visible.findIndex((message) => message.id === snapshot.previousMessageId);
      const insertion = beforeIndex >= 0 ? beforeIndex
        : afterIndex >= 0 ? afterIndex + 1
          : Math.min(snapshot.index, visible.length);
      visible.splice(insertion, 0, snapshot.message);
      continue;
    }
    const current = visible[existingIndex]!;
    const questionIds = new Set(questions.map((part) => questionRequestId(part)!));
    const present = new Map(current.parts.flatMap((part) => {
      const requestId = questionRequestId(part);
      return requestId === undefined ? [] : [[requestId, part] as const];
    }));
    if (questions.every((part) => present.has(questionRequestId(part)!))) continue;
    const restored = questions.map((part) => present.get(questionRequestId(part)!) ?? part);
    const firstQuestion = current.parts.findIndex((part) => questionIds.has(questionRequestId(part) ?? ""));
    const parts = firstQuestion < 0
      ? [...current.parts, ...restored]
      : current.parts.flatMap((part, index) =>
        index === firstQuestion ? restored
          : questionIds.has(questionRequestId(part) ?? "") ? [] : [part]
      );
    visible[existingIndex] = copyTranscriptIdentity(current, { ...current, parts });
  }
  return visible;
}

/** Release browser copies after durable history has every submitted answer. */
export function pruneRetainedInputQuestions(
  retained: readonly RetainedInputQuestionMessage[],
  historical: readonly EveMessage[],
  answered: ReadonlyMap<string, InputResponse>
): readonly RetainedInputQuestionMessage[] {
  const remaining = retained.filter((snapshot) => {
    const requestIds = snapshot.message.parts.flatMap((part) => {
      const requestId = questionRequestId(part);
      return requestId !== undefined && answered.has(requestId) ? [requestId] : [];
    });
    if (requestIds.length === 0) return false;
    const stored = historical.find((message) =>
      message.id === snapshot.message.id && message.metadata?.turnId === snapshot.message.metadata?.turnId
    );
    if (stored === undefined) return true;
    return requestIds.some((requestId) => !stored.parts.some((part) =>
      questionRequestId(part) === requestId
      && part.type === "dynamic-tool"
      && part.toolMetadata?.eve?.inputResponse !== undefined
    ));
  });
  return remaining.length === retained.length ? retained : remaining;
}

/**
 * The answers eve already accepted into the stream. `input.resolved` carries
 * each response beside the request it closes, so a reload or a second tab can
 * write it onto the asking part even when this browser never held the answer
 * copy that `answeredRequests` alone remembers.
 */
export function resolvedInputResponses(
  events: readonly MessageStreamEvent[]
): ReadonlyMap<string, InputResponse> {
  const resolved = new Map<string, InputResponse>();
  for (const event of events) {
    if (event.type !== "input.resolved") continue;
    for (const resolution of event.data.resolutions) {
      if (resolution.kind !== "question" || (resolution.outcome !== "answered" && resolution.outcome !== "ignored")
        || resolution.response === undefined) continue;
      resolved.set(resolution.requestId, { ...resolution.response, requestId: resolution.requestId });
    }
  }
  return resolved;
}

/**
 * Writes the answers this browser sent onto the question parts they settle.
 * After a reload the question lives in stored or hydrated history while the
 * live stream only carries the answering turn, so eve's `input.resolved` has
 * no part to land on and the exchange would stay hidden until the next refresh.
 */
export function withLocalInputResponses(
  messages: readonly EveMessage[],
  answered: ReadonlyMap<string, InputResponse>
): readonly EveMessage[] {
  if (answered.size === 0) return messages;
  let changed = false;
  const folded = messages.map((message) => {
    let messageChanged = false;
    const parts = message.parts.map((part): EveMessagePart => {
      if (part.type !== "dynamic-tool") return part;
      const eve = part.toolMetadata?.eve;
      if (eve === undefined) return part;
      const request = eve.inputRequest;
      if (request?.kind !== "question" || eve.inputResponse !== undefined) return part;
      const response = answered.get(request.requestId);
      if (response === undefined) return part;
      messageChanged = true;
      return { ...part, toolMetadata: { ...part.toolMetadata, eve: { ...eve, inputResponse: response } } };
    });
    if (!messageChanged) return message;
    changed = true;
    return copyTranscriptIdentity(message, { ...message, parts });
  });
  return changed ? folded : messages;
}

const STALE_RESPONSE_PREFIX = "The user submitted the following response to an earlier interactive prompt.";

interface QuestionOptionLike {
  readonly id: string;
  readonly label: string;
}

interface QuestionResponseLike {
  readonly optionId?: string;
  readonly text?: string;
}

/**
 * The words a person chose, for the transcript. When eve could not match a
 * response to the question it was meant for it folds the structured answer into
 * freeform text addressed to the model; that text names internal ids and must
 * not be shown as if the person typed it, so the chosen option is read back
 * out of it.
 */
export function describeInputResponse(
  options: readonly QuestionOptionLike[] | undefined,
  response: QuestionResponseLike
): string | undefined {
  const selected = options?.find((option) => option.id === response.optionId);
  if (selected !== undefined) return selected.label;
  if (response.text !== undefined && response.text.startsWith(STALE_RESPONSE_PREFIX)) {
    return staleResponseLabel(response.text) ?? response.optionId;
  }
  const text = response.text ?? response.optionId;
  return text === undefined || text.length === 0 ? undefined : text;
}

function staleResponseLabel(text: string): string | undefined {
  const start = text.indexOf("[");
  if (start === -1) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const labels = parsed.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const response = (entry as { response?: unknown }).response;
    if (typeof response !== "object" || response === null) return [];
    const { selectedOption, text: freeform, optionId } = response as {
      selectedOption?: { label?: unknown };
      text?: unknown;
      optionId?: unknown;
    };
    if (typeof selectedOption?.label === "string") return [selectedOption.label];
    if (typeof freeform === "string") return [freeform];
    if (typeof optionId === "string") return [optionId];
    return [];
  });
  return labels.length === 0 ? undefined : labels.join(", ");
}
