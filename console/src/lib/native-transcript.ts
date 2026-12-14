import type { ConversationState, EveInteractionPart, EveMessagePart, EveToolPart, SessionStreamEvent } from "eve/client";
import { interactions, reply } from "eve/events";
import { runPlace } from "../../node_modules/eve/dist/src/protocol/session-projection/reader.js";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { isGoalDispatchMarker } from "../../../agent/lib/goal-dispatch-marker";
import { isRuntimeAuthoredMessage } from "../../../agent/lib/message-provenance";
import { parseAutomationDefinitionResult } from "../../../agent/lib/automation-message";
import { nativeDeliveryStepIndexes } from "../../../agent/lib/transcript-session-events";
import type { TranscriptAuthorizationPart, TranscriptMessage, TranscriptPart, TranscriptToolMetadata, TranscriptToolPart } from "./transcript-message";

/** Native observations become display parts, never another durable event stream. */
export function nativeTranscriptMessages(state: ConversationState & { readonly events?: readonly SessionStreamEvent[] }): readonly TranscriptMessage[] {
  const tables = sessionTables(state.view);
  const deliverySteps = nativeDeliveryStepIndexes(state.view as unknown as Parameters<typeof nativeDeliveryStepIndexes>[0], state.events);
  const consumed = Object.values(tables.deliveries).filter(delivery => delivery.consumedAt !== undefined
    && delivery.turnId !== undefined && (delivery.parts?.length ?? 0) > 0)
    .sort((left, right) => left.consumedAt! - right.consumedAt!);
  const sources = new Map<string, typeof consumed>();
  const sourcesById = new Map(consumed.map(delivery => [`${delivery.deliveryId}:user`, delivery]));
  for (const delivery of consumed) {
    const turn = sources.get(delivery.turnId!) ?? [];
    turn.push(delivery);
    sources.set(delivery.turnId!, turn);
  }
  const received = (message: ConversationState["messages"][number]) => message.role === "user"
    && message.metadata?.optimistic !== true && message.metadata?.imported !== true && message.metadata?.turnId !== undefined;
  const counts = new Map<string, number>();
  for (const message of state.messages) if (received(message)) {
    const turnId = message.metadata!.turnId!;
    counts.set(turnId, (counts.get(turnId) ?? 0) + 1);
  }
  const offsets = new Map<string, number>();
  const shown = new Set(state.messages.flatMap(message => message.parts.flatMap(part =>
    part.type === "interaction" ? [part.interactionId] : part.type === "tool" && part.interaction !== undefined
      ? [part.interaction.interactionId] : [])));
  const trailingAssistant = new Map(state.messages.filter(message => message.role === "assistant")
    .map(message => [message.metadata?.turnId, message.id]));
  const requests = interactions(state.view);
  const questionOrder = new Map(requests.filter(request => request.request.kind === "question")
    .map((request, index) => [request.interactionId, index]));
  const missing = requests.filter(interaction => !shown.has(interaction.interactionId));
  return state.messages.flatMap(message => {
    if (message.metadata?.optimistic === true) return [];
    const turnId = message.metadata?.turnId;
    const offset = offsets.get(turnId ?? "") ?? 0;
    const inputs = turnId === undefined ? undefined : sources.get(turnId);
    // Confirmed native rows retain opaque submission ids. Only a complete turn's consumed order is unambiguous.
    const delivery = sourcesById.get(message.id)
      ?? (received(message) && inputs?.length === counts.get(turnId!) ? inputs?.[offset] : undefined);
    if (received(message)) offsets.set(turnId!, offset + 1);
    if (received(message) && delivery === undefined) return [];
    if (message.role === "user" && (isRuntimeAuthoredMessage({ source: delivery?.source })
      || isGoalDispatchMarker(message.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n")))) return [];
    const parts = message.parts.map(part => nativeTranscriptPart(part,
      part.type === "tool" && tables.calls[part.callId]?.capability.remote === true));
    if (message.role === "assistant" && message.id === trailingAssistant.get(message.metadata?.turnId)) {
      for (const interaction of missing.filter(interaction => interaction.turnId === message.metadata?.turnId)) {
        parts.push(nativeTranscriptPart({ ...interaction, type: "interaction" }, false));
      }
    }
    const questions = parts.flatMap((part, index) => {
      const request = part.type === "dynamic-tool" ? part.toolMetadata?.eve?.inputRequest : undefined;
      const order = request?.kind === "question" ? questionOrder.get(request.requestId) : undefined;
      return order === undefined ? [] : [{ part, index, order }];
    });
    // A call carries its newest question; sibling questions must keep the order they opened.
    const ordered = questions.slice().sort((left, right) => left.order - right.order);
    for (const [index, question] of questions.entries()) parts[question.index] = ordered[index]!.part;
    const resultPart = message.role === "assistant" && message.metadata?.result !== undefined && message.metadata.turnId !== undefined
      ? reply(state.view, message.metadata.turnId).filter(part => part.kind === "result").at(-1) : undefined;
    const result = parseAutomationDefinitionResult(resultPart?.value);
    if (result !== null && !parts.some(part => part.type === "text" && part.text === result.finalOutput)) {
      parts.push({ type: "text", id: resultPart!.partId, stepIndex: runPlace(sessionTables(state.view), resultPart!.runId)?.stepIndex,
        text: result.finalOutput, state: "done" });
    }
    return [{ ...message, parts, metadata: {
      ...message.metadata, ...(delivery === undefined ? {} : { deliveryIds: [delivery.deliveryId],
        ...((deliverySteps.get(delivery.deliveryId) ?? 0) > 0 ? { stepIndex: deliverySteps.get(delivery.deliveryId) } : {}) })
    } }];
  });
}

function nativeTranscriptPart(part: EveMessagePart, remote: boolean): TranscriptPart {
  if (part.type === "interaction") return part.request.kind === "sign-in" ? nativeAuthorization(part)
    : part.request.kind === "question" ? nativeQuestion(part) : part;
  if (part.type !== "tool") return part;
  const interaction = part.interaction;
  const request = interaction?.request;
  const metadata: TranscriptToolMetadata = { eve: {
    kind: part.kind === "skill" ? "load-skill" : part.kind === "agent"
      ? remote ? "remote-agent-call" : "subagent-call"
      : part.kind === "tool" ? "tool-call" : "unknown",
    name: part.name, label: part.label,
    ...(interaction?.status === "open" && interaction.answer !== undefined && request?.kind !== "sign-in"
      ? { inputSubmitted: true as const } : {}),
    ...(interaction === undefined || request === undefined || request.kind === "sign-in" ? {} : {
      inputRequest: { requestId: interaction.interactionId, kind: request.kind === "approval" ? "tool-approval" : request.kind, prompt: request.prompt,
        display: request.display, options: request.options, allowFreeform: request.allowFreeform }
    }),
    ...(interaction?.status === "settled" && interaction.outcome === "accepted" && interaction.answer !== undefined ? {
      inputResponse: { requestId: interaction.interactionId, optionId: interaction.answer.optionId, text: interaction.answer.text }
    } : {})
  } };
  const base = { type: "dynamic-tool" as const, toolCallId: part.callId, toolName: part.name,
    stepIndex: part.stepIndex, toolMetadata: metadata };
  if (part.state === "streaming") return { ...base, state: "input-streaming", input: undefined, inputText: part.inputText };
  return nativeToolState(part, base, interaction);
}

function nativeQuestion(part: EveInteractionPart): TranscriptToolPart {
  const name = part.call?.name ?? "Request";
  const accepted = part.status === "settled" && part.outcome === "accepted";
  const base = { type: "dynamic-tool" as const, toolCallId: `${part.call?.callId ?? part.interactionId}:question:${part.interactionId}`,
    toolName: name, stepIndex: part.stepIndex, input: part.call?.input,
    toolMetadata: { eve: { kind: "unknown" as const, name,
      inputRequest: { ...part.request, kind: "question" as const, requestId: part.interactionId },
      ...(accepted && part.answer !== undefined ? { inputResponse: { requestId: part.interactionId,
        optionId: part.answer.optionId, text: part.answer.text } } : {}),
      ...(part.status === "open" && part.answer !== undefined ? { inputSubmitted: true as const } : {})
    } }
  };
  return part.status === "open" ? { ...base, state: "approval-requested", approval: { id: part.interactionId } }
    : accepted ? { ...base, state: "output-available", output: undefined }
      : { ...base, state: "output-error", errorText: part.reason ?? "This question closed without an accepted answer." };
}

function nativeToolState(
  part: Exclude<EveToolPart, { readonly state: "streaming" }>,
  base: Pick<TranscriptToolPart, "type" | "toolCallId" | "toolName" | "stepIndex" | "toolMetadata">,
  interaction: EveToolPart["interaction"]
): TranscriptToolPart {
  const approval = interaction === undefined ? undefined : { id: interaction.interactionId, reason: interaction.reason };
  if (interaction?.status === "open") return { ...base, state: "approval-requested", input: part.input, approval: { id: interaction.interactionId } };
  if (part.state === "completed") return { ...base, state: "output-available", input: part.input, output: part.output };
  if (part.state === "failed") return { ...base, state: "output-error", input: part.input, errorText: part.error?.message ?? "The call failed." };
  if (part.state === "rejected") return interaction === undefined
    ? { ...base, state: "output-error", input: part.input, errorText: part.error?.message ?? "This action was not allowed." }
    : { ...base, state: "output-denied", input: part.input,
      approval: { id: interaction.interactionId, approved: false, reason: interaction.reason ?? part.error?.message } };
  if (interaction?.status === "settled" && approval !== undefined) return { ...base, state: "approval-responded", input: part.input,
    approval: { ...approval, ...(interaction.request.kind !== "approval" ? {} : {
      approved: interaction.outcome === "accepted" && interaction.answer?.optionId === "approve"
    }) } };
  if (part.output !== undefined) return { ...base, state: "output-available", input: part.input, output: part.output, partial: true };
  return { ...base, state: "input-available", input: part.input };
}

function nativeAuthorization(part: EveInteractionPart): TranscriptAuthorizationPart {
  const signIn = part.request.signIn;
  const base = { type: "authorization" as const, turnId: part.turnId, stepIndex: part.stepIndex,
    attemptId: part.interactionId, awaitsCallback: true,
    name: signIn?.name ?? part.request.title ?? "Sign in", displayName: signIn?.displayName ?? part.request.title ?? signIn?.name ?? "Sign in",
    description: part.request.prompt, authorization: { displayName: signIn?.displayName, expiresAt: signIn?.expiresAt,
      instructions: signIn?.instructions, url: signIn?.url ?? part.request.link?.url, userCode: signIn?.userCode } };
  if (part.status === "open") return { ...base, state: "required" };
  return { ...base, state: "completed", reason: part.reason, outcome: part.outcome === "accepted" ? "authorized"
    : part.outcome === "declined" ? "declined" : part.outcome === "expired" ? "timed-out"
    : part.outcome === "withdrawn" || part.outcome === "interrupted" || part.outcome === "abandoned" ? "cancelled" : "failed" };
}
