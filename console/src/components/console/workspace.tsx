"use client";
import { useWorkspaceExecution } from "./workspace-execution";
import { composerDraftAttachments } from "@/lib/composer-draft-client";
import type { ComposerDraftSnapshot } from "@/lib/composer-draft-store";
import { useComposerFileDraft } from "./use-composer-file-draft";
import { replayHeaders, REPLAY_HEALTH_EVENT } from "@/lib/session-replay";
import { CHAT_TRACE_EVENT } from "@/lib/chat-trace-events";
import { ChatTraceReporter, traceMessageRows, ChatTraceContext, CHAT_TRACE_MAX_ROWS } from "@/lib/chat-trace";
import { chatErrorDetails, chatQueueBlockers } from "@/lib/chat-diagnostics";
import { CHAT_AGENT_STATUSES, type ChatQueueEntry, type ChatReplayHold, type ChatTraceFields } from "../../../../agent/lib/chat-trace-contract";
import { traceErrorName } from "@/lib/replay-trace";
import { browserTimeZoneHeaders } from "@/lib/browser-timezone";
import { SessionExpiredError, SessionTokenLookupError } from "@/lib/session-auth";
import { terminalChatReadAuthError } from "@/lib/chat-read-recovery";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject
} from "react";
import type { ComposerHandoff } from "@/lib/composer-handoff";
import type { TranscriptToolPart as EveDynamicToolPart, TranscriptMessage as EveMessage, TranscriptPart as EveMessagePart } from "@/lib/transcript-message";
import { Client, ClientError, SessionNotActiveError } from "eve/client";
import { useIdentityAuth } from "@/lib/identity";
import { Suggestion } from "@/components/ai-elements/suggestion";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ChevronDownIcon, ComposeIcon, EllipsisIcon, GlobeIcon, LoaderIcon, MonitorIcon, PanelIcon, XIcon } from "@/components/ui/icons";
import { ChatAppearanceProvider, type ChatAppearance } from "./chat-appearance";
import { clearDraft, Composer, keepDraft, type ModelPickerRequest } from "./composer";
import { ChatOpening } from "./chat-opening";
import type { ChatOpeningContent, ComposerContext } from "./composer-context";
import { agentsLayout } from "./pane-header";
import { ComposerNotice } from "./composer-notice";
import { FileDropOverlay } from "./file-drop-overlay";
import { AgentDropHint } from "./agent-drop-hint";
import {
  isPersonalCodexLimitMessage,
  isPersonalCodexModelNotInPlanMessage,
  isPersonalCodexSubscriptionExpiredMessage,
  isPersonalCodexUnavailableFailure,
  PERSONAL_CODEX_UNAVAILABLE_MESSAGE
} from "@/lib/composer-notices";
import { replyFailureMessage } from "@/lib/model-failure-message";
import { GoalModeCard, GoalModeDialog } from "./goal-mode-card";
import { isGoalDispatchMarker } from "../../../../agent/lib/goal-dispatch-marker";
import { goalKickoffMessage } from "../../../../packages/memory/src/goal-kickoff-message";
import { announceChatTerminalActivity, terminalChatTurnId } from "@/lib/chat-tab-sync";
import { agentMentionRequestTurnId, agentNameMentioned } from "@/lib/agent-mentions";
import { isReactUpdateDepthError } from "./console-error-boundary";
import { ClarifyingQuestion, ClarifyingQuestionDeck } from "./clarifying-question";
import { DELETE_CHAT_DETAIL, DELETE_CHAT_TITLE, DeleteChatDialog } from "./delete-chat-dialog";
import { RenameChatDialog } from "./rename-chat-dialog";
import { ShareChatDialog } from "./share-chat-dialog";
import { ChatActionsMenu } from "./chat-actions-menu";
import type { AutomationTab } from "./automation-form/detail-tabs";
import { ComputerPane } from "./computer-pane";
import { BrowserLoginCard, browserSignInRequest } from "./browser-login-card";
import { BrowserTaskRecoveryCard } from "./browser-task-recovery";
import type { Agent as SavedAgent, OrgMember } from "@/lib/console-api";
import { BROWSER_LOGIN_CONTINUE_MESSAGE } from "../../../../agent/lib/browser-login-continuation-message";
import { PrivateInputCard, privateInputContinuation, privateInputProbe } from "./private-input-card";
import { browserLoginContinuationId, browserLoginContinuationCanRetry, reportBrowserLoginContinuationFailure, type BrowserLoginContinuation } from "@/lib/browser-login-continuation";
import { Transcript, type EarlierHistoryTarget } from "./transcript";
import { OpenUiSendProvider, UnconfirmedSendError } from "./openui/openui-send";
import { chatPane, composerColumn } from "./chat-column";
import { cn } from "@/lib/utils";
import {
  ApiError,
  decideAgentEditProposal,
  confirmAgentEditMessage,
  decideMemoryProposalGroup,
  getChatGoal,
  getMemoryExtractions,
  getAgentEditProposals,
  getMemoryProposals,
  MODEL_SELECTION_REQUIRED_MESSAGE,
  modelSelectionNeedsReplacement,
  prepareChatGoalDraft,
  startChatGoal,
  previewSessionToken,
  prefetchConnections,
  sendFeedback,
  getChatAgentTasks,
  listAgents,
  prepareAgentMentionChat,
  saveChat,
  type ChatAgentTask,
  answerAgentRunInput,
  invokeChatAgent,
  type ChatAgentInvocation,
  getChatAgentInvocation,
  stopChatRun,
  updateChatGoal,
  type ChatGoal,
  type ChatOrigin,
  type ChatRun,
  type ConversationStatus,
  type ModelInfo,
  type AgentEditProposal,
  type MemoryProposal,
  type Skill
} from "@/lib/console-api";
import { goalBootstrapPollDelay, goalErrorCopy, goalSlashCommands, isGoalModelAvailable, type GoalSlashCommand } from "@/lib/goal-mode-ui";
import { chatCommands, type ChatCommand, type ChatCommandId } from "@/lib/chat-commands";
import type { ConsoleView, SubscriptionSubTab } from "@/lib/console-routes";
import { queueManualAgentRun } from "@/lib/agent-manual-run";
import { PluginsPicker, RunAgentPicker } from "./chat-command-menus";
import { FEEDBACK_SENT_HINT, feedbackErrorCopy } from "@/lib/feedback-command";
import { useToast } from "@/components/ui/toast-indicator";
import { pendingApprovalDeadlines, serverInputWaitResolved } from "@/lib/approval-lifecycle";
import { InputResponseRejectedError } from "@/lib/input-response-error";
import {
  appendChatReplayEvents,
  cancelTurn,
  checkEveConnection,
  computerActivity,
  continuable,
  continuationContext,
  continuedAfterInputRequest,
  eveAuth,
  filterTranscriptMessages,
  followedTurnId,
  hydrationLiveTurnId,
  isHeldOnInput,
  isMemberStopFailure,
  LIVE_TURN_RECONNECT_POLICY,
  liveSessionState,
  liveTurnId,
  messageText,
  messageDeliveryIds,
  messageTimestampsFromEvents,
  openingTitle,
  projectMessages,
  projectHydrationMessages,
  readSettledRunStatus,
  settledRunFromEvents,
  withRecoveredRunBoundary,
  type RunStatusRecovery,
  GoalSessionCreateError,
  startGoalSession,
  storeChatImageAttachment,
  runningTurnSequence,
  runsFromEvents,
  searchTextFromMessages,
  sendFailureMessage,
  sessionNotReady,
  shouldAttachReplay,
  transcriptSource,
  turnClientContext,
  turnMessage,
  turnSeconds, turnWaitMilliseconds, turnOpenWaitStarts,
  undeliveredSteer,
  unresumableDelivery,
  type ChatHydration,
  type ChatFileReference,
  type ComposerAttachment,
  type SettledRunStatus
} from "@/lib/eve-chat";
import {
  imageComposerAttachments,
  nonImageComposerAttachments,
  type StoredChatImageAttachment
} from "@/lib/chat-image-attachments";
import { discardChatFileAttachments, finalizeChatFileAttachments, storeChatFileAttachments } from "@/lib/chat-file-attachments";
import type { StoredChatFile } from "../../../../agent/lib/chat-files";
import { modelSupportsNativeAttachment } from "@/lib/model-attachment-capabilities";
import {
  bindUploadImagePreview,
  deliveryImagePreviews,
  registerDeliveryImagePreviews,
  releaseDeliveryImagePreviews
} from "@/lib/chat-image-previews";
import { ChatDraftUploadsProvider, useChatDraftUploads } from "./chat-draft-uploads";
import { discardGeneralChatFiles, uploadGeneralChatFiles } from "@/lib/general-file-upload";
import { settleChatAttachmentUploads } from "@/lib/chat-attachment-batch";
import { subagentCalls } from "@/lib/subagent-activity";
import { hasAgentMention } from "@/lib/agent-mentions";
import type { DraggedAgent } from "@/lib/agent-drag";
import { useAnswerRatings } from "@/lib/answer-ratings";
import {
  appendLiveMessages,
  appendLiveReplayMessages,
  copyTranscriptIdentity,
  dedupeTranscriptMessages,
  identifyTranscriptMessages,
  hasPartialTranscriptResponse,
  prependHistoricalMessages,
  transcriptMessageKey,
  transcriptMessageSessionId,
  transcriptMessageSequence,
  type HistoricalLaterEnding,
  type TranscriptLoadingPhase
} from "@/lib/historical-transcript";
import {
  composeRecoveredTranscript,
  projectedPendingMessage,
  unconfirmedTranscriptMessageIds
} from "@/lib/transcript-recovery";
import {
  clearQueue,
  dropQueued,
  failQueued,
  failQueuedDelivery,
  failStoredQueuedDelivery,
  keepQueue,
  markQueuedDelivery,
  mergeQueued,
  moveQueued,
  onQueuedDeliveryFailed,
  onQueuedDraftRemoved,
  parkQueued,
  queueFull,
  queuedForDelivery,
  queueMessage,
  persistQueuedAttachments,
  readQueue,
  removeStoredQueuedDraft,
  retryQueued,
  beginQueuedEdit,
  cancelQueuedEdit,
  updateQueuedEdit,
  pauseQueued,
  resumeQueued,
  type QueuedMessage
} from "@/lib/message-queue";
import type { TranscriptCancelResult as CancelSessionResult, TranscriptEvent as MessageStreamEvent } from "@/lib/transcript-events";
import type { TranscriptAnswer as InputResponse } from "@/lib/transcript-message";
import type { FreePlanNotice } from "@/lib/plan-notice";
import { composerAnswers, inputRequestSettled, keepPendingClarifyingResponses, nextClarifyingResponseSequence, pendingClarifyingQuestions, pendingClarifyingResponsesAwaitingHistory, pruneRetainedInputQuestions, readPendingClarifyingResponses, resolvedInputResponses, retainAnsweredQuestions, withLocalInputResponses, type PendingClarifyingResponses, type RetainedInputQuestionMessage } from "@/lib/clarifying-questions";
import { recordTranscriptMetric } from "@/lib/transcript-performance";
import { ChatExperienceReporter, type ChatSubmitTiming } from "@/lib/chat-experience";
import { reportInputResponseFailure, type InputResponsePath, type InputResponseStep } from "@/lib/input-response-telemetry";

import {
  attachmentSignaturesMatch,
  clearPendingDraftAttempt,
  clearPendingChatMessage,
  clearRetainedPendingChatMessage,
  identifyPendingChatAttachments,
  keepPendingChatMessage,
  keepRetainedPendingChatMessage,
  movePendingDraftAttempt,
  movePendingChatMessage,
  messageContainsPendingText,
  messageFoldsPending,
  messageReceivedMatchesPending,
  resendAttachmentSignatures,
  pendingDraftAttemptReceived,
  pendingAwaitsHistory,
  pendingMessageForTranscript,
  pendingMessageMatches,
  pendingMessageReceived,
  pendingMessageReceivedTurnId,
  pendingTurnCompleted,
  pendingTurnFollowStreamIndex,
  pendingDraftChatSessionId,
  readPendingDraftChats,
  readPendingDraftAttempt,
  readPendingChatMessage,
  driveFileAttachmentDigest,
  readRetainedPendingChatMessages,
  samePendingChatMessage,
  type PendingChatAttachmentSignature,
  type PendingChatMessage,
  type PendingDraftAttempt
} from "@/lib/pending-chat-message";
import { Hint } from "@/components/ui/hint";

/** How long a cancel can go unanswered before the turn is called lost. */
const STALLED_CANCEL_MS = 30_000;
// Matches the console.css block where an open workspace pane replaces the chat.
const PHONE_PANE_QUERY = "(width < 768px), (pointer: coarse) and (hover: none) and (height < 500px)";

/** How often a running turn checks that its stream service is still reachable. */
const LIVE_TURN_PROBE_MS = 10_000;

/** A health check should fail quickly enough to explain a visibly stuck stream. */
const LIVE_TURN_PROBE_TIMEOUT_MS = 3_000;

/** The Goal record is created from Eve's first durable turn, after its create response. */
const GOAL_BOOTSTRAP_WINDOW_MS = 30_000;

/**
 * How many `session_not_ready` refusals a queued send retries before it
 * parks like any other refused send. Eve already waits on each attempt
 * before answering, so this is minutes of warm-up grace, not a hot loop.
 */
const MAX_READINESS_REFUSALS = 3;

export { replyFailureMessage } from "@/lib/model-failure-message";

export function currentMemoryProposalRequest(
  currentSession: string | undefined,
  requestedSession: string,
  currentSequence: number,
  requestSequence: number
): boolean {
  return currentSession === requestedSession && currentSequence === requestSequence;
}

export function connectorMemoryDecisionNotice(
  result: { status: "approved" | "rejected" | "stale" | "not_pending"; finalStatus?: "approved" | "rejected" | "stale" | "mixed" },
  decision: "approve" | "reject"
): { text: string; type: "success" | "info" } {
  if (result.status === "stale") return { text: "This connector memory is out of date now.", type: "info" };
  if (result.status !== "not_pending") return decision === "approve"
    ? { text: "Saved to connector memory.", type: "success" }
    : { text: "Not saved.", type: "info" };
  if (result.finalStatus === "approved") return { text: "This was already saved to connector memory.", type: "success" };
  if (result.finalStatus === "rejected") return { text: "This connector memory was already rejected.", type: "info" };
  return { text: "This connector memory was already decided.", type: "info" };
}

/**
 * The message that discovered its session was dead, waiting for the fresh
 * session the rollover mints. It is held here rather than in the draft box,
 * because the reader already asked for it once: a mount that sends it while
 * the composer also holds the same text would send the message twice. Module
 * scope because a rollover remounts this component, so nothing inside it
 * survives to carry the message across.
 */
const rolloverResends = new Map<string, {
  readonly attachments: readonly ComposerAttachment[];
  readonly draftSnapshot: ComposerDraftSnapshot | undefined;
  readonly text: string;
}>();

/** The exact draft restored when the one allowed automatic resend is refused. */
const refusedRolloverDrafts = new Map<string, { readonly attachments: readonly ComposerAttachment[]; readonly text: string }>();

// A replacement workspace must not dispatch a row whose removal is still settling.
const pendingQueueRemovals = new Map<string, string>();
function queueRemovalPending(queue: readonly QueuedMessage[], id: number): boolean {
  const receipt = queue.find(message => message.id === id)?.draftDeliveryId;
  return receipt !== undefined && pendingQueueRemovals.has(receipt);
}

function rememberQueueRemovalLocation(queue: readonly QueuedMessage[], chatKey: string): void {
  for (const message of queue) {
    const receipt = message.draftDeliveryId;
    if (receipt !== undefined && pendingQueueRemovals.has(receipt)) pendingQueueRemovals.set(receipt, chatKey);
  }
}

/**
 * A resend of an uncertain delivery carried across the reconciliation that
 * decides whether it may go out. Checking delivery replays this workspace,
 * so the intent lives at module scope where the remount cannot lose it, and
 * the send that finally runs it takes it back out of the map.
 */
const unconfirmedResends = new Map<string, {
  readonly attachments: readonly ComposerAttachment[];
  /** Content identity of the armed attachments, so a different file re-attached under the same name cannot slip through the gate. */
  readonly attachmentSignatures: readonly PendingChatAttachmentSignature[];
  /** Only the reconciled mount arms its intent; an early duplicate send must not slip through the gate on the intent alone. */
  readonly ready?: boolean;
  readonly retryMessageId?: string;
  readonly text: string;
}>();

/**
 * Uncertain deliveries this page already checked and resent on its own. The
 * check remounts the workspace, so the record lives at module scope; one
 * automatic attempt per delivery keeps an offline loop from resending forever.
 */
const autoReconciledDeliveries = new Set<string>();
/**
 * Deliveries a send on this page left uncertain. Only these check themselves:
 * a copy restored on reopen is settled by the chat's own recovery stream, and
 * a replay requested while that stream is reading would skip its receipt.
 */
const uncertainSendsThisPage = new Set<string>();

/** A terminal failure notice carried across the remount that retires its session. */
const rolloverFailureNotices = new Map<string, string>();

type RightPane = "computer" | null;

type SavedComputerPane = { screen: "browser" | "vm" | null; width: number | null };

function computerPaneStorageKey(tenantKey: string, userId: string | null | undefined, chatKey: string): string {
  return JSON.stringify(["puffle:computer-pane", tenantKey, userId, chatKey]);
}

function readComputerPane(key: string): SavedComputerPane | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    if (value && (value.screen === null || value.screen === "browser" || value.screen === "vm")
      && (value.width === null || typeof value.width === "number" && Number.isFinite(value.width) && value.width > 0)) return value;
  } catch {}
  return null;
}

/** Only a draft with no present or retired session owns the new-chat opening. */
export function newChatOpeningVisible(
  messages: readonly EveMessage[],
  running: boolean,
  sessionId: string | undefined,
  continuedFrom: string | undefined
): boolean {
  return messages.length === 0
    && !running
    && sessionId === undefined
    && continuedFrom === undefined;
}

/** Whether one canonical user row contains this safety prompt. */
function canonicalPendingMessage(message: EveMessage, pending: PendingChatMessage): boolean {
  if (pending.sourceSessionId !== undefined && transcriptMessageSessionId(message) !== pending.sourceSessionId) return false;
  return pending.attachments.length === 0 && (pending.attachmentSignatures?.length ?? 0) === 0
    ? messageContainsPendingText(message, pending)
    : pendingMessageMatches(message, pending, { allowMissingDigest: true });
}

function pendingBoundaryIndex(messages: readonly EveMessage[], previousId: string): number {
  return messages.findLastIndex((message) =>
    message.id === previousId || transcriptMessageKey(message) === previousId
  );
}

/** Whether compact completed history contains this safety prompt. */
export function storedPendingMessage(
  historicalMessages: readonly EveMessage[],
  pending: PendingChatMessage
): boolean {
  if (pending.turnId !== undefined && pending.previousUserMessageId !== undefined) {
    return projectedPendingMessage(historicalMessages, pending);
  }
  if (pending.turnId !== undefined) {
    return historicalMessages.some((message) =>
      message.role === "user"
      && message.metadata?.turnId === pending.turnId
      && canonicalPendingMessage(message, pending)
    );
  }
  const previousId = pending.previousUserMessageId;
  if (previousId === undefined) return false;
  // An optimistic row id is client-side identity: it never appears in stored
  // history, so a boundary built from one (a resend anchored on the earlier
  // attempt's still-optimistic row) can never resolve and would leave the
  // record unprovable forever. Scan the page for a canonical copy instead.
  const optimisticBoundary = previousId !== null && previousId.startsWith("optimistic:");
  let boundary = previousId === null || optimisticBoundary
    ? -1
    : pendingBoundaryIndex(historicalMessages, previousId);
  // When the boundary cannot resolve (an optimistic row id, a live row not yet
  // in stored history, or a row above a compacted page), the last stored user
  // row the send saw bounds the scan instead: this send's copy can only land
  // after it. A missing anchor means every visible row already postdates the
  // send, so the scan stays unbounded; records written before the field
  // existed keep the strict check below.
  if (boundary < 0 && typeof pending.sentAfterStoredMessageId === "string") {
    boundary = pendingBoundaryIndex(historicalMessages, pending.sentAfterStoredMessageId);
  }
  if (previousId !== null && !optimisticBoundary && boundary < 0
    && pending.sentAfterStoredMessageId === undefined) return false;
  // Inputs folded into an existing turn replace that turn's user row in place,
  // so the boundary row itself can contain this send's canonical copy. The row
  // must still hold another input besides the pending text, or the send is a
  // later repeat of an older message.
  const boundaryMessage = boundary < 0 ? undefined : historicalMessages[boundary];
  if (boundaryMessage !== undefined && messageFoldsPending(boundaryMessage, pending)) return true;
  const boundarySequence = boundary < 0
    ? undefined
    : transcriptMessageSequence(historicalMessages[boundary]!);
  const boundarySessionId = boundary < 0
    ? undefined
    : transcriptMessageSessionId(historicalMessages[boundary]!);
  const start = boundarySequence === undefined ? boundary + 1 : 0;
  for (let index = start; index < historicalMessages.length; index += 1) {
    const message = historicalMessages[index];
    const sessionId = message === undefined ? undefined : transcriptMessageSessionId(message);
    const sequence = message === undefined ? undefined : transcriptMessageSequence(message);
    if (boundarySequence !== undefined && sessionId === boundarySessionId) {
      if (sequence === undefined || sequence < boundarySequence
        || (sequence === boundarySequence && index <= boundary)) continue;
      // A sibling's same-turn copy cannot prove an unaccepted delivery.
      if (sequence === boundarySequence
        && (pending.eveDeliveryId === undefined || pending.unconfirmed === true)
        && !canonicalPendingMessage(message, pending)) continue;
    } else if (index <= boundary) {
      continue;
    }
    if (message === undefined) continue;
    if (canonicalPendingMessage(message, pending)) return true;
  }
  return false;
}

function queuedDeliveryAccepted(
  message: QueuedMessage,
  hydration: ChatHydration,
  historicalMessages: readonly EveMessage[]
): boolean {
  return message.delivery !== undefined
    && (pendingMessageReceived(hydration, message.delivery)
      || storedPendingMessage(historicalMessages, message.delivery));
}

/** Orders every same-chat snapshot that can prove a pending send was accepted. */
export function receiptHydrationCandidates(
  liveEvents: ChatHydration["events"],
  liveSession: ChatHydration["session"] | undefined,
  newestHydration: ChatHydration
): readonly Pick<ChatHydration, "events" | "session">[] {
  const expectedSessionId = newestHydration.session.sessionId;
  const candidates = (
    liveSession === undefined
    || expectedSessionId !== undefined && liveSession.sessionId !== expectedSessionId
  ) ? [newestHydration] : liveSession.streamIndex >= newestHydration.session.streamIndex
    ? [{ events: liveEvents, session: liveSession }, newestHydration]
    : [newestHydration, { events: liveEvents, session: liveSession }];
  if (newestHydration.session.sessionId !== undefined || newestHydration.continuedFrom === undefined) return candidates;
  // A closed session's receipts still own its safety copies during rollover.
  const prefix = `${newestHydration.continuedFrom}/`;
  const events = newestHydration.events.slice(0, newestHydration.priorCount ?? newestHydration.events.length).filter(event => {
    const turnId = (event.data as { readonly turnId?: unknown }).turnId;
    return typeof turnId === "string" && turnId.startsWith(prefix);
  });
  return [...candidates, { events, session: { sessionId: newestHydration.continuedFrom, closed: true,
    streamIndex: events.reduce((cursor, event) => Math.max(cursor, (event.meta?.position?.line ?? -1) + 1), 0) || events.length } }];
}

/** Whether a required runtime input request is still waiting. */
export function requiredInputRequestPending(messages: readonly EveMessage[], runs: readonly ChatRun[] = [], allowToolApprovalSteering = false): boolean {
  for (let mi = 0; mi < messages.length; mi++) {
    const message = messages[mi];
    const turnId = message.metadata?.turnId;
    if (turnId !== undefined && runs.some((run) => run.id === turnId && run.status !== "running")) continue;
    for (let pi = 0; pi < message.parts.length; pi++) {
      const part = message.parts[pi];
      if (part.type !== "dynamic-tool") continue;
      if (part.state !== "approval-requested") continue;
      const request = part.toolMetadata?.eve?.inputRequest;
      if (request === undefined) continue;
      if (request.kind === "question") continue;
      if (allowToolApprovalSteering && request.kind === "tool-approval") continue;
      if (continuedAfterInputRequest(messages, mi, message.parts, pi)) continue;
      return true;
    }
  }
  return false;
}

function settledInputRequestCount(message: EveMessage): number {
  return message.parts.filter((part) => {
    if (part.type !== "dynamic-tool") return false;
    const request = part.toolMetadata?.eve?.inputRequest;
    if (request === undefined) return false;
    return inputRequestSettled(part)
      || (request.kind !== "question" && part.state !== "approval-requested");
  }).length;
}

function projectedDenialSettlesWait(
  messages: readonly EveMessage[], events: readonly MessageStreamEvent[],
  sessionId: string | undefined, sequence: number | undefined
): boolean {
  if (sessionId === undefined || sequence === undefined) return false;
  const settled = new Set<string>();
  let denied = false;
  for (const message of messages) {
    if (transcriptMessageSessionId(message) !== sessionId) continue;
    const messageSequence = transcriptMessageSequence(message);
    if (messageSequence !== undefined && messageSequence > sequence) return false;
    if (messageSequence !== sequence) continue;
    for (const part of message.parts) {
      if (part.type !== "dynamic-tool") continue;
      const request = part.toolMetadata?.eve?.inputRequest;
      if (request !== undefined) {
        if (!inputRequestSettled(part)) return false;
        settled.add(request.requestId);
        if (request.kind === "tool-approval" && part.state === "output-denied") denied = true;
      }
      if (part.state === "output-available" && typeof part.output === "object" && part.output !== null
        && "status" in part.output && ["sign_in", "needs_oauth_app", "needs_key"].includes(String(part.output.status))) return false;
    }
  }
  if (!denied) return false;
  const terminal = events.findLastIndex((event) => event.type === "turn.completed" && event.data.sequence === sequence);
  return !events.some((event, index) => {
    if (event.data === undefined || !("sequence" in event.data) || typeof event.data.sequence !== "number" || event.data.sequence < sequence) return false;
    if (event.type === "input.requested") return event.data.sequence > sequence
      || event.data.requests.some((request) => !settled.has(request.requestId));
    if (event.type === "authorization.required") return true;
    if (event.type === "approval.candidate") return event.data.sequence > sequence || !settled.has(event.data.requestId);
    return event.type === "turn.waiting" && (event.data.sequence > sequence || index > terminal);
  });
}

export interface WorkspaceProps {
  /** Identifies this chat to the composer, which keeps an unsent draft per chat. */
  draftKey: string;
  draftHandoff?: RefObject<ComposerHandoff | null>;
  /** The runtime-linked opening draft, supplied by the verified chat record. */
  queueDraftKey?: string;
  onQueuePreparingChange?: (preparing: boolean) => void;
  /** The verified tenant whose browser stores this workspace may read. */
  tenantKey: string;
  /** Replayed prefix of this chat's durable eve session; empty for a new chat. */
  hydration: ChatHydration;
  /** The saved chat whose screen can load before its execution cursor. */
  computerSessionId?: string;
  /** The shell is recovering the opening cursor or newer work missing from its checkpoint. */
  initialReplayPending?: boolean;
  /** Presentation only: distinguish opening preparation from recovery of unseen work. */
  recoveryReason?: "opening" | "unseen-turn";
  /** An unfinished local snapshot is being checked against the durable tail. */
  revalidatingCachedTurn?: boolean;
  /** Reseeds execution without replacing the reader or its draft. */
  executionGeneration?: number;
  /** Saved history is readable before mutation permissions are known. */
  accessPending?: boolean;
  executionError?: string;
  readAuthError?: string;
  onReadAuthError?: (sessionId: string, cause: unknown) => void;
  onRetryExecution?: () => void;
  /** Newest cached page used for ephemeral continuation context while an older page is displayed. */
  sendContextHydration?: ChatHydration;
  /** The non-chat pane to render, already built by the console shell. */
  pane: ReactNode | null;
  paneTitle: string | null;
  agentConversation?: boolean;
  automationRunAt?: string;
  browserTaskAgent?: SavedAgent;
  onBrowserTaskHelp?: () => void;
  onBrowserTaskHealthChange?: (agent: SavedAgent) => void;
  /** What stands between an agent and its next run, above its conversation's composer. */
  agentNotices?: ReactNode;
  /** How the transcript draws its turns: an agent's own conversation reads as a thread with that agent. */
  appearance?: ChatAppearance;
  chatTitle: string;
  /**
   * Replaces the chat's own title and its rename and delete menu in the top
   * bar, for a conversation that belongs to something else, like an agent.
   */
  topbarHeading?: ReactNode;
  /** Controls placed first among the top bar's actions, beside the chat's own. */
  topbarActions?: ReactNode;
  /** Opens a page of the agent this conversation belongs to, from the top bar's menu. */
  onOpenAgentPage?: (tab: AutomationTab) => void;
  /** Who the composer is talking to, when it is not Puffle itself. */
  composerContext?: ComposerContext;
  /** What an empty chat opens on, when it is not the usual greeting. */
  opening?: ChatOpeningContent;
  /** Draws no top bar at all, for a page that is only its opening and composer. */
  hideTopbar?: boolean;
  /** Rules the top bar off from the page; an opening never is, and a page like a directory can opt out. */
  topbarRule?: boolean;
  chatOrigin?: ChatOrigin;
  /** Called after the server records names on the chat, so Recents can show them. */
  onChatIndexChanged?: () => void;
  model: ModelInfo | null;
  /** The org's skills, which the composer's `/` menu offers by name. */
  skills: readonly Skill[];
  /** Drives the toggle button's expanded state; the `app` shell owns the class. */
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  /**
   * Reports the chat's eve session id, title, latest preview and message text to
   * the chat index, which is what the sidebar lists and searches.
   */
  onChatUpdate: (
    sessionId: string,
    title: string | null,
    preview: string | null,
    content: string | null
  ) => Promise<void>;
  /**
   * Keeps the shell's instant-reopen cache level with events streamed by this
   * workspace. Without it, switching chats restores the older replay that was
   * captured before a clarification was answered.
   */
  onSessionProgress?: (sessionId: string, hydration: ChatHydration, draftKey: string) => void;
  /**
   * The session id eve minted for a chat that started as a draft, reported as
   * soon as eve has one rather than when the turn ends: it is the chat's
   * address, and a turn can run for a long time before it settles.
   */
  onSessionStarted: (sessionId: string) => void;
  /** True delegates durable draft registration to the authenticated Send request. */
  onSendStarted?: (draftKey: string, pending: PendingChatMessage, options?: { registerWithSend: true }) => Promise<boolean | void> | boolean | void;
  /** A send failed before acceptance, so its pending draft identity is stale. */
  onSendRejected?: (draftKey: string, submission?: { text: string; attachments: readonly ComposerAttachment[] }, deliveryId?: string, error?: string) => void;
  retrySubmission?: { text: string; attachments: readonly (ComposerAttachment | File)[]; error?: string } | null;
  onRetryDraftChange?: (draftKey: string, submission: { text: string; attachments: readonly File[] }) => void;
  /** Links a draft to Eve's exact session before a chat-list refresh can guess. */
  onSessionIdentified?: (draftKey: string, sessionId: string) => void;
  /**
   * The fresh session a rolled-over chat's next message started, so the chat's
   * row can be re-keyed to it rather than the send reading as a new chat.
   */
  onSessionContinued: (from: string, to: string) => void;
  /**
   * Reports that this chat's session can take no more messages, with the
   * transcript as it stands. Only the console shell can remount this workspace
   * on a rolled-over hydration, which is what makes the chat continue in a
   * fresh session instead of closing.
   */
  onChatDied: (sessionId: string, events: readonly MessageStreamEvent[]) => void;
  /** Saves the model this member's turns run on. */
  onChooseModel: (model: string) => void;
  /** Saves how hard this member's personal Codex model thinks. */
  onChooseReasoningEffort?: (effort: string) => void;
  /** Opens the Codex connect surface when Personal is picked unlinked. */
  onConnectPersonal?: (provider?: "codex" | "claude") => void;
  /** Revalidates the model after a failed Codex turn, before offering its retry. */
  onRefreshModel?: () => Promise<ModelInfo>;
  /** Opens the provider's API-key surface when its row is picked keyless. */
  onConnectByok?: (provider: "openai" | "anthropic" | "openrouter") => void;
  /** Opens the model settings page from the model picker. */
  onOpenModelSettings?: () => void;
  /** Resolves once a pick made through `onChooseModel` has been stored. */
  onSettleModel: () => Promise<void>;
  /** Reports whether eve is mid-turn on this chat, so the chat list can say so. */
  onRunningChange: (sessionId: string, running: boolean, startedHere?: boolean, sequence?: number) => void;
  /** Holds chat navigation only until Eve accepts a newly dispatched message or input response. */
  onDeliveryPendingChange?: (pending: boolean) => void;
  /** Re-reads wallet state after the user wakes billed workspace compute. */
  onBillingRefresh?: () => void;
  /** The shell saw this chat running before its workspace was switched away. */
  runningHint?: boolean;
  /** Durable sequence from the chat index when this mount missed `turn.started`. */
  runningSequenceHint?: number;
  /** Counts the shell's replays and follows that failed while their transcript stayed on screen. */
  failedReplays?: number;
  /** Replays a turn that durable status says settled while its live stream was disconnected. */
  onReplayRequested: (draftKey: string, sessionId: string, liveHydration: ChatHydration, settledSequence?: number) => void;
  /** Compact terminal history drawn beside the live Eve suffix. */
  historicalMessages?: readonly EveMessage[];
  /** Failures recorded after stored replies finished, from the chat log. */
  historicalLaterEndings?: readonly HistoricalLaterEnding[];
  /** How each stored turn ended, for turns the live Eve suffix did not replay. */
  historicalRuns?: readonly ChatRun[];
  /** When each stored message was sent or answered, keyed by message id. */
  historicalMessageTimestamps?: ReadonlyMap<string, string>;
  /** Stored history from sessions the current Eve session did not live through. */
  continuationMessages?: readonly EveMessage[];
  /** Fresh contiguous rows covering the complete bounded model context. */
  preparedContextMessages?: readonly EveMessage[];
  /** Fresh source snapshot; null means a verified empty conversation. */
  preparedSourceContext?: string | null;
  storedContextReady?: boolean;
  /** Whether a send must wait until the stored prior-session context is complete. */
  storedContextRequired?: boolean;
  /** Progress of the automatic Postgres transcript read. */
  historyStatus?: "loading" | "failed";
  /** A partial transcript must not replace the beginning retained for search. */
  hasEarlierHistory?: boolean;
  /** Retries the automatic Postgres transcript read. */
  onRetryHistory?: () => void;
  onLoadEarlierHistory?: (target?: EarlierHistoryTarget) => Promise<boolean>;
  historyLoading?: TranscriptLoadingPhase;
  /** Reports whether an agent run in this chat is still working or waiting on a person. */
  onAgentRunPendingChange?: (sessionId: string, pending: boolean) => void;
  /** Renames the open chat in the sidebar's index; absent while the chat has no session. */
  onRenameChat?: (title: string) => void;
  /** Teammates the open chat's owner may share it with; absent unless the caller owns it. */
  shareMembers?: readonly OrgMember[];
  /** Removes the open chat from the sidebar's index; absent while the chat has no session. */
  onDeleteChat?: () => void;
  /** Starts a new chat, for the composer's `/new`. */
  onNewChat?: () => void;
  /** Opens a console page, for the composer's `/` commands that go somewhere. */
  onOpenView?: (view: Exclude<ConsoleView, "chats">, subTab?: SubscriptionSubTab) => void;
  /** Opens one plugin on the Plugins page, where it is connected. */
  onOpenPlugin?: (pluginId: string) => void;
  /** Organization chats owned by another member can be read but not continued. */
  readOnly?: boolean;
  /** No browser or computer to open from the top bar, as on the New agent page. */
  hideScreenButtons?: boolean;
  /** Advisory Free-plan guidance shown without changing chat controls. */
  notice?: FreePlanNotice;
  /** Hides the current advisory notice in this browser for the active workspace. */
  onDismissNotice?: (kind: FreePlanNotice["kind"]) => void;
  /** Whether the chat is known to be running by the console shell across navigations. */
  isChatRunning?: boolean;
  /** Whether the chat index says this chat is blocked on the person. */
  serverWaiting?: boolean;
  /** The chat index's durable status for this chat, when it is listed. */
  serverStatus?: ConversationStatus;
}

interface SendDispatch {
  active: boolean;
  accepted: boolean;
  awaitingAcceptance: boolean;
  captureHookError: boolean;
  cause: Error | null;
  deliveryPending: boolean;
  error: string | null;
  pending: PendingChatMessage | null;
  retryingUnconfirmed: boolean;
  resolveAccepted: () => void;
  /** A typed message a dead session refuses is resent into a fresh one, so its refusal is not shown. */
  rollsOver: boolean;
  unconfirmed: boolean;
}

class QueuedSendStoppedError extends Error {
  constructor() { super("The queued message stayed paused after Stop."); }
}

/**
 * A queued send whose workspace unmounted before dispatch. The remounted
 * workspace reads the same stored row and owns its delivery, so this one stops
 * without sending, reporting a rejection, or touching that mount's records.
 */
class QueuedSendDetachedError extends QueuedSendStoppedError {}

const UNCONFIRMED_DELIVERY_MESSAGE = "We're checking whether this message reached Puffle.";
const CHAT_STILL_OPENING_MESSAGE = "This chat is still opening. Try again in a moment.";
const UNCONFIRMED_ANSWERS_MESSAGE = "We couldn't confirm these answers reached Puffle. Check delivery before reopening the questions; sending them again may create a duplicate.";
const DELIVERY_RECONCILIATION_COOLDOWN_MS = 5_000;

/**
 * Whether Eve's HTTP receipt already accepted this send. The 202 carries the
 * delivery id, so a later stream failure cannot have unsent the message. A
 * dead session is the exception: its rollover resends the text into a fresh
 * session, because the old one will never run it.
 */
function sendReceiptAccepted(pending: PendingChatMessage | null, cause: Error): boolean {
  return pending?.eveDeliveryId !== undefined && !unresumableDelivery(cause);
}

/** A browser-visible 4xx proves the runtime rejected the request. */
function explicitClientRejection(cause: Error): boolean {
  if (cause instanceof SessionNotActiveError) return true;
  const candidate = cause as Error & { readonly status?: unknown; readonly statusCode?: unknown };
  const status = typeof candidate.status === "number"
    ? candidate.status
    : typeof candidate.statusCode === "number"
      ? candidate.statusCode
      : undefined;
  if (status !== undefined) return status >= 400 && status < 500;
  return /\b(?:http|status)\s*4\d{2}\b/i.test(cause.message);
}

/** A reload can interrupt the request before its failure callback records uncertainty. */
function pendingAfterReload(pending: PendingChatMessage, chatKey: string): PendingChatMessage {
  return pending.settled !== true && pending.agentInvocation !== true
    && pending.deliveryIdSent === true && pending.deliveryId !== undefined
    && pending.eveDeliveryId === undefined && pending.turnId === undefined
    && readQueue(chatKey).some(message => message.deliveryState === "dispatched"
      && message.delivery?.deliveryId === pending.deliveryId)
    ? { ...pending, unconfirmed: true }
    : pending;
}

/**
 * The chat workspace, driven entirely by eve's session routes through
 * `useEveAgent`: it owns session creation, streaming, resume and HITL, so the
 * console keeps its layout without keeping its own transport. Mount one per
 * chat (keyed on the chat) because the hook reads its session at creation.
 */
export function Workspace(props: WorkspaceProps) {
  const uploads = useChatDraftUploads();
  if (uploads === null) return (
    <ChatDraftUploadsProvider draftKey={props.draftKey} tenantKey={props.tenantKey}>
      <Workspace {...props} />
    </ChatDraftUploadsProvider>
  );
  return <WorkspaceContent {...props} draftUploads={uploads} />;
}

function WorkspaceContent({
  draftUploads,
  draftKey,
  draftHandoff,
  queueDraftKey,
  onQueuePreparingChange,
  tenantKey,
  hydration,
  computerSessionId,
  initialReplayPending = false,
  recoveryReason,
  revalidatingCachedTurn = false,
  executionGeneration = 0,
  sendContextHydration = hydration,
  pane,
  paneTitle,
  agentConversation = false,
  automationRunAt,
  browserTaskAgent,
  onBrowserTaskHelp,
  onBrowserTaskHealthChange,
  agentNotices,
  appearance = "chat",
  chatTitle,
  topbarHeading,
  topbarActions,
  onOpenAgentPage,
  composerContext,
  opening,
  hideTopbar = false,
  topbarRule = true,
  chatOrigin = { channel: "web", label: null },
  onChatIndexChanged,
  model,
  skills,
  sidebarHidden,
  onToggleSidebar,
  onChatUpdate,
  onSessionProgress,
  onSessionStarted,
  onSendStarted,
  onSendRejected,
  retrySubmission = null,
  onRetryDraftChange,
  onSessionIdentified,
  onSessionContinued,
  onChatDied,
  onChooseModel,
  onChooseReasoningEffort = () => undefined,
  onConnectPersonal = () => undefined,
  onRefreshModel,
  onConnectByok = () => undefined,
  onOpenModelSettings,
  onSettleModel,
  onRunningChange,
  onDeliveryPendingChange,
  onBillingRefresh,
  runningHint = false,
  runningSequenceHint,
  serverWaiting = false,
  serverStatus,
  failedReplays = 0,
  onReplayRequested,
  historicalMessages = [],
  historicalLaterEndings,
  historicalRuns = [],
  historicalMessageTimestamps,
  continuationMessages = [],
  preparedContextMessages,
  preparedSourceContext,
  storedContextReady = false,
  storedContextRequired = false,
  historyStatus,
  hasEarlierHistory = false,
  onRetryHistory,
  onLoadEarlierHistory,
  historyLoading,
  onAgentRunPendingChange,
  onRenameChat,
  shareMembers,
  onDeleteChat,
  onNewChat,
  onOpenView,
  onOpenPlugin,
  readOnly: readOnlyAccess = false,
  accessPending = false,
  executionError,
  readAuthError: inheritedReadAuthError,
  onReadAuthError,
  onRetryExecution,
  hideScreenButtons = false,
  notice,
  onDismissNotice,
  isChatRunning = false
}: WorkspaceProps & { draftUploads: NonNullable<ReturnType<typeof useChatDraftUploads>> }) {
  const [localReadAuthError, setLocalReadAuthError] = useState<string>();
  const readAuthError = inheritedReadAuthError ?? localReadAuthError;
  useEffect(() => {
    if (inheritedReadAuthError === undefined) setLocalReadAuthError(undefined);
  }, [inheritedReadAuthError, draftKey, tenantKey]);
  const readOnly = readOnlyAccess || accessPending;
  // Every send path checks this, not only the composer: a saved-draft retry
  // or a queued message must not go out before the chat's access is known.
  const accessPendingRef = useRef(accessPending || readAuthError !== undefined);
  accessPendingRef.current = accessPending || readAuthError !== undefined;
  const [error, setError] = useState<string | null>(retrySubmission?.error ?? null);
  const [renderFailure, setRenderFailure] = useState<Error | null>(null);
  const [failureNotice, setFailureNotice] = useState<string | null>(() => {
    const carried = rolloverFailureNotices.get(draftKey) ?? null;
    rolloverFailureNotices.delete(draftKey);
    return carried;
  });
  const [modelPickerRequest, setModelPickerRequest] = useState<ModelPickerRequest | null>(null);
  const [checkedModelConnection, setCheckedModelConnection] = useState(false);
  const [modelConnectionCheckAttempt, setModelConnectionCheckAttempt] = useState(0);
  // The newest turn failed on an unavailable Codex connection; its reply in the transcript offers the reconnect.
  const [codexFailedRunId, setCodexFailedRunId] = useState<string | undefined>(undefined);
  const codexConnectionFailure = (failureNotice === PERSONAL_CODEX_UNAVAILABLE_MESSAGE || codexFailedRunId !== undefined)
    && composerContext?.modelAction === undefined;
  const selectedModel = model?.options.find(option => option.id === model.model);
  useEffect(() => {
    setCheckedModelConnection(false);
    if (!codexConnectionFailure || onRefreshModel === undefined) return;
    let current = true;
    void onRefreshModel().then(() => {
      if (current) setCheckedModelConnection(true);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [codexConnectionFailure, onRefreshModel, model?.model, selectedModel?.linked, modelConnectionCheckAttempt]);
  const modelConnectionAvailable = (checkedModelConnection || onRefreshModel === undefined)
    && model?.selectionErrorCode === undefined && selectedModel !== undefined
    && (selectedModel.provider === "codex" ? selectedModel.linked === true : selectedModel.linked !== false);
  // The session failure the event stream just showed. Eve raises the same
  // failure through onError right after, and that second report must not be
  // mistaken for a dropped stream that clears the notice to reconnect.
  const shownSessionFailureRef = useRef<{ code: unknown; message: unknown } | null>(null);
  const openModelPicker = (page: ModelPickerRequest["page"]) => setModelPickerRequest({ at: performance.now(), page });
  // The included lane a member falls back to: the deployment default, which
  // is the medium lane.
  const includedLane = model?.options.find((option) => option.tier === "medium" && option.provider !== "codex" && option.byokProvider === undefined)
    ?? model?.options.find((option) => option.tier !== undefined && option.provider !== "codex" && option.byokProvider === undefined);
  const failureNoticeActions = (notice: string) => {
    const modelAction = composerContext?.modelAction;
    if (isPersonalCodexSubscriptionExpiredMessage(notice)) return [
      { label: "Check ChatGPT plan", onClick: () => window.open("https://chatgpt.com/#settings/Account", "_blank", "noopener,noreferrer") },
      { label: "Switch model", onClick: () => {
        if (modelAction !== undefined) { modelAction.onClick(); clearFailureNotice(); }
        else openModelPicker("lanes");
      } }
    ];
    if (modelAction !== undefined && (isPersonalCodexLimitMessage(notice) || isPersonalCodexModelNotInPlanMessage(notice) || notice === PERSONAL_CODEX_UNAVAILABLE_MESSAGE)) {
      return [{ label: modelAction.label, onClick: () => { modelAction.onClick(); clearFailureNotice(); } }];
    }
    if (notice === PERSONAL_CODEX_UNAVAILABLE_MESSAGE) {
      return [
        ...(!modelConnectionAvailable ? [{ label: "Reconnect Codex", onClick: () => onConnectPersonal("codex") }] : []),
        ...(!modelConnectionAvailable && onRefreshModel !== undefined ? [{
          label: "Check connection", onClick: () => setModelConnectionCheckAttempt(attempt => attempt + 1)
        }] : []),
        { label: "Change model", onClick: () => openModelPicker("lanes") },
        ...(retryableCodexMessage === undefined ? [] : [{
          label: "Retry last message", onClick: retryCodexMessage,
          disabled: !modelConnectionAvailable || running || awaitingInitialReplay || waitingForStoredContext || unconfirmedDelivery || retired
        }])
      ];
    }
    if (isPersonalCodexLimitMessage(notice)) return [{ label: "Change model", onClick: () => openModelPicker("lanes") }];
    if (!isPersonalCodexModelNotInPlanMessage(notice)) return [];
    return [
      { label: "Switch model", onClick: () => openModelPicker("current") },
      ...(includedLane === undefined ? [] : [{
        label: "Use included model",
        onClick: () => {
          onChooseModel(includedLane.id);
          clearFailureNotice();
        }
      }])
    ];
  };
  const [dismissedCodexRunId, setDismissedCodexRunId] = useState<string | undefined>(undefined);
  const clearFailureNotice = useCallback(() => {
    rolloverFailureNotices.delete(draftKey);
    setFailureNotice(null);
    setDismissedCodexRunId(codexFailedRunId);
  }, [codexFailedRunId, draftKey]);

  const turnIdRef = useRef<string | undefined>(undefined);
  const traceRef = useRef<ChatTraceReporter | null>(null);
  if (traceRef.current === null) traceRef.current = new ChatTraceReporter(sendContextHydration?.session.sessionId ?? hydration.session.sessionId);
  const trace = traceRef.current;
  /** The state a queue record explains itself with, refreshed every render. */
  const queueContextRef = useRef<() => ChatTraceFields>(() => ({}));
  /** Re-reports a message that is still waiting, so a long hold is not one record. */
  const queueSnapshotRef = useRef<(() => void) | undefined>(undefined);
  /** A steer Eve refused is about to join the queue: its record should say so. */
  const steerRefusedRef = useRef(false);
  const experienceRef = useRef<ChatExperienceReporter | null>(null);
  if (experienceRef.current === null) {
    experienceRef.current = new ChatExperienceReporter(sendContextHydration?.session.sessionId ?? hydration.session.sessionId);
  }
  const experience = experienceRef.current;
  experience.trace = trace;
  useEffect(() => {
    trace.record("lifecycle", { reason: "initial", online: navigator.onLine });
    const heartbeat = window.setInterval(() => { trace.heartbeat(); queueSnapshotRef.current?.(); }, 30_000);
    const onVisibility = () => { trace.record("lifecycle", { reason: document.visibilityState === "hidden" ? "hidden" : "visible", online: navigator.onLine }); void trace.flush(); };
    const onHealth = (event: Event) => trace.record("health", (event as CustomEvent).detail);
    const onHistory = (event: Event) => { const detail = (event as CustomEvent).detail; if (trace.matches(detail.sessionId)) trace.record(detail.trace.phase, detail.trace); };
    window.addEventListener(CHAT_TRACE_EVENT, onHistory);
    const onOnline = () => trace.record("lifecycle", { reason: "update", online: navigator.onLine });
    window.addEventListener(REPLAY_HEALTH_EVENT, onHealth);
    window.addEventListener("pagehide", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(heartbeat);
      window.removeEventListener(REPLAY_HEALTH_EVENT, onHealth);
      window.removeEventListener(CHAT_TRACE_EVENT, onHistory);
      window.removeEventListener("pagehide", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      trace.record("lifecycle", { reason: "unmount" });
      void trace.flush();
    };
  }, [trace]);
  // Monotonic submit clocks live only in this mount, never in durable drafts.
  const queuedTimingsRef = useRef(new Map<number, ChatSubmitTiming>());
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      experience.tabHidden();
      for (const timing of queuedTimingsRef.current.values()) timing.paintExcluded = true;
      experience.flush();
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      experience.resetDeliveries();
      queuedTimingsRef.current.clear();
      experience.flush();
    };
  }, [experience]);
  const titleRef = useRef<string | null>(null);
  const [indexedSessionId, setIndexedSessionId] = useState(hydration.session.sessionId);
  const titleSaveRef = useRef<{ sessionId: string; title: string } | null>(null);
  const dispatchesRef = useRef<SendDispatch[]>([]);
  const responseErrorRef = useRef<Error | null>(null);
  const parkedInputResponsesRef = useRef<readonly InputResponse[] | null>(null);
  const inFlightRef = useRef(false);
  const browserResumeInFlightRef = useRef(false);
  const initialQuestionSessionId = (sendContextHydration ?? hydration).session.sessionId;
  const [pendingQuestionBatches, setPendingQuestionBatches] = useState<readonly PendingClarifyingResponses[]>(
    () => readPendingClarifyingResponses(tenantKey, initialQuestionSessionId)
  );
  const pendingQuestionBatchesRef = useRef(pendingQuestionBatches);
  /**
   * Requests this browser already answered. Eve treats a second answer to a
   * settled request as freeform text for whatever question is open now, so a
   * card must never be answerable twice even if a projection briefly shows it
   * unsettled again.
   */
  const [answeredRequests, setAnsweredRequests] = useState<ReadonlyMap<string, InputResponse>>(
    () => new Map(pendingQuestionBatches.flatMap((batch) => batch.responses.map((response) => [response.requestId, response] as const)))
  );
  const [retainedInputQuestions, setRetainedInputQuestions] = useState<readonly RetainedInputQuestionMessage[]>(
    () => pendingQuestionBatches.flatMap((batch) => batch.questions)
  );
  const answeredRequestsRef = useRef(answeredRequests);
  answeredRequestsRef.current = answeredRequests;
  /** Tracks a submitted response until Eve accepts it, preventing a second send. */
  const [sendingClarifyingQuestions, setSendingClarifyingQuestions] = useState<readonly EveDynamicToolPart[]>([]);
  const [collapsedClarifyingRequestIds, setCollapsedClarifyingRequestIds] = useState<ReadonlySet<string>>(() => new Set());
  const activeDispatchCountRef = useRef(0);
  const awaitingAcceptanceCountRef = useRef(0);
  const pendingDeliveryCountRef = useRef(0);
  const steeringDispatchRef = useRef(Promise.resolve());
  const onSendRejectedRef = useRef(onSendRejected);
  onSendRejectedRef.current = onSendRejected;
  /** Turn ids accepted from a send initiated by this mounted workspace. */
  const locallyStartedTurnIdsRef = useRef(new Set<string>());
  /** Whether the message this rollover carried across has already been sent here. */
  const resentRef = useRef(false);
  /** The queued message being sent, so the flush cannot start a second one. */
  const sendingQueued = useRef<number | null>(null);
  const queuePreparing = useRef(false);
  /** Consecutive `session_not_ready` refusals of the queued message being sent. */
  const readinessRefusals = useRef<{ id: number; count: number } | null>(null);
  /** The name the queue is stored under, so a chat that is renamed moves it. */
  const queuedUnder = useRef<string | null>(null);
  const restoredQueueDraftKey = useRef<string | undefined>(undefined);
  const probeInFlightRef = useRef(false);
  /** Background probe failures since the last live event or successful probe. */
  const failedProbeCountRef = useRef(0);
  // A saved conversation does not require a live connection. Only the active
  // turn's offline/probe handlers establish that its connection was lost.
  const [reconnecting, setReconnectingState] = useState(false);
  const reconnectingRef = useRef(reconnecting);
  const setReconnecting = useCallback((next: boolean) => {
    if (reconnectingRef.current === next) return;
    reconnectingRef.current = next;
    if (next) experience.reconnecting();
    setReconnectingState(next);
  }, [experience]);
  const stopReadForAuth = useCallback((cause: unknown): boolean => {
    if (!terminalChatReadAuthError(cause)) return false;
    const message = sendFailureMessage(cause);
    setLocalReadAuthError(message);
    setError(message);
    setReconnecting(false);
    onReadAuthError?.(pendingKeyRef.current, cause);
    return true;
  }, [onReadAuthError, setReconnecting]);
  /**
   * Counts live streams lost while their accepted turn kept running. Each one
   * asks the shell to follow the durable stream from this cursor, so the
   * answer keeps streaming instead of freezing until the turn settles.
   */
  const [lostStreams, setLostStreams] = useState(0);
  /**
   * Set while a lost stream is followed by the shell rather than this hook.
   * The hook's rows stop where its stream died, so the transcript shows the
   * shell's copy of those rows until the hook streams again.
   */
  const [followingLostStream, setFollowingLostStreamState] = useState(false);
  const followingLostStreamRef = useRef(false);
  const setFollowingLostStream = useCallback((next: boolean) => {
    if (followingLostStreamRef.current === next) return;
    followingLostStreamRef.current = next;
    setFollowingLostStreamState(next);
  }, []);
  /**
   * The lost stream's turn is still running while the shell picks it up. This
   * ends at the turn's boundary; the shell's copy of the rows stays preferred
   * until the hook streams again, so the answer never falls back to the
   * hook's shorter copy.
   */
  const [lostTurnRunning, setLostTurnRunning] = useState(false);
  /** The sequence of the turn running when its stream was lost. */
  const lostTurnSequenceRef = useRef<number | undefined>(undefined);
  /** A probe failed while the shell was following a lost stream. */
  const lostStreamOutageRef = useRef(false);
  /** The sequence of the turn Eve is still running, read when the stream fails. */
  const runningSequenceRef = useRef<number | undefined>(undefined);
  const { showToast } = useToast();
  const { getToken: clerkGetToken, userId: clerkUserId } = useIdentityAuth();
  const isCurrentFileIdentity = draftUploads.isCurrentIdentity;
  const getToken = useMemo(() => previewSessionToken(clerkGetToken), [clerkGetToken]);

  const newestHydration = sendContextHydration ?? hydration;
  const initialPendingKey = newestHydration.session.sessionId ?? hydration.continuedFrom ?? draftKey;
  const pendingKeyRef = useRef(initialPendingKey);
  const [initialPendingDraftAttempt] = useState(() =>
    readPendingDraftAttempt(initialPendingKey, pendingDraftChatSessionId(tenantKey, draftKey))
  );
  const pendingDraftAttemptRef = useRef<PendingDraftAttempt | null>(initialPendingDraftAttempt);
  const [pendingSentState, setPendingSentState] = useState<PendingChatMessage | null>(
    () => {
      const pending = readPendingChatMessage(initialPendingKey, pendingDraftChatSessionId(tenantKey, draftKey));
      return pending === null ? null : pendingAfterReload(pending, initialPendingKey);
    }
  );
  const pendingSentRef = useRef<PendingChatMessage | null>(pendingSentState);
  const [retainedPendingSentState, setRetainedPendingSentState] = useState<readonly PendingChatMessage[]>(
    () => {
      const sessionKey = pendingDraftChatSessionId(tenantKey, draftKey);
      const merged = sessionKey === undefined || sessionKey === initialPendingKey
        ? readRetainedPendingChatMessages(initialPendingKey)
        : [
            ...readRetainedPendingChatMessages(initialPendingKey),
            ...readRetainedPendingChatMessages(sessionKey)
          ];
      return merged.filter((pending, index) =>
        merged.findIndex((candidate) => samePendingChatMessage(candidate, pending)) === index
      ).map(pending => pendingAfterReload(pending, initialPendingKey));
    }
  );
  // Copies read back from storage when this chat mounted. Only those wait for
  // stored history; a message sent from this mount shows as soon as it leaves.
  const [restoredPending] = useState<readonly PendingChatMessage[]>(() =>
    pendingSentState === null ? retainedPendingSentState : [pendingSentState, ...retainedPendingSentState]);
  const [unconfirmedPending, setUnconfirmedPending] = useState<PendingChatMessage | null>(
    () => pendingSentState !== null && pendingSentState.settled !== true && pendingSentState.unconfirmed === true
      ? pendingSentState
      : retainedPendingSentState.find((pending) => pending.settled !== true && pending.unconfirmed === true) ?? null
  );
  const unconfirmedQuestionBatch = pendingQuestionBatches.find((batch) => batch.delivery === "unconfirmed");
  const unconfirmedDelivery = unconfirmedPending !== null || unconfirmedQuestionBatch !== undefined;
  const [reconcilingDelivery, setReconcilingDelivery] = useState(false);
  const deliveryReconciliationInFlight = useRef(false);
  const deliveryReconciliationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [awaitingAcceptance, setAwaitingAcceptance] = useState(false);
  const [restoredPendingActive, setRestoredPendingActive] = useState(
    () => pendingSentState !== null
      && pendingSentState.settled !== true
      && !(pendingSentState.unconfirmed === true && pendingSentState.turnId === undefined)
      && !(pendingMessageReceived(newestHydration, pendingSentState)
        && pendingTurnFollowStreamIndex(newestHydration, pendingSentState) === undefined)
  );
  const [restoredRolloverSubmission, setRestoredRolloverSubmission] = useState(
    () => refusedRolloverDrafts.get(draftKey) ?? null
  );
  const setPendingSent = useCallback((pending: PendingChatMessage | null) => {
    pendingSentRef.current = pending;
    setPendingSentState(pending);
  }, []);
  const mountedRef = useRef(false);
  const deliveryPendingRef = useRef<"message" | "response" | null>(null);
  const setDeliveryPending = useCallback((kind: "message" | "response" | null) => {
    if (deliveryPendingRef.current === kind) return;
    deliveryPendingRef.current = kind;
    onDeliveryPendingChange?.(kind !== null);
  }, [onDeliveryPendingChange]);
  const setDispatchActive = useCallback((dispatch: SendDispatch, active: boolean) => {
    if (dispatch.active === active) return;
    dispatch.active = active;
    activeDispatchCountRef.current += active ? 1 : -1;
    inFlightRef.current = activeDispatchCountRef.current > 0 || browserResumeInFlightRef.current;
  }, []);
  const setDispatchAwaitingAcceptance = useCallback((dispatch: SendDispatch, awaiting: boolean) => {
    if (dispatch.awaitingAcceptance === awaiting) return;
    dispatch.awaitingAcceptance = awaiting;
    awaitingAcceptanceCountRef.current += awaiting ? 1 : -1;
    setAwaitingAcceptance(awaitingAcceptanceCountRef.current > 0);
  }, []);
  const setDispatchDeliveryPending = useCallback((dispatch: SendDispatch, pending: boolean) => {
    if (dispatch.deliveryPending === pending) return;
    dispatch.deliveryPending = pending;
    pendingDeliveryCountRef.current += pending ? 1 : -1;
    if (pendingDeliveryCountRef.current > 0) setDeliveryPending("message");
    else if (deliveryPendingRef.current === "message") setDeliveryPending(null);
  }, [setDeliveryPending]);
  const removeDispatch = useCallback((dispatch: SendDispatch) => {
    if (!dispatch.accepted && !dispatch.unconfirmed && dispatch.pending?.deliveryId !== undefined) {
      experience.deliveryFailed(dispatch.pending.deliveryId);
    }
    dispatchesRef.current = dispatchesRef.current.filter((candidate) => candidate !== dispatch);
  }, [experience]);
  const clearDispatchPending = useCallback((dispatch: SendDispatch) => {
    const pending = dispatch.pending;
    if (pending === null) return;
    if (dispatch.retryingUnconfirmed) {
      dispatch.pending = null;
      return;
    }
    if (
      pendingSentRef.current !== null
      && samePendingChatMessage(pendingSentRef.current, pending)
    ) {
      for (const key of new Set([pendingKeyRef.current, draftKey])) {
        const saved = readPendingChatMessage(key);
        if (saved !== null && samePendingChatMessage(saved, pending)) clearPendingChatMessage(key);
      }
      setPendingSent(null);
    }
    clearRetainedPendingChatMessage(pendingKeyRef.current, pending);
    setRetainedPendingSentState((current) =>
      current.filter((candidate) => !samePendingChatMessage(candidate, pending))
    );
    dispatch.pending = null;
  }, [draftKey, setPendingSent]);
  const persistDispatchPending = useCallback((dispatch: SendDispatch) => {
    const pending = dispatch.pending;
    if (pending === null) return;
    const savedPrimary = readPendingChatMessage(pendingKeyRef.current);
    if (
      savedPrimary !== null && samePendingChatMessage(savedPrimary, pending)
      || mountedRef.current && pendingSentRef.current !== null
        && samePendingChatMessage(pendingSentRef.current, pending)
        && (savedPrimary === null || readRetainedPendingChatMessages(pendingKeyRef.current)
          .some(candidate => samePendingChatMessage(candidate, savedPrimary)))
    ) {
      return keepPendingChatMessage(pendingKeyRef.current, pending);
    }
    if (!mountedRef.current && !readRetainedPendingChatMessages(pendingKeyRef.current)
      .some(candidate => samePendingChatMessage(candidate, pending))) return false;
    const saved = keepRetainedPendingChatMessage(pendingKeyRef.current, pending);
    setRetainedPendingSentState((current) => {
      const existing = current.findIndex((candidate) => samePendingChatMessage(candidate, pending));
      if (existing < 0) return [...current, pending];
      return current.map((candidate, index) => index === existing ? pending : candidate);
    });
    return saved;
  }, []);
  const markDispatchUnconfirmed = useCallback((dispatch: SendDispatch, cause: Error) => {
    setDispatchAwaitingAcceptance(dispatch, false);
    setDispatchDeliveryPending(dispatch, false);
    dispatch.error = cause.message;
    dispatch.cause = cause;
    dispatch.unconfirmed = true;
    if (dispatch.pending?.deliveryId !== undefined) uncertainSendsThisPage.add(dispatch.pending.deliveryId);
    if (dispatch.pending !== null) {
      dispatch.pending = { ...dispatch.pending, unconfirmed: true };
      persistDispatchPending(dispatch);
    }
    setUnconfirmedPending(dispatch.pending);
    setError(null);
    clearFailureNotice();
    experience.reconnecting();
  }, [clearFailureNotice, experience, persistDispatchPending, setDispatchAwaitingAcceptance, setDispatchDeliveryPending]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (deliveryReconciliationTimer.current !== null) {
        clearTimeout(deliveryReconciliationTimer.current);
      }
    };
  }, []);
  const execution = useWorkspaceExecution({
    // Prepare the API and worker while the fresh composer is open. The driver
    // keeps this empty session hidden until Send and falls back if it expires.
    prewarm: !readOnly && !agentConversation && newestHydration.session.sessionId === undefined
      && draftKey.startsWith("draft-") && newestHydration.events.length === 0
      && historicalMessages.length === 0 && continuationMessages.length === 0
      && clerkUserId != null && model != null && model.selectionErrorCode === undefined,
    auth: eveAuth(getToken, newestHydration.session.sessionId),
    headers: () => ({ ...replayHeaders(), ...browserTimeZoneHeaders(),
      ...(continuedFrom === undefined ? {} : { "x-puffle-continued-from": continuedFrom }),
      ...(draftKey.startsWith("draft-") ? { "x-puffle-draft-key": draftKey } : {}) }),
    // Seed the live hook with the newest page it knows about. Older pages are
    // accumulated in `hydration` for display, but the store only needs to model
    // the tail it will extend when the user sends a new message.
    initialEvents: newestHydration.events,
    nativeEvents: newestHydration.nativeEvents,
    // Eve's cursor is fixed to a session id, and a draft chat has none until its
    // first message mints one, so the hook is seeded only once there is a
    // session to seed it with.
    ...(newestHydration.session.sessionId === undefined
      ? {}
      : { initialSession: { ...newestHydration.session, sessionId: newestHydration.session.sessionId } }),
    // Ordinary reopened turns are followed by shell hydration. Auto-resuming
    // every running hint can abort during a Strict Mode remount and make that
    // inherited turn look idle. Only a new-chat Goal kickoff bypasses the hook
    // and therefore needs this mounted store to resume it explicitly.
    ...(pendingSentState !== null
      && pendingSentState.settled !== true
      && goalBootstrapPollDelay(pendingSentState.goalBootstrapUntil) !== null
      && newestHydration.session.sessionId !== undefined
      ? { resume: true }
      : {}),
    onSessionChange: (sessionState) => {
      if (sessionState?.sessionId === undefined) return;
      const id = sessionState.sessionId;
      const previousKey = pendingKeyRef.current;
      if (previousKey !== id) {
        const moved = movePendingChatMessage(previousKey, id);
        pendingKeyRef.current = id;
        if (moved !== null && moved.sourceSessionId === undefined) {
          const anchored = { ...moved, sourceSessionId: id };
          keepPendingChatMessage(id, anchored);
          if (pendingSentRef.current !== null && samePendingChatMessage(pendingSentRef.current, moved)) {
            setPendingSent(anchored);
          } else {
            keepRetainedPendingChatMessage(id, anchored);
            setRetainedPendingSentState((current) => current.map((pending) =>
              samePendingChatMessage(pending, moved) ? anchored : pending
            ));
          }
        }
        experience.identify(id);
        trace.identify(id);
        onSessionIdentified?.(draftKey, id);
      }
    },
    onEvent: (event) => {
      experience.observe(event);
      trace.observe(event);
      if (deliveryPendingRef.current === "response") setDeliveryPending(null);
      // This hook's own stream is open again, so the shell need not follow.
      setFollowingLostStream(false);
      setLostTurnRunning(false);
      // Buffered stream events can arrive after the browser goes offline.
      if (navigator.onLine) {
        failedProbeCountRef.current = 0;
        if (reconnectingRef.current) setReconnecting(false);
      }
      if (event.type === "turn.failed" && isMemberStopFailure(event)) return;
      if (event.type === "turn.failed" || event.type === "session.failed") {
        if (event.type === "session.failed") {
          shownSessionFailureRef.current = { code: event.data.code, message: event.data.message };
        }
        const notice = replyFailureMessage(event.data);
        if (notice !== null) {
          // The transcript answers the failure as a reply of its own, with
          // any way forward under it; the composer keeps it only until the
          // failed turn is in the transcript.
          setError(null);
          if (event.type === "session.failed") rolloverFailureNotices.set(draftKey, notice);
          setFailureNotice(notice);
        }
      }
      /** Eve's matching receipt, not an unrelated replayed turn, accepts this send. */
      if (event.type === "message.received") {
        if (isGoalDispatchMarker(event.data.message)) return;
        const dispatch = dispatchesRef.current.find((candidate) => {
          const pending = candidate.pending;
          return pending !== null
            && pending.turnId === undefined
            && messageReceivedMatchesPending(event, pending, { requireExactAttachmentUrls: true });
        });
        if (dispatch === undefined || dispatch.pending === null) return;
        const pending = dispatch.pending;
        locallyStartedTurnIdsRef.current.add(event.data.turnId);
        turnIdRef.current = event.data.turnId;
        // The live projection disappears with this mount, so identify the
        // safety copy here but keep it until the replay contains the turn.
        const { unconfirmed: _unconfirmed, ...identified } = { ...pending, turnId: event.data.turnId };
        dispatch.pending = identified;
        persistDispatchPending(dispatch);
        if (
          pendingSentRef.current !== null
          && samePendingChatMessage(pendingSentRef.current, pending)
        ) {
          pendingSentRef.current = identified;
        }
        dispatch.resolveAccepted();
        dispatch.accepted = true;
        setDispatchDeliveryPending(dispatch, false);
        return;
      }
    },
    onError: (cause) => {
      trace.record("stream", { reason: "stream_failure", status: "error", ...chatErrorDetails(cause),
        ...(cause instanceof SessionTokenLookupError || cause instanceof SessionExpiredError ? { request_stage: "auth" } : {}) });
      setDeliveryPending(null);
      // Eve publishes its external-store snapshots inside the send try/catch.
      // A React update-depth exception can therefore reach this callback before
      // the surrounding chat error boundary sees it. Put that exact class of
      // error back through render so the boundary preserves its stack and the
      // composer does not mislabel a completed server turn as a failed send.
      if (isReactUpdateDepthError(cause)) {
        // Leave Eve's synchronous external-store notification before asking
        // React to render again. Updating inside the already exhausted update
        // stack can throw the same invariant before the boundary can catch it.
        queueMicrotask(() => setRenderFailure(cause));
        return;
      }
      const notice = replyFailureMessage(cause);
      const dispatch = dispatchesRef.current.find((candidate) =>
        candidate.captureHookError && (candidate.awaitingAcceptance || candidate.accepted || candidate.unconfirmed)
      );
      // A refusal before HTTP acceptance still rejects this send. A receipt
      // outranks it: later read auth failure cannot undo acceptance.
      const authRejectedBeforeSend = dispatch !== undefined && !dispatch.accepted
        && dispatch.pending?.eveDeliveryId === undefined
        && (cause instanceof SessionExpiredError || cause instanceof SessionTokenLookupError || explicitClientRejection(cause));
      // Eve turns the session.failed event it just delivered into this error.
      // onEvent has already shown its notice and the session is over, so the
      // send is finished rather than a stream to reconnect to.
      const shown = shownSessionFailureRef.current;
      if (shown !== null && cause.name === shown.code && cause.message === shown.message) {
        shownSessionFailureRef.current = null;
        if (dispatch !== undefined) {
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          dispatch.error = cause.message;
          dispatch.cause = cause;
        } else if (inFlightRef.current) {
          // An answer to a parked question has no send dispatch: its response
          // path reads the failure here, so it is not taken as delivered.
          responseErrorRef.current = cause;
        }
        experience.errorShown("reply_failure");
        return;
      }
      const acceptedPending = pendingSentRef.current;
      // A durable receipt survives auth loss, but it cannot make a refused
      // reader retryable. Stop the probe and shell follow without resending.
      if (!authRejectedBeforeSend && stopReadForAuth(cause)) {
        if (dispatch !== undefined) {
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          if (sendReceiptAccepted(dispatch.pending, cause)) {
            dispatch.accepted = true;
            dispatch.resolveAccepted();
          }
        }
        return;
      }
      // A stream lost while Eve still runs a turn is followed from the durable
      // cursor, whichever send it carried or none: the turn keeps running on
      // the server, so the answer must keep arriving here too.
      const followsRunningTurn = notice === null && runningSequenceRef.current !== undefined
        && !explicitClientRejection(cause) && !unresumableDelivery(cause) && !authRejectedBeforeSend;
      // Eve's 202 returned this send's delivery id, so the message is already
      // in the session's inbox. A stream that drops after that is a reconnect,
      // not an uncertain send.
      if (dispatch !== undefined && !dispatch.accepted && notice === null
        && sendReceiptAccepted(dispatch.pending, cause)) {
        dispatch.accepted = true;
        dispatch.resolveAccepted();
      }
      if (
        dispatch?.accepted
        || (
          notice === null
          && (acceptedPending?.turnId !== undefined || sendReceiptAccepted(acceptedPending, cause))
          && acceptedPending?.unconfirmed !== true
        )
      ) {
        if (dispatch !== undefined) {
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          dispatch.error = cause.message;
          dispatch.cause = cause;
        }
        setError(null);
        clearFailureNotice();
        setRestoredPendingActive(true);
        // The turn is durable and still running. Follow it from the saved
        // cursor at once rather than announcing a reconnect and waiting for
        // the turn to settle. The probe still reports a real outage.
        setLostStreams((count) => count + 1);
        return;
      }
      // Eve reports both an explicit refusal and a browser stream failure through
      // onError. Without a matching receipt, the browser cannot tell whether a
      // dispatched message reached the runtime. Keep that delivery recoverable
      // rather than restoring its text and inviting a duplicate submission.
      if (
        dispatch !== undefined
        && notice === null
        && !explicitClientRejection(cause)
        && !unresumableDelivery(cause)
        && !authRejectedBeforeSend
      ) {
        markDispatchUnconfirmed(dispatch, cause);
        if (followsRunningTurn) setLostStreams((count) => count + 1);
        return;
      }
      if (dispatch?.unconfirmed && (explicitClientRejection(cause) || authRejectedBeforeSend)) {
        const pending = dispatch.pending;
        dispatch.unconfirmed = false;
        setUnconfirmedPending((current) =>
          current !== null && pending !== null && samePendingChatMessage(current, pending) ? null : current
        );
        clearDispatchPending(dispatch);
      }
      if (dispatch === undefined && followsRunningTurn) {
        // An answer in flight still learns its stream failed, so it stays
        // unconfirmed rather than delivered.
        if (inFlightRef.current) responseErrorRef.current = cause;
        setError(null);
        setLostStreams((count) => count + 1);
        return;
      }
      if (dispatch?.rollsOver === true && notice === null && unresumableDelivery(cause) && !sessionNotReady(cause)) {
        // The send's own failure path carries the message into a fresh session.
        setDispatchAwaitingAcceptance(dispatch, false);
        setDispatchDeliveryPending(dispatch, false);
        dispatch.error = cause.message;
        dispatch.cause = cause;
        return;
      }
      experience.errorShown(notice === null ? "send_error" : "reply_failure");
      if (dispatch !== undefined) {
        setDispatchAwaitingAcceptance(dispatch, false);
        setDispatchDeliveryPending(dispatch, false);
        dispatch.error = cause.message;
        dispatch.cause = cause;
      } else if (inFlightRef.current) {
        responseErrorRef.current = cause;
      }
      setError(notice === null ? sendFailureMessage(cause) : null);
      setFailureNotice(notice);
    },
    onFinish: (snapshot) => {
      // Detaching the hook aborts its local stream and still invokes onFinish.
      // That abandoned workspace must not reclaim the chat opened in its place.
      if (!mountedRef.current) return;
      // Closing a local read does not settle its durable turn.
      if (hydrationLiveTurnId({ ...newestHydration, events: snapshot.events }) !== undefined) return;
      const sessionId = snapshot.session?.sessionId;
      if (sessionId === undefined) return;
      const visibleMessages = filterTranscriptMessages(snapshot.data.messages);
      const last = visibleMessages.at(-1);
      const searchMessages = prependHistoricalMessages(historicalMessages, appendLiveMessages(
        identifyTranscriptMessages(hydration.session.sessionId, hydration.events, projectHydrationMessages(hydration)),
        identifyTranscriptMessages(sessionId, snapshot.events ?? [], visibleMessages)
      ));
      void onChatUpdate(
        sessionId,
        titleRef.current,
        last === undefined ? null : messageText(last),
        hasEarlierHistory ? null : searchTextFromMessages(searchMessages)
      ).then(() => { if (mountedRef.current) setIndexedSessionId(sessionId); }).catch(() => {
        // The shell reports index-save failures. This finish callback is
        // detached from the stream, so its rejection must still be consumed.
      });
    }
  }, executionGeneration);
  const agent = execution.agent;
  useEffect(() => {
    if (deliveryPendingRef.current !== null && agent.status === "streaming") {
      setDeliveryPending(null);
    }
  }, [agent.status, setDeliveryPending]);
  // The hook's facade changes as events arrive. Keep the actions current in
  // refs so those renders do not restart the independent ten-second probe.
  const replayRequestedRef = useRef(onReplayRequested);
  replayRequestedRef.current = onReplayRequested;

  /**
   * A chat reopened mid-turn is still being run by eve, and the console shell
   * keeps following that turn into `hydration`. Until it settles this render is
   * that followed turn rather than one this hook sent, so the transcript comes
   * from the replayed prefix and the turn to cancel is the one being followed.
   */
  const continuedFrom = hydration.continuedFrom;
  const attachedTurnIdRef = useRef(
    continuedFrom === undefined ? hydrationLiveTurnId(hydration) : undefined
  );
  /**
   * A followed turn eve is not running any more: nothing ever terminates it in
   * the stream, so without this the chat claims to be running for good.
   */
  const [abandoned, setAbandoned] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const stoppedTurnIdRef = useRef<string | undefined>(undefined);
  const stopAttemptRef = useRef(0);
  const [stoppedMessages, setStoppedMessages] = useState<readonly EveMessage[] | null>(null);
  const [stalled, setStalled] = useState(false);
  /**
   * The computer pane streams a screen, so it stays opt-in rather than open on
   * every chat, and a turn that drives the desktop opts in on your behalf: what
   * Puffle is clicking is worth watching while it happens, and a screen you have
   * to know to go and open is one you see the aftermath of.
   */
  const [savedComputerPane] = useState(() => readComputerPane(computerPaneStorageKey(tenantKey, clerkUserId, initialPendingKey)));
  const [rightPane, setRightPane] = useState<RightPane>(savedComputerPane === null ? null : "computer");
  const [rightPaneClosing, setRightPaneClosing] = useState(false);
  const [rightPaneAnimate, setRightPaneAnimate] = useState(true);
  const [rightPaneWidth, setRightPaneWidth] = useState<number | null>(savedComputerPane?.width ?? null);
  /* Which screen the header last asked the computer pane for. The request count
     lets the same screen be asked for again after the pane moved off it. */
  const [paneScreen, setPaneScreen] = useState<{ screen: "browser" | "vm" | null; request: number }>({ screen: null, request: 0 });
  const [browserLoginRevision, setBrowserLoginRevision] = useState(0);
  const [browserPaneBusy, setBrowserPaneBusy] = useState(false);
  const [browserNoticeTarget, setBrowserNoticeTarget] = useState<HTMLDivElement | null>(null);
  /* The screen the computer pane is actually showing, as it reports it. A turn
     can open the pane on the browser with no header request behind it. */
  const [shownScreen, setShownScreen] = useState<"browser" | "vm" | null>(savedComputerPane?.screen ?? null);
  const lastShownScreen = useRef<"browser" | "vm" | null>(savedComputerPane?.screen ?? null);
  const reportScreenShown = useCallback((screen: "browser" | "vm" | null) => {
    if (screen !== null) lastShownScreen.current = screen;
    setShownScreen(screen);
  }, []);
  const rightPaneCurrent = useRef<RightPane>(rightPane);
  const rightPaneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<
    { id: number; text: string; focus: boolean } | undefined
  >(undefined);
  const [fileDragging, setFileDragging] = useState(false);
  const [agentDragging, setAgentDragging] = useState<DraggedAgent | null>(null);
  const chatRegion = useRef<HTMLElement>(null);
  const selectedQuoteId = useRef(0);
  /**
   * Messages typed while a turn was running, oldest first. eve takes one turn
   * per session at a time, so following up used to mean waiting for the answer
   * or stopping the work; these are sent in order as each turn settles.
   */
  const [queued, setQueued] = useState<readonly QueuedMessage[]>(
    () => readQueue(agent.session?.sessionId, continuedFrom, draftKey, queueDraftKey)
  );
  /**
   * The queue as it stands right now, for the failure path: a chat that rolls
   * over remounts, so the state update that parks the message runs against a
   * workspace that is going away and only what was stored survives. It moves
   * with `changeQueue` rather than with a render, because a message queued or
   * removed in the same tick as an unresumable failure is exactly what the
   * parked copy has to be right about.
   */
  const queuedRef = useRef<readonly QueuedMessage[]>(queued);
  const [queuePaused, setQueuePaused] = useState(() => queued.some((message) => message.paused === true));
  const queuePausedRef = useRef(queuePaused);
  /** The queued message being sent, which the rows show instead of offering to drop. */
  const [sendingId, setSendingId] = useState<number | null>(null);
  /** Retries queue effects after a send or file preparation settles. */
  const [settled, setSettled] = useState(0);
  const followed = abandoned || continuedFrom !== undefined
    ? undefined
    : followedTurnId(hydration, agent.session, agent.events);
  // A cache-first reopen can discover the running turn after this workspace
  // mounts. Own only that inherited turn through replay, then release replay
  // ownership at its session boundary so the next send from this mount stays
  // live-owned. An older running replay must not hide this hook's answer,
  // including after completion or rollover into another session.
  if (
    attachedTurnIdRef.current === undefined
    && followed !== undefined
    && !locallyStartedTurnIdsRef.current.has(followed)
    && shouldAttachReplay(hydration, agent.session?.sessionId, agent.events)
  ) {
    attachedTurnIdRef.current = followed;
  }
  useEffect(() => {
    if (followed === undefined) attachedTurnIdRef.current = undefined;
  }, [followed]);
  const sessionEvents = useMemo(() => appendChatReplayEvents(hydration.events, agent.events), [hydration.events, agent.events]);
  // The shell's follow of a lost stream ends at the turn's boundary. A replay
  // read after the turn ended carries that boundary without ever showing the
  // turn running, so the boundary itself ends it too.
  const followSeenRef = useRef(false);
  useEffect(() => {
    if (!lostTurnRunning) {
      followSeenRef.current = false;
      return;
    }
    if (followed !== undefined) {
      followSeenRef.current = true;
      return;
    }
    const lostSequence = lostTurnSequenceRef.current;
    if (followSeenRef.current
      || (lostSequence !== undefined && settledRunFromEvents(sessionEvents, lostSequence) !== null)) {
      setLostTurnRunning(false);
    }
  }, [followed, lostTurnRunning, sessionEvents]);
  // A turn eve holds on a person reads as the idle, waiting chat it was when
  // the wait ended the turn; answers and steering messages still reach it.
  const heldOnInput = useMemo(() => isHeldOnInput(agent.conversation, sessionEvents), [agent.conversation, sessionEvents]);
  const heldOnInputRef = useRef(heldOnInput);
  heldOnInputRef.current = heldOnInput;
  const agentStatus = heldOnInput && agent.status === "streaming" ? ("ready" as const) : agent.status;
  const sending = !abandoned && (
    awaitingAcceptance
    || agentStatus === "submitted"
    || agentStatus === "streaming"
    || agentStatus === "resuming"
  );
  // Delivered answers stay as a reload copy, not as pending work.
  const questionDeliveryPending = sendingClarifyingQuestions.length > 0
    || pendingQuestionBatches.some((batch) => batch.delivery !== "dispatched");
  const restoredPendingSettled = pendingSentState?.afterStreamIndex !== undefined
    && newestHydration.session.streamIndex > pendingSentState.afterStreamIndex
    && (newestHydration.session.waiting === true || newestHydration.session.closed === true);
  const restoredPendingWorking = restoredPendingActive && !initialReplayPending && !restoredPendingSettled;
  // eve resumes a turn this client already lost, so "resuming" is a running turn
  // the composer has no state of its own for.
  const composerStatus = abandoned
    ? ("ready" as const)
    : (awaitingAcceptance || restoredPendingWorking || questionDeliveryPending) && agentStatus === "ready"
      ? ("submitted" as const)
      : agentStatus === "resuming"
        ? ("streaming" as const)
        : agentStatus;
  const previousSending = useRef(sending);
  const sendingStartedHere = useRef(false);
  // A lost stream's turn is still running while the shell picks it up.
  const observedRunning = sending || restoredPendingWorking || questionDeliveryPending || followed !== undefined
    || lostTurnRunning;
  const runningHintSettled = useMemo(() => runningHint && !observedRunning && runningSequenceHint !== undefined
    && settledRunFromEvents(
      hydration.priorCount ? sessionEvents.slice(hydration.priorCount) : sessionEvents,
      runningSequenceHint
    ) !== null, [hydration.priorCount, observedRunning, runningHint, runningSequenceHint, sessionEvents]);
  const witnessedRunning = useRef(false);
  const witnessedRunningSequence = useRef<number | undefined>(undefined);
  // Waiting describes a human blocker, including cards left by ended turns.
  // Only observed activity can prove that a waiting chat still has a live turn.
  const inheritedRunning = !abandoned && !revalidatingCachedTurn && runningHint && !runningHintSettled && !serverWaiting && !observedRunning && (
    runningSequenceHint === undefined
      ? !witnessedRunning.current
      : runningSequenceHint > (witnessedRunningSequence.current ?? -1)
  );
  const running = observedRunning || inheritedRunning;
  const subagentCallsById = useMemo(() => subagentCalls(sessionEvents), [sessionEvents]);
  const liveHydrationBase = useRef(newestHydration);
  if (newestHydration.session.sessionId === agent.session?.sessionId) liveHydrationBase.current = newestHydration;
  const session = useMemo(
    () => liveSessionState(agent.session, hydration.session, agent.events),
    [agent.session, agent.events, hydration.session]
  );
  const sessionId = session.sessionId;
  // The chat on screen before the live connection attaches. Opening an agent
  // whose run is already going shows that run's history at once, but the live
  // session arrives later, and a card in that history must already know its
  // chat: to say what it asks, and to hand its answer to the run as the agent
  // rather than answer Eve as the person viewing it.
  const shownSessionId = sessionId ?? hydration.session.sessionId;
  // Watching an existing screen does not need to initialize the send runtime.
  const surfaceSessionId = sessionId ?? hydration.session.sessionId ?? computerSessionId;
  const fileDraft = useComposerFileDraft(clerkUserId === undefined || clerkUserId === null
    ? undefined : { orgId: tenantKey, userId: clerkUserId }, sessionId ?? draftKey, draftKey, continuedFrom);

  useEffect(() => {
    const keys = new Set([draftKey, sessionId ?? continuedFrom ?? draftKey]);
    for (const chatKey of keys) {
      try {
        const key = computerPaneStorageKey(tenantKey, clerkUserId, chatKey);
        if (rightPane === null || rightPaneClosing) window.sessionStorage.removeItem(key);
        else window.sessionStorage.setItem(key, JSON.stringify({ screen: shownScreen ?? paneScreen.screen, width: rightPaneWidth }));
      } catch {}
    }
  }, [tenantKey, clerkUserId, draftKey, sessionId, continuedFrom, rightPane, rightPaneClosing, shownScreen, paneScreen.screen, rightPaneWidth]);
  // Compose-time image uploads bind the draft before it has a session, then
  // follow the session once the first send promotes it.
  const { images: imageUploads, files: generalUploads } = draftUploads;
  useEffect(() => {
    if (sessionId === undefined) return;
    imageUploads.setSession(sessionId);
    generalUploads.setSession(sessionId);
  }, [sessionId, imageUploads, generalUploads]);
  const keepQuestionBatches = useCallback((batches: readonly PendingClarifyingResponses[]) => {
    pendingQuestionBatchesRef.current = batches;
    setPendingQuestionBatches(batches);
    return sessionId !== undefined && keepPendingClarifyingResponses(tenantKey, sessionId, batches);
  }, [sessionId, tenantKey]);
  const memoryProposalSessionId = sessionId ?? continuedFrom;
  const [connectorMemoryProposals, setConnectorMemoryProposals] = useState<MemoryProposal[]>([]);
  const [memoryDecisionPending, setMemoryDecisionPending] = useState<string | null>(null);
  const memoryProposalSessionRef = useRef(memoryProposalSessionId);
  const memoryProposalRequestSequenceRef = useRef(0);
  memoryProposalSessionRef.current = memoryProposalSessionId;
  const refreshConnectorMemoryProposals = useCallback(() => {
    if (memoryProposalSessionId === undefined) {
      setConnectorMemoryProposals([]);
      return;
    }
    const requestedSession = memoryProposalSessionId;
    const requestSequence = ++memoryProposalRequestSequenceRef.current;
    void getMemoryProposals(requestedSession)
      .then(proposals => {
        if (currentMemoryProposalRequest(
          memoryProposalSessionRef.current,
          requestedSession,
          memoryProposalRequestSequenceRef.current,
          requestSequence
        )) setConnectorMemoryProposals(proposals);
      })
      .catch(() => undefined);
  }, [memoryProposalSessionId]);
  const decideConnectorMemory = useCallback(async (proposalGroupId: string, decision: "approve" | "reject") => {
    memoryProposalRequestSequenceRef.current += 1;
    setMemoryDecisionPending(proposalGroupId);
    try {
      const result = await decideMemoryProposalGroup(proposalGroupId, decision);
      setConnectorMemoryProposals(current => current.filter(proposal => proposal.proposalGroupId !== proposalGroupId));
      const notice = connectorMemoryDecisionNotice(result, decision);
      showToast(notice.text, notice.type);
    } catch (cause) {
      // A refused decision lands here as a 409: the rows re-pend, so the card
      // comes back on the next refresh; show the refusal reason, not the code.
      refreshConnectorMemoryProposals();
      const detail = cause instanceof ApiError && typeof cause.details?.detail === "string" ? cause.details.detail : null;
      showToast(detail ?? (cause instanceof Error ? cause.message : "Connector memory could not be updated."), "error");
    } finally {
      setMemoryDecisionPending(null);
    }
  }, [refreshConnectorMemoryProposals, showToast]);
  const goalBootstrapUntil = pendingSentState?.goalBootstrapUntil;
  const goalModeAvailable = model?.goalModeEnabled === true;
  const [goal, setGoal] = useState<ChatGoal | null>(null);
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  const [startedGoalSessionId, setStartedGoalSessionId] = useState<string | undefined>(undefined);
  const goalSessionId = sessionId ?? startedGoalSessionId;
  const goalPoll = useRef<{ refresh: (quiet: boolean) => void } | null>(null);
  const refreshGoal = useCallback((quiet = false) => goalPoll.current?.refresh(quiet), []);
  useEffect(() => {
    if (readAuthError !== undefined) return;
    setGoal(null);
    if (goalSessionId === undefined || !goalModeAvailable) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let refreshQueued: number | null = null;
    let lastPollStartedAt = 0;
    let controller: AbortController | null = null;
    let failures = 0;
    let requestSequence = 0;
    let appliedSequence = 0;
    let appliedStateVersion = -1;
    let appliedGoalId: string | null = null;
    const schedule = (delay: number) => {
      if (cancelled) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void poll(); }, delay);
    };
    const poll = async () => {
      if (cancelled) return;
      if (inFlight) { refreshQueued = 0; return; }
      inFlight = true;
      lastPollStartedAt = Date.now();
      controller = new AbortController();
      const sequence = ++requestSequence;
      let nextDelay: number | null = null;
      try {
        const next = await getChatGoal(goalSessionId, controller.signal);
        if (next === null) {
          const bootstrapDelay = goalBootstrapPollDelay(goalBootstrapUntil);
          if (!cancelled && bootstrapDelay !== null) nextDelay = bootstrapDelay;
          else if (!cancelled) setGoal(null);
          failures = 0;
          return;
        }
        const applied = !cancelled && sequence >= appliedSequence && (next.goalId !== appliedGoalId || next.stateVersion >= appliedStateVersion);
        if (applied) {
          appliedSequence = sequence;
          appliedStateVersion = next.stateVersion;
          appliedGoalId = next.goalId;
          setGoal(next);
        }
        failures = 0;
        if (!cancelled && next.lifecycleStatus !== "completed" && next.lifecycleStatus !== "stopped") nextDelay = 4_000;
      } catch (cause) {
        if (!cancelled && stopReadForAuth(cause)) {
          cancelled = true;
          return;
        }
        const bootstrapDelay = cause instanceof ApiError && cause.status === 404
          ? goalBootstrapPollDelay(goalBootstrapUntil)
          : null;
        if (!cancelled && bootstrapDelay !== null) {
          nextDelay = bootstrapDelay;
        } else if (!cancelled && !(cause instanceof ApiError && cause.status === 404)) {
          failures += 1;
          nextDelay = Math.min(30_000, 2_000 * 2 ** failures);
        }
        if (!cancelled && cause instanceof ApiError && cause.status === 404 && bootstrapDelay === null) setGoal(null);
      } finally {
        inFlight = false;
        controller = null;
        const queued = refreshQueued;
        refreshQueued = null;
        if (!cancelled && (queued !== null || nextDelay !== null)) {
          schedule(queued === 0 ? 0 : nextDelay ?? Math.max(0, lastPollStartedAt + queued! - Date.now()));
        }
      }
    };
    const refreshOnAttention = () => {
      if (document.visibilityState === "visible" && navigator.onLine) void refreshGoal();
    };
    goalPoll.current = { refresh: (quiet) => {
      if (quiet && timer !== null) return;
      const interval = quiet ? 4_000 : 0;
      if (inFlight) {
        refreshQueued = Math.min(refreshQueued ?? Infinity, interval);
        return;
      }
      const delay = lastPollStartedAt + interval - Date.now();
      if (delay > 0) {
        if (timer === null) schedule(delay);
        return;
      }
      if (timer !== null) { clearTimeout(timer); timer = null; }
      void poll();
    } };
    void poll();
    window.addEventListener("online", refreshOnAttention);
    document.addEventListener("visibilitychange", refreshOnAttention);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      controller?.abort();
      goalPoll.current = null;
      window.removeEventListener("online", refreshOnAttention);
      document.removeEventListener("visibilitychange", refreshOnAttention);
    };
  }, [goalBootstrapUntil, goalModeAvailable, refreshGoal, goalSessionId, readAuthError, stopReadForAuth]);
  const runStatusRecovery = useMemo<RunStatusRecovery>(() => new Map(), [getToken, sessionId]);
  const recoveryHydrationRef = useRef<ChatHydration>(newestHydration);
  recoveryHydrationRef.current = {
    ...liveHydrationBase.current,
    events: appendChatReplayEvents(liveHydrationBase.current.events, agent.events),
    session
  };
  useEffect(() => {
    if (lostStreams === 0 || sessionId === undefined || readAuthError !== undefined) return;
    setFollowingLostStream(true);
    setLostTurnRunning(true);
    lostTurnSequenceRef.current = runningSequenceRef.current;
    lostStreamOutageRef.current = false;
    trace.record("stream", { reason: "reconnect", status: "accepted" });
    replayRequestedRef.current(draftKey, sessionId, recoveryHydrationRef.current);
    // Only a new loss asks again; the probe covers a follow that fails later.
  }, [lostStreams]);
  // The shell's follow can fail while the chat stays reachable, so no probe
  // fails to mark an outage. Count it as one, and the next probe that reaches
  // the running turn follows it again.
  useEffect(() => {
    if (failedReplays > 0 && followingLostStreamRef.current) lostStreamOutageRef.current = true;
  }, [failedReplays]);
  const replayedGoalTurnRef = useRef<string | null>(null);
  const observedGoalRef = useRef<ChatGoal | null>(null);
  useEffect(() => {
    const previous = observedGoalRef.current;
    observedGoalRef.current = goal;
    if (goalSessionId === undefined || running) return;
    // Continue and automatic dispatches run outside the mounted Eve hook.
    // Attach the shell to any Goal turn this store has not observed yet.
    const turnId = goal?.activeTurnId;
    if (turnId !== null && turnId !== undefined) {
      const key = `${goal?.goalId}:${turnId}`;
      if (replayedGoalTurnRef.current === key || sessionEvents.some(event =>
        event.type === "turn.started" && event.data.turnId === turnId
      )) return;
      replayedGoalTurnRef.current = key;
      replayRequestedRef.current(draftKey, goalSessionId, recoveryHydrationRef.current);
    } else if (goal === null && previous?.lifecycleStatus === "active") {
      // A fast terminal turn can finish between Goal polls. Read its durable
      // tail when the active card disappears instead of requiring a reload.
      replayRequestedRef.current(draftKey, goalSessionId, recoveryHydrationRef.current);
    }
  }, [draftKey, goal, goalSessionId, running, sessionEvents]);
  const waitingForStoredContext = historyStatus !== undefined
    && !storedContextReady
    && (storedContextRequired || (continuedFrom !== undefined && sessionId === undefined));
  // Eve includes deduplicated seed events in its first snapshot. Those events
  // must not invalidate the shell's replay when hydration changes on reopen.
  const seededEventCount = useRef(agent.events.length);
  const reportedEventCount = useRef(agent.events.length);
  const reportedTerminalTurnId = useRef<string | undefined>(undefined);
  const reportedExecutionGeneration = useRef<number | undefined>(undefined);
  if (execution.ready && reportedExecutionGeneration.current !== executionGeneration) {
    reportedExecutionGeneration.current = executionGeneration;
    seededEventCount.current = agent.events.length;
    reportedEventCount.current = agent.events.length;
    reportedTerminalTurnId.current = undefined;
  }
  // A queued turn can fail before its message receipt is written. Replayed
  // failures must retire the pending spinner just like failures seen live.
  const newestEvent = agent.events.length > seededEventCount.current
    ? agent.events.at(-1)
    : newestHydration.events.at(-1);
  useEffect(() => {
    if (!execution.ready || newestEvent?.type !== "session.failed") return;
    // Reopening a failed session is a history read, not a new failed send.
    // Its durable outcome and retirement still render in the transcript.
    if (agent.events.length <= seededEventCount.current && pendingSentRef.current === null) return;
    setRestoredPendingActive(false);
    setAwaitingAcceptance(awaitingAcceptanceCountRef.current > 0);
    // The turn died before its receipt, so the transcript has no turn to answer under.
    const notice = replyFailureMessage(newestEvent.data)
      ?? "Puffle couldn't finish that reply. Please try again.";
    rolloverFailureNotices.set(draftKey, notice);
    setFailureNotice(notice);
  }, [draftKey, execution.ready, newestEvent]);

  useEffect(() => {
    // A shell replay can advance the session without adding any hook events.
    // Republishing the old event would invalidate that replay as fresh activity.
    if (!execution.ready || sessionId === undefined || agent.events.length <= reportedEventCount.current) return;
    const latest = agent.events.at(-1);
    const terminalTurnId = terminalChatTurnId(agent.events);
    const unreportedTerminal = terminalTurnId !== undefined && terminalTurnId !== reportedTerminalTurnId.current;
    const unreportedStart = agent.events.slice(reportedEventCount.current).some(event => event.type === "turn.started");
    // React can batch a completion with events from the next queued turn.
    if (
      !unreportedTerminal
      && !unreportedStart
      && latest?.type !== "turn.started"
      && latest?.type !== "turn.completed"
      && latest?.type !== "turn.failed"
      && latest?.type !== "turn.cancelled"
      && latest?.type !== "input.resolved"
      && latest?.type !== "session.waiting"
      && latest?.type !== "turn.waiting"
      && latest?.type !== "session.completed"
      && latest?.type !== "session.failed"
    ) return;
    reportedTerminalTurnId.current = terminalTurnId;
    reportedEventCount.current = agent.events.length;
    onSessionProgress?.(sessionId, {
      ...liveHydrationBase.current,
      events: appendChatReplayEvents(liveHydrationBase.current.events, agent.events),
      ...(agent.conversation === undefined ? {} : { nativeEvents: agent.conversation.events, nativeState: undefined }),
      session
    }, draftKey);
  }, [agent.events, agent.conversation, draftKey, execution.ready, onSessionProgress, session, sessionId]);
  const queueKey = sessionId ?? continuedFrom ?? draftKey;
  useEffect(() => {
    const previous = pendingKeyRef.current;
    // Recents can identify a previously anonymous draft after the reader opens.
    // Cursor adoption must also pick up that late receipt without remounting it.
    if (previous === queueKey) {
      if (pendingSentRef.current === null) {
        const pending = readPendingChatMessage(queueKey);
        if (pending !== null) setPendingSent(pending);
      }
      return;
    }
    const moved = movePendingChatMessage(previous, queueKey) ?? readPendingChatMessage(queueKey, previous);
    const movedDraftAttempt = movePendingDraftAttempt(previous, queueKey)
      ?? readPendingDraftAttempt(queueKey, previous);
    pendingKeyRef.current = queueKey;
    if (movedDraftAttempt !== null) pendingDraftAttemptRef.current = movedDraftAttempt;
    if (moved !== null) setPendingSent(moved);
  }, [executionGeneration, queueKey, setPendingSent]);
  /**
   * eve takes a further message only on a session whose last boundary left it
   * waiting, so a session whose run died without reaching one is finished: eve
   * answers every further send on it with `session_not_active`. Saying so beats
   * a composer that takes a message and loses it.
   */
  const retired = !running && !continuable(session);
  /**
   * Names the chat as soon as eve has a session to name, rather than when the
   * turn ends. The sidebar row is written from here, so a first turn that is
   * still running leaves the conversation in the list as an untitled chat until
   * it finishes, and a turn nobody is watching when it finishes never names it
   * at all.
   */
  useEffect(() => {
    if (sessionId === undefined) return;
    const title = titleRef.current;
    if (title === null) return;
    if (titleSaveRef.current?.sessionId === sessionId && titleSaveRef.current.title === title) return;
    const saving = { sessionId, title };
    titleSaveRef.current = saving;
    // The name is only spent once the index has it: a save that fails leaves it
    // pending, so the settled turn files it rather than losing it.
    void onChatUpdate(sessionId, title, null, null).then(
      () => {
        if (mountedRef.current) setIndexedSessionId(sessionId);
        if (titleSaveRef.current === saving && titleRef.current === title) titleRef.current = null;
      },
      () => undefined
    ).finally(() => {
      if (titleSaveRef.current === saving) titleSaveRef.current = null;
    });
  }, [sessionId, onChatUpdate]);
  const replay = useMemo(() => {
    const startedAt = performance.now();
    const projected = identifyTranscriptMessages(
      hydration.session.sessionId,
      hydration.events,
      projectHydrationMessages(hydration)
    );
    return { duration: performance.now() - startedAt, messages: projected };
  }, [hydration.events, hydration.nativeEvents, hydration.nativeState, hydration.priorCount, hydration.session.sessionId]);
  const replayed = replay.messages;
  useEffect(() => {
    recordTranscriptMetric({
      duration: replay.duration,
      events: hydration.events.length,
      messages: replay.messages.length,
      name: "project",
      sessionId: hydration.session.sessionId
    });
  }, [hydration.events.length, hydration.session.sessionId, replay]);
  const source = transcriptSource({
    abandoned,
    attached: followed !== undefined && attachedTurnIdRef.current !== undefined,
    liveEvents: agent.events.length,
    sending
  });
  const liveMessages = useMemo(
    () => identifyTranscriptMessages(sessionId, agent.events, filterTranscriptMessages(agent.data.messages)),
    [sessionId, agent.events, agent.data.messages]
  );
  const messages = useMemo(() => {
    if (source === "replay") return replayed;
    // A turn received through shell replay may be newer than the live hook's
    // mount-time seed. Keep those rows when the next send starts; live rows
    // replace matching replay rows without dropping earlier replies.
    const merged = hydration.beforeIndex !== undefined && sessionId === hydration.session.sessionId
      ? appendLiveReplayMessages(replayed, liveMessages, sessionEvents, sessionId)
      : appendLiveMessages(replayed, liveMessages);
    if (!followingLostStream) return merged;
    // The shell's replay holds every event the hook saw and those followed
    // since its stream was lost, so its copy of a row is never behind.
    const replayedById = new Map(replayed.map((message) => [message.id, message]));
    return merged.map((message) => replayedById.get(message.id) ?? message);
  }, [source, replayed, liveMessages, hydration.beforeIndex, hydration.session.sessionId, sessionEvents, sessionId, followingLostStream]);
  // The shell owns current-turn recovery and the driver owns transport readiness.
  // Display history cannot independently revoke either checkpoint.
  const awaitingInitialReplay = !execution.ready || !running && initialReplayPending;
  // Opening replay can trail the server for as long as its reads stall. An idle
  // reopened chat still takes a message: it goes straight to Eve, which queues
  // it behind any turn the replay has not shown yet. Unseen work the chat list
  // reports, a failed open and a failed chat keep holding sends instead.
  const sendsPastReplay = initialReplayPending && recoveryReason !== "unseen-turn" && !running && sessionId !== undefined
    && executionError === undefined && serverStatus !== "failed";
  const replayHoldsSends = awaitingInitialReplay && !sendsPastReplay;
  useLayoutEffect(() => {
    if (sessionId) trace.identify(sessionId);
  }, [sessionId, trace]);
  const receiptHydrations = useMemo(
    () => receiptHydrationCandidates(agent.events, agent.session, newestHydration),
    [agent.events, agent.session, newestHydration]
  );
  const pendingReplayedTurnId = useMemo(
    () => pendingSentState === null || pendingSentState.agentInvocation === true
      ? undefined
      : receiptHydrations
          .map((candidate) => pendingMessageReceivedTurnId(candidate, pendingSentState))
          .find((turnId) => turnId !== undefined),
    [receiptHydrations, pendingSentState]
  );
  const retainedPendingOwner = pendingSentState === null ? undefined : retainedPendingSentState.find((pending) =>
    pending.unconfirmed !== true && pending.turnId !== undefined && samePendingChatMessage(pending, pendingSentState));
  const pendingReceivedTurnId = pendingReplayedTurnId ?? retainedPendingOwner?.turnId;
  const pendingReceivedSettled = retainedPendingOwner?.settled === true;
  const pendingSent = useMemo(() => pendingSentState === null || pendingReceivedTurnId === undefined
    ? pendingSentState
    : { ...pendingSentState, turnId: pendingReceivedTurnId, unconfirmed: undefined,
        ...(pendingReceivedSettled ? { settled: true } : {}) }, [pendingReceivedSettled, pendingReceivedTurnId, pendingSentState]);
  const pendingIsReplayed = pendingReplayedTurnId !== undefined;
  const [agentMentionReceipt, setAgentMentionReceipt] = useState<{ deliveryId: string; sessionId: string; turnId: string } | null>(null);
  useEffect(() => {
    const deliveryId = pendingSentState?.agentInvocation === true ? pendingSentState.deliveryId : undefined;
    const target = sessionId;
    if (deliveryId === undefined || target === undefined
      || (pendingSentState?.sourceSessionId !== undefined && pendingSentState.sourceSessionId !== target)) return;
    let cancelled = false;
    void agentMentionRequestTurnId(target, deliveryId).then(turnId => {
      if (!cancelled) setAgentMentionReceipt({ deliveryId, sessionId: target, turnId });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [pendingSentState?.agentInvocation, pendingSentState?.deliveryId, pendingSentState?.sourceSessionId, sessionId]);
  const pendingIsCompleted = pendingSent !== null && receiptHydrations.some((candidate) => pendingTurnCompleted(candidate, pendingSent));
  const pendingIsStored = useMemo(
    () => pendingSent !== null && (pendingSent.agentInvocation === true
      ? agentMentionReceipt !== null && agentMentionReceipt.deliveryId === pendingSent.deliveryId
        && agentMentionReceipt.sessionId === sessionId
        && storedPendingMessage(historicalMessages, { ...pendingSent, turnId: agentMentionReceipt.turnId })
      : storedPendingMessage(historicalMessages, pendingSent)),
    [agentMentionReceipt, historicalMessages, pendingSent, sessionId]
  );
  const unconfirmedIsReplayed = useMemo(
    () => unconfirmedPending !== null && receiptHydrations.some((candidate) =>
      pendingMessageReceived(candidate, unconfirmedPending)
    ),
    [receiptHydrations, unconfirmedPending]
  );
  const unconfirmedIsStored = useMemo(
    () => unconfirmedPending !== null && storedPendingMessage(historicalMessages, unconfirmedPending),
    [historicalMessages, unconfirmedPending]
  );
  useEffect(() => {
    // A session-keyed recovery copy can surface after this mount already ran:
    // the workspace opened on the retained draft key while Eve assigned the
    // session, so the banner cannot live in the mount initializer alone. A copy
    // the transcript or a receipt already proves stays cleared: selecting it
    // again here would loop the warning the reconciliation effect just closed.
    if (unconfirmedPending !== null || unconfirmedIsReplayed || unconfirmedIsStored) return;
    const surfaced = [pendingSent, ...retainedPendingSentState].find((pending) =>
      pending !== null
      && pending.settled !== true
      && pending.unconfirmed === true
      && !receiptHydrations.some((candidate) => pendingMessageReceived(candidate, pending))
      && !storedPendingMessage(historicalMessages, pending)) ?? null;
    if (surfaced !== null) setUnconfirmedPending(surfaced);
  }, [pendingSent, retainedPendingSentState, receiptHydrations, historicalMessages, unconfirmedIsReplayed, unconfirmedIsStored, unconfirmedPending]);
  useEffect(() => {
    if (unconfirmedPending === null || (!unconfirmedIsReplayed && !unconfirmedIsStored)) return;
    deliveryReconciliationInFlight.current = false;
    if (deliveryReconciliationTimer.current !== null) {
      clearTimeout(deliveryReconciliationTimer.current);
      deliveryReconciliationTimer.current = null;
    }
    setReconcilingDelivery(false);
    setUnconfirmedPending(null);
  }, [unconfirmedIsReplayed, unconfirmedIsStored, unconfirmedPending]);
  const reconcileUnconfirmedDelivery = useCallback(() => {
    if (!unconfirmedDelivery || deliveryReconciliationInFlight.current) return;
    deliveryReconciliationInFlight.current = true;
    setReconnecting(true);
    setReconcilingDelivery(true);
    onRetryHistory?.();
    if (sessionId !== undefined) {
      onReplayRequested(draftKey, sessionId, recoveryHydrationRef.current);
    }
    deliveryReconciliationTimer.current = setTimeout(() => {
      deliveryReconciliationTimer.current = null;
      deliveryReconciliationInFlight.current = false;
      setReconcilingDelivery(false);
    }, DELIVERY_RECONCILIATION_COOLDOWN_MS);
  }, [draftKey, onReplayRequested, onRetryHistory, sessionId, setReconnecting, unconfirmedDelivery]);
  const [browserOnline, setBrowserOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine);
  useEffect(() => {
    const update = () => setBrowserOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  /**
   * The warning says the browser is checking, so it checks without waiting
   * for a click. A text send to this chat whose outcome is unknown is
   * re-read from the durable tail, and if that read cannot prove it landed,
   * the armed resend below sends it again under the same delivery id. Eve
   * admits each id once per session, so the resend cannot run the prompt
   * twice. A new chat's first message is covered too: the delivery id is the
   * create's operation id, so a resend finds the session the first attempt
   * started instead of starting another. Attachments keep the manual path.
   */
  useEffect(() => {
    const pending = unconfirmedPending;
    if (pending === null || !browserOnline) return;
    if (awaitingInitialReplay || waitingForStoredContext || historyStatus === "loading" || agent.status === "resuming") return;
    if (pending.deliveryIdSent !== true || pending.deliveryId === undefined || pending.agentInvocation === true) return;
    if (!uncertainSendsThisPage.has(pending.deliveryId)) return;
    if (pending.sourceSessionId !== sessionId) return;
    if (pending.attachments.length > 0 || (pending.attachmentSignatures?.length ?? 0) > 0) return;
    if (unconfirmedIsReplayed || unconfirmedIsStored || unconfirmedResends.has(draftKey)) return;
    if (autoReconciledDeliveries.has(pending.deliveryId)) return;
    autoReconciledDeliveries.add(pending.deliveryId);
    unconfirmedResends.set(draftKey, { attachmentSignatures: [], attachments: [], text: pending.text });
    reconcileUnconfirmedDelivery();
  }, [agent.status, awaitingInitialReplay, browserOnline, draftKey, historyStatus, reconcileUnconfirmedDelivery, sessionId, unconfirmedIsReplayed, unconfirmedIsStored, unconfirmedPending, waitingForStoredContext]);
  const dismissUnconfirmedDelivery = useCallback(() => {
    if (unconfirmedPending === null && unconfirmedQuestionBatch === undefined) return;
    deliveryReconciliationInFlight.current = false;
    if (deliveryReconciliationTimer.current !== null) {
      clearTimeout(deliveryReconciliationTimer.current);
      deliveryReconciliationTimer.current = null;
    }
    if (unconfirmedPending === null && unconfirmedQuestionBatch !== undefined) {
      const requestIds = new Set(unconfirmedQuestionBatch.responses.map((response) => response.requestId));
      keepQuestionBatches(pendingQuestionBatchesRef.current.filter((batch) => batch !== unconfirmedQuestionBatch));
      setAnsweredRequests((current) => {
        const next = new Map(current);
        for (const requestId of requestIds) next.delete(requestId);
        return next;
      });
      setReconcilingDelivery(false);
      setError(null);
      return;
    }
    if (unconfirmedPending === null) return;
    // A queued message that made this send keeps its text but gives up the
    // uncertain delivery with it, so the member can retry or remove it.
    if (unconfirmedPending.deliveryId !== undefined) {
      const released = failQueuedDelivery(queuedRef.current, unconfirmedPending.deliveryId);
      if (released !== queuedRef.current) {
        queuedRef.current = released;
        setQueued(released);
      }
    }
    const dismissesPrimaryPending =
      pendingSentRef.current !== null
      && samePendingChatMessage(pendingSentRef.current, unconfirmedPending);
    if (dismissesPrimaryPending) {
      clearPendingChatMessage(pendingKeyRef.current, draftKey);
      setPendingSent(null);
    } else {
      clearRetainedPendingChatMessage(pendingKeyRef.current, unconfirmedPending);
      setRetainedPendingSentState((current) =>
        current.filter((pending) => !samePendingChatMessage(pending, unconfirmedPending))
      );
    }
    setReconcilingDelivery(false);
    setUnconfirmedPending(null);
    if (dismissesPrimaryPending) {
      setRestoredPendingActive(false);
      setReconnecting(false);
    }
  }, [draftKey, keepQuestionBatches, setPendingSent, setReconnecting, unconfirmedPending, unconfirmedQuestionBatch]);
  const pendingDraftAttemptAccepted = useMemo(() => {
    const attempt = pendingDraftAttemptRef.current;
    return attempt !== null && receiptHydrations.some((candidate) =>
      pendingDraftAttemptReceived(candidate, attempt)
    );
  }, [receiptHydrations]);
  useEffect(() => {
    const attempt = pendingDraftAttemptRef.current;
    if (!pendingDraftAttemptAccepted || attempt === null) return;
    clearPendingDraftAttempt(pendingKeyRef.current, attempt.deliveryId);
  }, [pendingDraftAttemptAccepted]);
  /**
   * Eve accepting the queued send moves it into the transcript immediately.
   * The durable queue entry is removed by the send promise just afterwards,
   * but it must not remain visible as queued during that accepted render.
   */
  const unacceptedQueued = useMemo(
    () => queued.filter((message) =>
      !receiptHydrations.some((candidate) =>
        queuedDeliveryAccepted(message, candidate, historicalMessages)
      )
    ),
    [historicalMessages, queued, receiptHydrations]
  );
  useEffect(() => {
    const next = queuedRef.current.filter((message) =>
      !receiptHydrations.some((candidate) =>
        queuedDeliveryAccepted(message, candidate, historicalMessages)
      )
    );
    if (next.length === queuedRef.current.length) return;
    queuedRef.current = next;
    setQueued(next);
  }, [historicalMessages, receiptHydrations]);
  // A retried row is the one its new send's echo retires, so a sibling failed
  // send with the same text keeps its Retry.
  const [retriedFailedMessageIds, setRetriedFailedMessageIds] = useState<ReadonlySet<string>>(new Set());
  const rejectedTextScope = JSON.stringify([tenantKey, clerkUserId, draftKey, executionGeneration]);
  const [rejectedTextState, setRejectedTextState] = useState<{ scope: string; messages: readonly EveMessage[] } | null>(null);
  const rejectedTextMessages = rejectedTextState?.scope === rejectedTextScope ? rejectedTextState.messages : undefined;
  const { messages: displayedMessages, unconfirmedMessageIds } = useMemo(() => {
    const pendingMessages: PendingChatMessage[] = [];
    // Pending copies restored with this page wait for its first history page.
    const historyUnread = historicalMessages.length === 0 && historyLoading === "initial";
    const awaitsHistory = (pending: PendingChatMessage) => pendingAwaitsHistory(pending, restoredPending, historyUnread);
    // Until acceptance, the queue owns its pending copy and recovery controls.
    // This also applies to retained copies and uncertain sends after remount.
    const queueOwns = (pending: PendingChatMessage) => unacceptedQueued.some(message =>
      message.delivery !== undefined && samePendingChatMessage(message.delivery, pending));
    for (const pending of retainedPendingSentState) {
      if (!queueOwns(pending) && !awaitsHistory(pending) && !storedPendingMessage(historicalMessages, pending)) pendingMessages.push(pending);
    }
    if (
      pendingSent !== null
      && !pendingIsStored
      && !queueOwns(pendingSent)
      && !awaitsHistory(pendingSent)
      && !retainedPendingSentState.some((retained) => samePendingChatMessage(retained, pendingSent))
    ) pendingMessages.push(pendingSent);
    const displayed = composeRecoveredTranscript(historicalMessages, rejectedTextMessages === undefined ? messages : [...messages, ...rejectedTextMessages], pendingMessages,
      (pending) => pending.deliveryId === undefined ? undefined : deliveryImagePreviews(pending.deliveryId),
      retriedFailedMessageIds);
    return { messages: displayed, unconfirmedMessageIds: unconfirmedTranscriptMessageIds(displayed, unconfirmedPending) };
  }, [historyLoading, historicalMessages, messages, pendingIsStored, restoredPending, pendingSent, retainedPendingSentState, rejectedTextMessages, retriedFailedMessageIds, unacceptedQueued, unconfirmedPending]);
  const acceptedPendingDeliveryId = pendingIsReplayed || pendingIsCompleted || pendingIsStored ? pendingSent?.deliveryId : undefined;
  const acceptedPendingIsAgent = pendingSent?.agentInvocation === true;
  const settledAgentMentionReceipt = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingIsStored || pendingSent?.agentInvocation !== true || agentMentionReceipt === null) return;
    const receipt = `${agentMentionReceipt.sessionId}:${agentMentionReceipt.deliveryId}`;
    if (settledAgentMentionReceipt.current === receipt) return;
    settledAgentMentionReceipt.current = receipt;
    for (const draft of readPendingDraftChats(tenantKey)) {
      if (draft.message.agentInvocation === true && draft.message.deliveryId === pendingSent.deliveryId) {
        clearPendingChatMessage(draft.draftKey);
      }
    }
    onSessionStarted(agentMentionReceipt.sessionId);
  }, [agentMentionReceipt, onSessionStarted, pendingIsStored, pendingSent, tenantKey]);
  const pendingTurnSettled = pendingSent !== null && receiptHydrations.some((candidate) =>
    pendingMessageReceived(candidate, pendingSent)
    && pendingTurnFollowStreamIndex(candidate, pendingSent) === undefined
  );
  useEffect(() => {
    if (acceptedPendingDeliveryId !== undefined) {
      void Promise.allSettled([fileDraft?.settle(acceptedPendingDeliveryId, "accepted"),
        ...(acceptedPendingIsAgent ? [fileDraft?.settle(`agent-mention:${acceptedPendingDeliveryId}`, "accepted")] : [])]);
    }
  }, [acceptedPendingDeliveryId, acceptedPendingIsAgent, fileDraft?.settle]);
  useEffect(() => {
    if (!pendingIsReplayed && !pendingIsCompleted && !pendingIsStored) return;
    // A compact history page can briefly contain the prompt before a later
    // page or repair refresh replaces it. Keep the safety copy until the
    // history read has settled, so that transient projection gaps cannot erase
    // the only copy that can restore the prompt after a reload.
    if (pendingIsStored && historyStatus === "loading") return;
    setRestoredPendingActive(false);
    if (pendingSent !== null && (pendingIsReplayed || pendingIsCompleted) && !pendingIsStored) {
      const completed = pendingIsCompleted || pendingTurnSettled;
      const replayedPending = completed ? { ...pendingSent, settled: true as const } : pendingSent;
      keepPendingChatMessage(pendingKeyRef.current, replayedPending);
      setRetainedPendingSentState((current) => {
        const existing = current.findIndex((retained) => samePendingChatMessage(retained, pendingSent));
        if (existing < 0) return [...current, replayedPending];
        if (current[existing] === replayedPending || (completed && current[existing]?.settled === true)) return current;
        return current.map((retained, index) => index === existing ? replayedPending : retained);
      });
      keepRetainedPendingChatMessage(pendingKeyRef.current, replayedPending);
      if (pendingSent.previousUserMessageId === undefined) {
        clearPendingChatMessage(pendingKeyRef.current, draftKey);
        setPendingSent(null);
        return;
      }
      // A navigation can outlive this mount after receiving Eve's receipt.
      // Keep the durable copy until compact history can restore it by itself.
      return;
    }
    // A remount may still need the safety copy for display, but completed
    // history has confirmed it. Reopening must not replay it as a pending send.
    if (pendingSent !== null && pendingIsStored && historyStatus === undefined) {
      keepPendingChatMessage(pendingKeyRef.current, { ...pendingSent, settled: true });
    }
    setPendingSent(null);
  }, [draftKey, historyStatus, pendingIsCompleted, pendingIsReplayed, pendingIsStored, pendingSent, pendingTurnSettled, setPendingSent]);
  useEffect(() => {
    const stored = retainedPendingSentState.filter((pending) =>
      storedPendingMessage(historicalMessages, pending)
    );
    const received = retainedPendingSentState.flatMap((pending) => {
      if (stored.includes(pending)) return [];
      const turnId = receiptHydrations.map((candidate) => pendingMessageReceivedTurnId(candidate, pending))
        .find((candidate) => candidate !== undefined) ?? (pending.unconfirmed !== true ? pending.turnId : undefined);
      if (turnId === undefined) return [];
      const completed = receiptHydrations.some((candidate) => pendingTurnCompleted(candidate, { ...pending, turnId, unconfirmed: undefined })
        || (pendingMessageReceived(candidate, pending) && pendingTurnFollowStreamIndex(candidate, pending) === undefined));
      if (pending.turnId === turnId && pending.unconfirmed !== true && (!completed || pending.settled === true)) return [];
      return [{ ...pending, turnId, unconfirmed: undefined, ...(completed ? { settled: true } : {}) }];
    });
    if (stored.length === 0 && received.length === 0) return;
    for (const pending of received) {
      keepRetainedPendingChatMessage(pendingKeyRef.current, pending);
    }
    for (const pending of stored) {
      clearRetainedPendingChatMessage(pendingKeyRef.current, pending);
    }
    setRetainedPendingSentState((current) =>
      current.filter((pending) =>
        !stored.some((candidate) => samePendingChatMessage(candidate, pending))
      ).map((pending) => {
        const accepted = received.find((candidate) => samePendingChatMessage(candidate, pending));
        return accepted === undefined ? pending : {
          ...pending, turnId: accepted.turnId, unconfirmed: undefined,
          ...(accepted.settled === true ? { settled: true } : {})
        };
      })
    );
  }, [historicalMessages, receiptHydrations, retainedPendingSentState]);
  /**
   * Answers eve already resolved into the stream, merged over this browser's
   * own copy. `answeredRequests` is emptied on reload once the pending batch
   * was confirmed, but `input.resolved` replays every time, so the durable
   * event wins the same request id and still writes the answer onto the part.
   */
  const runtimeResolvedAnswers = useMemo(() => resolvedInputResponses(sessionEvents), [sessionEvents]);
  useEffect(() => {
    if (sendingClarifyingQuestions.length === 0) return;
    const settled = new Set(sessionEvents.flatMap(event => event.type === "input.resolved"
      ? event.data.resolutions.map(resolution => resolution.requestId) : []));
    setSendingClarifyingQuestions(current => {
      const pending = current.filter(question => !settled.has(question.toolMetadata?.eve?.inputRequest?.requestId ?? ""));
      return pending.length === current.length ? current : pending;
    });
  }, [sendingClarifyingQuestions, sessionEvents]);
  const resolvedAnswers = useMemo(() => {
    if (runtimeResolvedAnswers.size === 0) return answeredRequests;
    const merged = new Map(answeredRequests);
    for (const [requestId, response] of runtimeResolvedAnswers) merged.set(requestId, response);
    return merged;
  }, [answeredRequests, runtimeResolvedAnswers]);
  const resolvedAnswersRef = useRef(resolvedAnswers);
  resolvedAnswersRef.current = resolvedAnswers;
  const displayMessages = useMemo(() => {
    const visible = displayedMessages.filter((message) => !retriedFailedMessageIds.has(message.id));
    const retained = retainAnsweredQuestions(dedupeTranscriptMessages(visible), resolvedAnswers, retainedInputQuestions);
    return withLocalInputResponses(retained, resolvedAnswers);
  }, [resolvedAnswers, displayedMessages, retainedInputQuestions, retriedFailedMessageIds]);
  // A rendered delivery and its durable queue record can advance separately.
  // Keep the safety record until acceptance is proven, but let its transcript
  // row own the display as soon as the same delivery is visible there.
  const visibleQueued = useMemo(() => {
    const visibleDeliveryIds = new Set(displayMessages.filter(message => message.role === "user")
      .flatMap(messageDeliveryIds));
    return unacceptedQueued.filter(message => message.delivery?.deliveryId === undefined
      || !(visibleDeliveryIds.has(message.delivery.deliveryId)
        || message.delivery.eveDeliveryId !== undefined && visibleDeliveryIds.has(message.delivery.eveDeliveryId)));
  }, [displayMessages, unacceptedQueued]);
  useEffect(() => {
    const awaiting = pendingClarifyingResponsesAwaitingHistory(pendingQuestionBatches, historicalMessages, sessionEvents);
    // The retained list can keep its length while a batch is demoted out of
    // the unconfirmed reconcile, so identity, not count, decides the write.
    if (
      awaiting.length !== pendingQuestionBatches.length
      || awaiting.some((batch, index) => batch !== pendingQuestionBatches[index])
    ) keepQuestionBatches(awaiting);
  }, [historicalMessages, keepQuestionBatches, pendingQuestionBatches, sessionEvents]);
  useEffect(() => {
    setRetainedInputQuestions((current) => pruneRetainedInputQuestions(current, historicalMessages, resolvedAnswers));
  }, [resolvedAnswers, historicalMessages]);
  /**
   * Stored turns from this live session are history for rendering, but an input
   * request inside one is still runtime control state. Prior-session messages
   * cannot be answered by this session and remain display-only.
   */
  const inputRequestMessages = useMemo(() => {
    const priorIds = new Set(continuationMessages.map((message) => message.id));
    const currentStored = historicalMessages.filter((message) => !priorIds.has(message.id));
    const storedById = new Map(currentStored.map((message) => [message.id, message]));
    const liveById = new Map(messages.map((message) => [message.id, message]));
    // Late receipts can trail a newer assistant in either replay path. Controls
    // need the same registered turn order and deduplication as the transcript.
    return prependHistoricalMessages([], [
      ...currentStored.filter((stored) => {
        const live = liveById.get(stored.id);
        return live === undefined || settledInputRequestCount(stored) > settledInputRequestCount(live);
      }),
      ...messages.filter((live) => {
        const stored = storedById.get(live.id);
        return stored === undefined || settledInputRequestCount(live) >= settledInputRequestCount(stored);
      })
    ]);
  }, [continuationMessages, historicalMessages, messages]);
  /**
   * The conversation the live session's own history has never seen: retired
   * sessions' events, replayed for the transcript but absent from the fresh
   * session's world. Client context is per-turn and never persisted, so every
   * send carries it, or the model forgets the old conversation on the second
   * message even though the chat still shows it.
   */
  useLayoutEffect(() => {
    const liveIds = new Set(liveMessages.slice(-CHAT_TRACE_MAX_ROWS).map(message => message.id));
    const storedIds = new Set(historicalMessages.slice(-CHAT_TRACE_MAX_ROWS).map(message => message.id));
    const replayIds = new Set(replayed.slice(-CHAT_TRACE_MAX_ROWS).map(message => message.id));
    const continuationIds = new Set(continuationMessages.slice(-CHAT_TRACE_MAX_ROWS).map(message => message.id));
    trace.reconcile(traceMessageRows(displayMessages, message =>
      message.metadata?.optimistic === true ? "pending" : continuationIds.has(message.id) ? "continuation"
        : Number(liveIds.has(message.id)) + Number(storedIds.has(message.id)) + Number(replayIds.has(message.id)) > 1 ? "mixed" : liveIds.has(message.id) ? "live"
        : storedIds.has(message.id) ? "stored" : replayIds.has(message.id) ? "replay" : "unknown"), {
      source: source === "merged" ? "mixed" : source, running, stream_index: agent.session?.streamIndex ?? hydration.session.streamIndex,
      message_count: displayMessages.length, live_count: liveMessages.length, stored_count: historicalMessages.length, replay_count: replayed.length,
      truncated: displayMessages.length > CHAT_TRACE_MAX_ROWS, rows_omitted: Math.max(0, displayMessages.length - CHAT_TRACE_MAX_ROWS)
    });
  }, [displayMessages, liveMessages, historicalMessages, replayed, continuationMessages, source, running, agent.session?.streamIndex, hydration.session.streamIndex, trace]);
  const priorContext = useMemo(() => {
    if (preparedSourceContext !== undefined) return preparedSourceContext ?? undefined;
    const priorCount = sendContextHydration.priorCount ?? 0;
    const replayedPriorMessages = priorCount === 0
      ? []
      : projectMessages(sendContextHydration.events.slice(0, priorCount));
    // Before a replacement session exists, every stored message belongs to
    // the dead session. Once Eve mints the replacement, only rows from its
    // trusted prior-session lineage remain external context.
    const storedPriorMessages = preparedContextMessages ?? (continuedFrom !== undefined && sessionId === undefined
      ? historicalMessages
      : continuationMessages);
    return continuationContext(prependHistoricalMessages(storedPriorMessages, replayedPriorMessages));
  }, [
    continuationMessages,
    continuedFrom,
    historicalMessages,
    preparedContextMessages,
    preparedSourceContext,
    sendContextHydration.events,
    sendContextHydration.priorCount,
    sessionId
  ]);
  /**
   * A session the server no longer has, or a rolled-over chat with no fresh
   * session, has nothing to answer into. Its parked questions must not hold
   * the composer; the next message starts a fresh session.
   */
  const unanswerable = abandoned || (continuedFrom !== undefined && sessionId === undefined);
  /**
   * A required input request holds the composer only while the session that
   * asked it can still take the answer: a retired or rolled-over chat's parked
   * questions died with their session, and the composer is how the chat
   * continues.
   */
  const runs = useMemo(() => {
    const live = runsFromEvents(sessionEvents);
    const liveIds = new Set(live.map((run) => run.id));
    return [...historicalRuns.filter((run) => !liveIds.has(run.id)), ...live];
  }, [historicalRuns, sessionEvents]);
  // Only offer an exact retry when this turn failed before producing work.
  // Retrying a turn that already called tools could repeat an external action.
  const lastUserMessage = displayMessages.findLast(message => message.role === "user");
  const failedCodexRun = runs.find(run => run.id === lastUserMessage?.metadata?.turnId
    && run.status === "failed" && typeof run.error === "string" && isPersonalCodexUnavailableFailure(run.error, run.error));
  const retryableCodexMessage = failedCodexRun === undefined || lastUserMessage === undefined
    || lastUserMessage.parts.some(part => part.type !== "text"
      || /<puffle-(?:image|file)\b|\[\[puffle-(?:attachments|drive-files):v1/.test(part.text))
    || displayMessages.some(message => message.role === "assistant" && message.metadata?.turnId === failedCodexRun.id
      && message.parts.some(part => part.type === "dynamic-tool" || part.type === "text" && part.text.trim().length > 0))
    ? undefined : lastUserMessage;
  useEffect(() => { setCodexFailedRunId(failedCodexRun?.id); }, [failedCodexRun?.id]);
  // A failure the transcript answers under its turn is not repeated in the
  // composer, which then only says when a Codex connection is back.
  const transcriptAnswersFailure = runs.some(run => run.id === lastUserMessage?.metadata?.turnId && run.status === "failed");
  const composerNotice = failureNotice !== null && !transcriptAnswersFailure
    ? failureNotice
    : codexConnectionFailure && modelConnectionAvailable && codexFailedRunId !== dismissedCodexRunId
      ? PERSONAL_CODEX_UNAVAILABLE_MESSAGE
      : null;
  const approvalDeadlines = useMemo(() => pendingApprovalDeadlines(sessionEvents), [sessionEvents]);
  const pendingInputRequest = useMemo(
    () => !retired && !unanswerable && requiredInputRequestPending(inputRequestMessages, runs),
    [inputRequestMessages, retired, runs, unanswerable]
  );
  // An approval parks the turn in Eve, but it is still active work from the
  // person's perspective: the same turn resumes as soon as they decide.
  const active = running || pendingInputRequest;
  /**
   * The chat index's terminal status is the same verdict the dead stream
   * cannot give, but it only expires questions through that row's sequence.
   * A new live question can arrive before the chat index catches up.
   */
  const serverRunEnded = useMemo(() => {
    if (serverStatus !== "done" && serverStatus !== "failed" && serverStatus !== "stopped") return false;
    return runningSequenceHint === undefined || !sessionEvents.some((event, index) =>
      index >= (hydration.priorCount ?? 0)
      && event.type === "input.requested"
      && event.data.sequence > runningSequenceHint
      && event.data.requests.some((request) => request.kind === "question")
    );
  }, [hydration.priorCount, runningSequenceHint, serverStatus, sessionEvents]);
  const openClarifyingQuestions = useMemo(
    () => {
      if (retired || unanswerable || serverRunEnded) return [];
      const pending = pendingClarifyingQuestions(inputRequestMessages, runs, sessionEvents);
      return pending.filter((question) => {
        const reqId = question.toolMetadata?.eve?.inputRequest?.requestId;
        return !reqId || !resolvedAnswers.has(reqId);
      });
    },
    [resolvedAnswers, inputRequestMessages, retired, runs, serverRunEnded, sessionEvents, unanswerable]
  );
  const openClarifyingQuestionsRef = useRef(openClarifyingQuestions);
  openClarifyingQuestionsRef.current = openClarifyingQuestions;
  const reconnectingQuestion = openClarifyingQuestions.length > 0 && followed !== undefined;
  const clarifyingQuestionDisabled = accessPending || readAuthError !== undefined || reconnectingQuestion
    || (agentStatus !== "ready" && agentStatus !== "error");
  const clarifyingQuestions = useMemo(() => {
    const open = new Set(openClarifyingQuestions.map((question) =>
      question.toolMetadata?.eve?.inputRequest?.requestId
    ));
    return [
      ...sendingClarifyingQuestions.filter((question) =>
        !open.has(question.toolMetadata?.eve?.inputRequest?.requestId)
      ),
      ...openClarifyingQuestions
    ];
  }, [openClarifyingQuestions, sendingClarifyingQuestions]);
  const unansweredClarifyingQuestions = useMemo(
    () => clarifyingQuestions.filter((question) => {
      const requestId = question.toolMetadata?.eve?.inputRequest?.requestId;
      return requestId === undefined || !resolvedAnswers.has(requestId);
    }),
    [resolvedAnswers, clarifyingQuestions]
  );
  const canShowClarifyingQuestions =
    unansweredClarifyingQuestions.length > 0 && (sessionId ?? continuedFrom) !== undefined;
  const allClarifyingQuestionsCollapsed =
    unansweredClarifyingQuestions.length > 0 && unansweredClarifyingQuestions.every((question) => {
      const requestId = question.toolMetadata?.eve?.inputRequest?.requestId;
      return requestId !== undefined && collapsedClarifyingRequestIds.has(requestId);
    });
  // respond() follows the whole resumed turn. Only its input receipts, not
  // the optimistic answer copy, release the controls before that turn ends.
  const clarificationAnswerSending = sendingClarifyingQuestions.some((question) => {
    const requestId = question.toolMetadata?.eve?.inputRequest?.requestId;
    return requestId === undefined || !runtimeResolvedAnswers.has(requestId);
  });
  const clarificationOwnsComposer =
    canShowClarifyingQuestions && !clarificationAnswerSending && !allClarifyingQuestionsCollapsed;
  // Keep the composer mounted after an answer dismisses its card, but disable
  // sends until Eve accepts the in-flight clarification response.
  const composerPendingInputRequest = !clarificationAnswerSending && !retired && !unanswerable
    && requiredInputRequestPending(inputRequestMessages, runs, true);
  /**
   * How long each turn took, so a settled answer can say what the work behind
   * it cost. It comes from the turn boundaries in the stream rather than from a
   * timer in this component, so a chat reopened tomorrow reports the same
   * numbers it did today.
   */
  const seconds = useMemo(() => turnSeconds(sessionEvents), [sessionEvents]);
  // A live turn's "Working for" leaves out the time it sat waiting on the person, as "Worked for" does.
  const waits = useMemo(() => turnWaitMilliseconds(sessionEvents), [sessionEvents]);
  const openWaits = useMemo(() => turnOpenWaitStarts(sessionEvents), [sessionEvents]);
  // Stored rows carry turn-based ids that live event ids never match, so they bring their own times.
  const messageTimestamps = useMemo(() => {
    const live = messageTimestampsFromEvents(sessionEvents);
    return historicalMessageTimestamps === undefined ? live : new Map([...historicalMessageTimestamps, ...live]);
  }, [historicalMessageTimestamps, sessionEvents]);
  const restoredPendingTurnId = restoredPendingActive ? pendingSent?.turnId : undefined;
  // A page cut inside a running turn holds none of that turn's start, so the
  // turn it is inside comes from the hydration and the sequence from its events.
  // A pending safety row can be the only remaining owner when a bounded replay
  // began after `turn.started`, so its accepted turn id is the fallback handle
  // that lets the settlement probe release a stream which missed its boundary.
  const runningSequence = useMemo(() => runningTurnSequence(
    sessionEvents,
    hydrationLiveTurnId({ ...hydration, events: sessionEvents }) ?? restoredPendingTurnId
  ) ?? (running ? runningSequenceHint : undefined), [
    hydration,
    restoredPendingTurnId,
    running,
    runningSequenceHint,
    sessionEvents
  ]);
  // Held turns are idle for the composer but still own a durable sequence
  // that can settle while this browser's stream is disconnected.
  const heldSequence = useMemo(() => {
    if (!heldOnInput) return undefined;
    for (let index = sessionEvents.length - 1; index >= 0; index--) {
      const event = sessionEvents[index];
      if (event?.type === "turn.waiting" && event.data.on === "input") return event.data.sequence;
    }
    return undefined;
  }, [heldOnInput, sessionEvents]);
  runningSequenceRef.current = runningSequence;
  const { ratings: storedRatings, rate } = useAnswerRatings(sessionId ?? continuedFrom);
  /**
   * A rolled-over chat renders the dead session's answers under ids qualified
   * with that session, while the ratings left when it was alive are stored
   * under the bare ids it rendered then. Until `continueChat` re-keys them
   * durably, the qualification happens here so the thumbs stay lit.
   */
  const ratings = useMemo(() => {
    if (continuedFrom === undefined || sessionId !== undefined) return storedRatings;
    return Object.fromEntries(
      Object.entries(storedRatings).map(([id, rating]) => [
        id.includes("/") ? id : `${continuedFrom}/${id}`,
        rating
      ])
    );
  }, [storedRatings, continuedFrom, sessionId]);
  const { calls: computerUse } = useMemo(() => computerActivity(messages), [messages]);
  const currentComputerActivity = useMemo(() => {
    // Replay can add old tool parts during a new reply. Only the running
    // turn can drive a screen. Before its durable sequence arrives, the
    // latest user message bounds the live turn.
    const currentMessages = runningSequence === undefined
      ? messages.slice(messages.findLastIndex((message) => message.role === "user") + 1)
      : messages.filter((message) => transcriptMessageSequence(message) === runningSequence
        && transcriptMessageSessionId(message) === surfaceSessionId);
    const callIds = currentMessages.flatMap((message) => message.parts.flatMap((part) =>
      part.type === "dynamic-tool" && (part.toolName === "browser" || part.toolName === "computer")
        ? [`${surfaceSessionId}/${part.toolCallId}`] : []));
    return { ...computerActivity(currentMessages), callIds };
  }, [messages, runningSequence, surfaceSessionId]);
  const computerTool = currentComputerActivity.tool;
  const signInRequest = useMemo(() => browserSignInRequest(displayMessages), [displayMessages]);
  const privateInputKey = useMemo(() => privateInputProbe(displayMessages), [displayMessages]);
  const browserClosed = useMemo(() => {
    const priorIds = new Set(continuationMessages.map((message) => message.id));
    return computerActivity(displayMessages.filter((message) => !priorIds.has(message.id))).browserClosed;
  }, [continuationMessages, displayMessages]);
  /**
   * Calls already observed, including ones behind a closed pane. Stable call
   * ids distinguish new work from late history and repeated result updates.
   */
  const seenComputerCalls = useRef(new Set<string>());
  const driving = running && currentComputerActivity.calls > 0;
  const title = paneTitle ?? chatTitle;
  /**
   * Only a turn worth telling you about gets a word in the header: a chat that
   * is doing nothing is the normal case, and labelling that "idle" reads as
   * machinery rather than as a chat. A turn that ended badly still says so,
   * since a failure nobody mentions is a chat that just stopped answering.
   */
  // A turn parked on required input is waiting on the person, not working:
  // the header says so plainly instead of spinning as though the model were
  // still going. The same is true of a card a turn left unanswered when it
  // ended: the chat is still blocked on the person, so it keeps saying so
  // until they answer or move on. The server-side status carries the kinds of
  // wait the local cards do not, like a connection card an ended turn left
  // pending, so its waiting state surfaces the same chip. A locally observed
  // new turn outranks the stale index row: the moment a send goes out the
  // server-side waiting no longer describes this chat. A question or approval
  // card already says what it needs, so only a server-side wait gets a header.
  const questionWaiting = composerPendingInputRequest
    || (unansweredClarifyingQuestions.length > 0 && !clarificationAnswerSending);
  const serverInputResolved = useMemo(() => {
    const currentEvents = hydration.priorCount ? sessionEvents.slice(hydration.priorCount) : sessionEvents;
    return serverInputWaitResolved(currentEvents, runningSequenceHint)
      || projectedDenialSettlesWait(inputRequestMessages, currentEvents, sessionId, runningSequenceHint);
  }, [hydration.priorCount, inputRequestMessages, runningSequenceHint, sessionEvents, sessionId]);
  const serverWaitCancelled = serverWaiting && runningSequenceHint !== undefined && sessionEvents.some((event, index) =>
    index >= (hydration.priorCount ?? 0) && event.type === "turn.cancelled" && event.data.sequence >= runningSequenceHint);
  const serverWaitingForYou = serverWaiting && !observedRunning && !serverInputResolved && !serverWaitCancelled;
  const waitingForYou = questionWaiting || serverWaitingForYou;
  const statusLabel = reconnecting && active
    ? "reconnecting"
    : waitingForYou
      ? (questionWaiting && !serverWaitingForYou ? null : "waiting for you")
    : abandoned
      ? "stopped"
      : null;
  /** A new chat opens on the composer itself, centred, rather than on an empty transcript. */
  const empty = newChatOpeningVisible(displayMessages, active, sessionId, continuedFrom);

  /**
   * Cancellation is cooperative: eve takes the request at once and the turn
   * ends at its next checkpoint, so a tool step that is still running keeps the
   * turn alive for as long as it takes. A cancel that has gone unanswered for a
   * while is therefore asked again rather than given up on. Eve still holding
   * the turn means it is still stopping, and the wait goes on; eve answering
   * that it has no active turn means the run is gone and nothing will ever end
   * it, which is the one case the chat calls the turn lost.
   */
  const [cancelChecks, setCancelChecks] = useState(0);
  // An interrupted cancellation can leave a named unfinished turn before an
  // idle boundary. Stop still targets that exact turn, never a newer hinted
  // turn whose identity this tab has not received yet.
  const idleStopTurnId = inheritedRunning && !initialReplayPending && hydration.session.waiting === true
    && runningSequenceHint !== undefined
    ? runs.findLast(run => run.status === "running" && runningTurnSequence(sessionEvents, run.id) === runningSequenceHint)?.id
    : undefined;
  const stopTurnId = useMemo(() => followed ?? hydrationLiveTurnId({ ...hydration, events: sessionEvents }, { includeInputWait: true }) ?? idleStopTurnId,
    [followed, hydration, sessionEvents, idleStopTurnId]);
  // Resumed approval work has an empty turn id; its events still carry the sequence.
  const stopSequence = useMemo(() => stopTurnId === undefined ? undefined : runningTurnSequence(sessionEvents, stopTurnId),
    [sessionEvents, stopTurnId]);
  const stoppedRunFinished = runs.some((run) => run.id === stoppedTurnIdRef.current && run.status !== "running");
  const cancellingRef = useRef(cancelling);
  cancellingRef.current = cancelling;
  const recheckCancelRef = useRef<() => Promise<CancelSessionResult["status"]>>(() => Promise.resolve("accepted"));
  recheckCancelRef.current = () => sessionId === undefined
    ? Promise.resolve("no_active_turn")
    : cancelTurn(sessionId, stoppedTurnIdRef.current ?? followed ?? turnIdRef.current, getToken);
  useEffect(() => {
    if (!cancelling) return;
    if (!running || stoppedRunFinished) {
      stoppedTurnIdRef.current = undefined;
      setStoppedMessages(null);
      setCancelling(false);
      return;
    }
    // A new chat cannot be cancelled until Eve identifies its first turn.
    // In particular, lack of a session id is not evidence of a lost turn.
    if (sessionId === undefined || stoppedTurnIdRef.current === undefined) return;
    const attempt = stopAttemptRef.current;
    const timer = setTimeout(() => {
      void recheckCancelRef.current()
        .then((status) => {
          if (!cancellingRef.current || attempt !== stopAttemptRef.current) return;
          if (status !== "no_active_turn") {
            setCancelChecks((count) => count + 1);
            return;
          }
          setCancelling(false);
          setStalled(true);
          setAbandoned(true);
        })
        .catch(() => {
          if (cancellingRef.current && attempt === stopAttemptRef.current) setCancelChecks((count) => count + 1);
        });
    }, STALLED_CANCEL_MS);
    return () => clearTimeout(timer);
  }, [cancelChecks, cancelling, running, sessionId, stoppedRunFinished]);

  /**
   * The stream client retries from its cursor, while this independent probe
   * explains a real connection loss and catches the case where the durable
   * turn settled but its boundary never reached this browser. Keep checking
   * while a live turn is parked on input too: it can expire or be cancelled
   * elsewhere without sending another model event. Replaying that durable
   * tail is safe because event ids are deduplicated by Eve.
   */
  useEffect(() => {
    if ((!running && (!heldOnInput || abandoned)) || readAuthError !== undefined) {
      failedProbeCountRef.current = 0;
      lostStreamOutageRef.current = false;
      setReconnecting(false);
      return;
    }
    failedProbeCountRef.current = 0;
    let live = true;
    const stopped = new AbortController();
    const disconnected = () => {
      // One bounded tail read can time out while the live stream is healthy.
      failedProbeCountRef.current += 1;
      if (followingLostStreamRef.current) lostStreamOutageRef.current = true;
      if (failedProbeCountRef.current >= 2) setReconnecting(true);
    };
    const connected = () => {
      failedProbeCountRef.current = 0;
      setReconnecting(false);
    };
    // The shell's follow of a lost stream can end in the same outage, or fail
    // on its own. Once the chat is reachable, follow the running turn anew.
    const followAfterOutage = () => {
      if (!followingLostStreamRef.current || !lostStreamOutageRef.current || sessionId === undefined) return;
      lostStreamOutageRef.current = false;
      replayRequestedRef.current(draftKey, sessionId, recoveryHydrationRef.current);
    };
    const offline = () => {
      failedProbeCountRef.current = 2;
      if (followingLostStreamRef.current) lostStreamOutageRef.current = true;
      setReconnecting(true);
    };
    const probe = async () => {
      if (probeInFlightRef.current || sessionId === undefined) return;
      if (!navigator.onLine) {
        offline();
        return;
      }
      probeInFlightRef.current = true;
      try {
        try {
          await checkEveConnection(
            getToken,
            AbortSignal.any([stopped.signal, AbortSignal.timeout(LIVE_TURN_PROBE_TIMEOUT_MS)])
          );
        } catch (cause) {
          if (live && !stopReadForAuth(cause)) disconnected();
          return;
        }
        if (!live) return;
        const minimumSequence = Math.max(
          runningSequence ?? -1,
          heldSequence ?? -1,
          pendingQuestionBatches[0]?.minimumSequence ?? -1
        );
        if (minimumSequence < 0) {
          connected();
          followAfterOutage();
          return;
        }
        let settled: SettledRunStatus | null;
        try {
          settled = await readSettledRunStatus(sessionId, minimumSequence, getToken, {
            requireSessionBoundary: true,
            recovery: runStatusRecovery,
            signal: stopped.signal
          });
        } catch (cause) {
          // The health endpoint can respond while the authenticated session
          // stream cannot reach its database. That is still a lost chat
          // connection, even though the HTTP process itself is alive.
          if (live && !stopReadForAuth(cause)) disconnected();
          return;
        }
        if (!live) return;
        connected();
        if (settled === null) {
          followAfterOutage();
          return;
        }
        // The binding has no local-only abort since eve 0.38: `cancel()` asks
        // the runtime to cancel a durable turn, and this turn is one the probe
        // just read as settled. Asking for the replay drops this render, and
        // the stream the settled turn left open goes with it.
        replayRequestedRef.current(draftKey, sessionId, withRecoveredRunBoundary(recoveryHydrationRef.current, settled), settled.sequence);
      } finally {
        probeInFlightRef.current = false;
      }
    };
    const online = () => void probe();
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    const timer = window.setInterval(() => void probe(), LIVE_TURN_PROBE_MS);
    if (!navigator.onLine) offline();
    return () => {
      live = false;
      stopped.abort();
      window.clearInterval(timer);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
    };
  }, [abandoned, draftKey, getToken, heldOnInput, heldSequence, pendingQuestionBatches, running, runningSequence, runStatusRecovery, sessionId, readAuthError, stopReadForAuth]);

  /**
   * A chat that rolled over reports its fresh session as a continuation of the
   * one it outlived, so the shell re-keys the existing chat row instead of
   * filing the send as a new chat.
   */
  const lastSessionRef = useRef(hydration.session.sessionId ?? continuedFrom);
  useEffect(() => {
    if (sessionId === undefined) return;
    const previous = lastSessionRef.current;
    lastSessionRef.current = sessionId;
    if (previous !== undefined && previous !== sessionId) onSessionContinued(previous, sessionId);
    else if (previous === undefined) onSessionStarted(sessionId);
  }, [sessionId, onSessionStarted, onSessionContinued]);

  /**
   * A session that can take no more messages is not the end of the chat. Told
   * once, with the transcript as this workspace holds it, so the shell can
   * remount on a rolled-over hydration whose next message starts fresh.
   */
  const diedRef = useRef(false);
  useEffect(() => {
    if (!execution.ready || !retired || sessionId === undefined || diedRef.current) return;
    diedRef.current = true;
    onChatDied(sessionId, [...sendContextHydration.events, ...agent.events]);
  }, [execution.ready, retired, sessionId, onChatDied, sendContextHydration.events, agent.events]);

  /** Report observed state changes without claiming that unmount ended the turn. */
  useEffect(() => {
    if (sending && !previousSending.current) sendingStartedHere.current = true;
    if (!sending) sendingStartedHere.current = false;
    previousSending.current = sending;
  }, [sending]);

  useEffect(() => {
    if (!observedRunning) return;
    witnessedRunning.current = true;
    if (runningSequenceHint !== undefined) {
      witnessedRunningSequence.current = Math.max(
        witnessedRunningSequence.current ?? -1,
        runningSequenceHint
      );
    }
  }, [observedRunning, runningSequenceHint]);

  const reportedSessionId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!execution.ready || sessionId === undefined) return;
    if (reportedSessionId.current !== undefined && reportedSessionId.current !== sessionId) {
      onRunningChange(reportedSessionId.current, false);
    }
    reportedSessionId.current = sessionId;
    if (observedRunning) onRunningChange(sessionId, true, sendingStartedHere.current, awaitingAcceptance ? undefined : runningSequence);
    else if (!inheritedRunning) onRunningChange(sessionId, false);
  }, [awaitingAcceptance, execution.ready, inheritedRunning, observedRunning, onRunningChange, runningSequence, sessionId]);

  const openRightPane = useCallback((pane: "computer") => {
    if (rightPaneTimer.current !== null) { clearTimeout(rightPaneTimer.current); rightPaneTimer.current = null; }
    setRightPaneAnimate(rightPaneCurrent.current === null);
    setRightPaneClosing(false);
    rightPaneCurrent.current = pane;
    setRightPane(pane);
  }, []);
  const registerComputerActivity = useCallback(() => {
    if (readOnly || surfaceSessionId === undefined && continuedFrom === undefined) return;
    // On a phone the pane covers the chat, so the turn must not take the composer and Stop away.
    if (typeof window !== "undefined" && window.matchMedia?.(PHONE_PANE_QUERY).matches) return;
    if (rightPaneCurrent.current !== "computer") {
      // A turn opened the pane, not a header button, so the pane follows the turn's own screen.
      setPaneScreen((current) => ({ screen: null, request: current.request }));
      openRightPane("computer");
    }
  }, [continuedFrom, openRightPane, readOnly, surfaceSessionId]);
  const closeRightPane = useCallback(() => {
    if (rightPane === null || rightPaneClosing) return;
    setRightPaneClosing(true);
    rightPaneTimer.current = setTimeout(() => { rightPaneTimer.current = null; rightPaneCurrent.current = null; setRightPane(null); setRightPaneClosing(false); }, 180);
  }, [rightPane, rightPaneClosing]);
  const dismissRightPane = useCallback(() => {
    closeRightPane();
  }, [closeRightPane]);
  useEffect(() => () => { if (rightPaneTimer.current !== null) clearTimeout(rightPaneTimer.current); }, []);

  useEffect(() => {
    let newCall = false;
    for (const id of currentComputerActivity.callIds) {
      if (!seenComputerCalls.current.has(id)) newCall = true;
      seenComputerCalls.current.add(id);
    }
    if (running && newCall) registerComputerActivity();
  }, [currentComputerActivity, registerComputerActivity, running]);

  const computerOpen = rightPane === "computer" && !rightPaneClosing;
  const openScreen = computerOpen ? shownScreen ?? paneScreen.screen ?? "vm" : null;
  const toggleComputer = useCallback(() => {
    if (readOnly) return;
    if (computerOpen) { dismissRightPane(); return; }
    setPaneScreen((current) => ({ screen: lastShownScreen.current ?? current.screen ?? "vm", request: current.request + 1 }));
    openRightPane("computer");
  }, [computerOpen, dismissRightPane, openRightPane, readOnly]);
  const showPaneScreen = useCallback((screen: "browser" | "vm") => {
    if (readOnly) return;
    if (computerOpen && openScreen === screen) { dismissRightPane(); return; }
    setPaneScreen(current => ({ screen, request: current.request + 1 }));
    openRightPane("computer");
  }, [computerOpen, dismissRightPane, openRightPane, openScreen, readOnly]);
  const browserLoginChanged = useCallback((show: boolean) => {
    setBrowserLoginRevision(value => value + 1);
    if (show) {
      setPaneScreen(current => ({ screen: "browser", request: current.request + 1 }));
      openRightPane("computer");
    }
  }, [openRightPane]);

  /** Stopping a turn belongs to the composer's send button, where the turn was sent from. */
  const stop = useCallback(() => {
    if (cancellingRef.current) return;
    queuePausedRef.current = true;
    setQueuePaused(true);
    const paused = pauseQueued(queuedRef.current);
    queuedRef.current = paused;
    setQueued(paused);
    const pauseSaved = paused.length === 0 || keepQueue(queueKey, paused);
    cancellingRef.current = true;
    stoppedTurnIdRef.current = undefined;
    stopAttemptRef.current += 1;
    setError(pauseSaved ? null : "The queue is paused on this page, but saving the pause failed. Keep this page open.");
    // The frozen copy keeps each message's identity, so its work stays the same row.
    setStoppedMessages(displayMessages.map((message) => copyTranscriptIdentity(message, {
      ...message,
      parts: message.parts.map((part) => part.type === "text" || part.type === "reasoning"
        ? { ...part, state: "done" as const }
        : part)
    })));
    setCancelling(true);
    experience.cancelled();
  }, [displayMessages, experience, queueKey]);

  useEffect(() => {
    if (!cancelling || !running || stoppedRunFinished || stoppedTurnIdRef.current !== undefined || sessionId === undefined || stopTurnId === undefined) return;
    stoppedTurnIdRef.current = stopTurnId;
    setCancelChecks((count) => count + 1);
    const attempt = stopAttemptRef.current;
    // Keep consuming lifecycle events while the visible response is paused.
    // Dispatch once Eve identifies the turn, including an early click made
    // before its session existed. Neither request waits for the other.
    void Promise.allSettled([
      stopChatRun(sessionId, stopSequence),
      cancelTurn(sessionId, stopTurnId, getToken)
    ]).then(([direct, durable]) => {
      if (!mountedRef.current || !cancellingRef.current || attempt !== stopAttemptRef.current) return;
      if (idleStopTurnId !== undefined && direct.status === "fulfilled" && direct.value === "accepted") {
        onReplayRequested(draftKey, sessionId, recoveryHydrationRef.current);
      }
      if (durable.status === "fulfilled") {
        // Cancelling a turn the runtime no longer has a session for is how the
        // console learns that a turn it is following died with its session.
        if (durable.value === "no_active_turn" && (followed !== undefined || idleStopTurnId !== undefined)) setAbandoned(true);
      } else if (direct.status === "rejected" || direct.value === "no_active_turn") {
        // A failed stop must restore the live view and allow another click.
        // Never leave a frozen response claiming cancellation is underway.
        cancellingRef.current = false;
        stoppedTurnIdRef.current = undefined;
        setCancelling(false);
        setStoppedMessages(null);
        setError("Could not stop the response. Please try again.");
      }
    });
  }, [cancelling, draftKey, followed, getToken, idleStopTurnId, onReplayRequested, running, sessionId, stopSequence, stoppedRunFinished, stopTurnId]);

  const visibleMessages = useMemo(() => {
    if (!cancelling || stoppedMessages === null) return displayMessages;
    const targetTurnId = stoppedTurnIdRef.current ?? stopTurnId;
    // Pause only the stopped answer. History and a newly submitted message
    // must remain visible while the server acknowledges this cancellation.
    return displayMessages.flatMap((message) => {
      if (message.role !== "assistant" || message.metadata?.turnId !== targetTurnId) return [message];
      const stopped = stoppedMessages.find((candidate) => candidate.id === message.id);
      return stopped === undefined ? [] : [stopped];
    });
  }, [cancelling, displayMessages, stoppedMessages, stopTurnId]);

  // A finished connector run is the only thing that can create proposals, and
  // the memory pass lands after the turn: once that turn's extraction row
  // exists the proposals for the session are settled and one fetch reflects
  // them, instead of refetching on a blind timer.
  let connectorMemoryActivityAny = false;
  let connectorMemoryLatestTurnId: string | null = null;
  for (const message of visibleMessages) {
    const completedRun = message.parts.some(part =>
      part.type === "dynamic-tool"
      && part.toolName === "run"
      && part.state === "output-available"
      && part.partial !== true
    );
    if (!completedRun) continue;
    connectorMemoryActivityAny = true;
    const turnId = message.metadata?.turnId;
    if (typeof turnId === "string") connectorMemoryLatestTurnId = turnId;
  }
  useEffect(() => {
    setConnectorMemoryProposals(current => (current.length === 0 ? current : []));
  }, [memoryProposalSessionId]);
  useEffect(() => {
    if (memoryProposalSessionId === undefined || !connectorMemoryActivityAny) {
      setConnectorMemoryProposals(current => (current.length === 0 ? current : []));
      return;
    }
    let cancelled = false;
    // Already-decided or older proposals (e.g. a reopened chat) show right
    // away; the poll below is only for the pass still running behind this turn.
    refreshConnectorMemoryProposals();
    const awaitedTurnId = connectorMemoryLatestTurnId;
    const session = memoryProposalSessionId;
    let timer: number | null = null;
    // The extraction row can land before a late proposal write (a replayed or
    // retried pass), so once the awaited run exists a short backoff keeps
    // refreshing proposals instead of fetching once. The checks span the
    // pass window with no more than 20 seconds between them. Hidden tabs
    // skip the fetch; visibilitychange refreshes on return.
    const LATE_PROPOSAL_DELAYS_MS = [2_500, 5_000, 10_000, 15_000, 20_000, 20_000, 20_000, 20_000, 20_000, 20_000];
    const pollExtraction = (attempt: number, graceStep: number) => {
      // ~2.5min bound: the pass itself can take up to two minutes behind the reply.
      if (cancelled || awaitedTurnId === null || attempt > 60) return;
      const delay = graceStep === 0
        ? 2_500
        : LATE_PROPOSAL_DELAYS_MS[Math.min(graceStep, LATE_PROPOSAL_DELAYS_MS.length) - 1]!;
      timer = window.setTimeout(() => {
        timer = null;
        if (graceStep > 0) {
          if (document.visibilityState === "visible") refreshConnectorMemoryProposals();
          if (graceStep < LATE_PROPOSAL_DELAYS_MS.length) pollExtraction(attempt + 1, graceStep + 1);
          return;
        }
        void getMemoryExtractions(session)
          .then(runs => {
            if (cancelled) return;
            pollExtraction(attempt + 1, runs.some(run => run.turnId === awaitedTurnId) ? 1 : 0);
          })
          .catch(() => pollExtraction(attempt + 1, 0));
      }, delay);
    };
    pollExtraction(0, 0);
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refreshConnectorMemoryProposals();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [connectorMemoryActivityAny, connectorMemoryLatestTurnId, memoryProposalSessionId, refreshConnectorMemoryProposals]);

  /**
   * Changes an agent proposed from an `@` mention in this chat. They live on
   * the server, not in this component, so they survive a reload: the card is
   * fetched when a chat that mentioned an agent opens and again whenever a
   * mention run delivers.
   */
  const [agentEditProposals, setAgentEditProposals] = useState<readonly AgentEditProposal[]>([]);
  const [agentEditPending, setAgentEditPending] = useState<string | null>(null);
  // A response for a chat the person already left must not show its cards here.
  const agentEditSessionRef = useRef(sessionId);
  agentEditSessionRef.current = sessionId;
  const refreshAgentEditProposals = useCallback(() => {
    if (sessionId === undefined) {
      setAgentEditProposals([]);
      return;
    }
    void getAgentEditProposals(sessionId)
      .then(proposals => {
        if (agentEditSessionRef.current !== sessionId) return;
        setAgentEditProposals(current => current.length === 0 && proposals.length === 0 ? current : proposals);
      })
      .catch(() => undefined);
  }, [sessionId]);
  // Proposals appear beside a mention or in the agent's approval conversation.
  // Most other chats open without this read. The
  // loaded transcript is one history page, though: when older pages exist the
  // mention may be on one, so those chats read too. The count also re-reads when
  // the transcript grows, which is how a proposal made while this page was
  // closed (or reloaded mid-run) shows up once its reply lands.
  const agentMentionRevision = useMemo(
    () => JSON.stringify(displayMessages.filter(message => message.role === "user" && hasAgentMention(messageText(message)))
      .map(message => message.id)),
    [displayMessages]
  );
  const mentionedAgent = agentMentionRevision !== "[]";
  const mayHaveAgentEdits = mentionedAgent || agentConversation || onLoadEarlierHistory !== undefined;
  const transcriptLength = displayMessages.length;
  useEffect(() => {
    setAgentEditProposals(current => (current.length === 0 ? current : []));
  }, [sessionId]);
  useEffect(() => {
    if (mayHaveAgentEdits) refreshAgentEditProposals();
  }, [mayHaveAgentEdits, refreshAgentEditProposals, transcriptLength]);
  const decideAgentEdit = useCallback(async (proposalId: string, decision: "apply" | "dismiss" | "request_approval") => {
    if (sessionId === undefined) return;
    setAgentEditPending(proposalId);
    try {
      const result = await decideAgentEditProposal(sessionId, proposalId, decision);
      setAgentEditProposals(current => result.status === "approval_requested"
        ? current.map(proposal => proposal.proposalId === proposalId ? { ...proposal, approvalRequested: true } : proposal)
        : current.filter(proposal => proposal.proposalId !== proposalId));
      const message = result.message ?? (result.status === "applied" ? "Done. The agent is updated." : result.status === "approval_requested" ? "Owner approval requested. Nothing has changed yet." : "Change dismissed.");
      showToast(result.confirmationRecorded === false ? `${message} The chat confirmation could not be recorded.` : message, "success");
      if (result.confirmationRecorded) announceChatTerminalActivity({ sessionId, tenantKey });
    } catch (cause) {
      // A stale or refused proposal is no longer pending (or has reopened), so
      // reload what the server still offers and say why in the person's terms.
      refreshAgentEditProposals();
      const detail = cause instanceof ApiError && typeof cause.details?.detail === "string" ? cause.details.detail : null;
      showToast(detail ?? (cause instanceof Error ? cause.message : "The change could not be applied."), "error");
    } finally {
      setAgentEditPending(null);
    }
  }, [refreshAgentEditProposals, sessionId, showToast, tenantKey]);

  /**
   * An `@agent` message detours around the send pipeline entirely: the run it
   * queues delivers its own user-message-plus-answer turn into this chat, so
   * its first request retains a browser receipt until invocation acceptance.
   * A mention that names no agent falls through to an ordinary send.
   */
  const [agentTasks, setAgentTasks] = useState<readonly ChatAgentTask[]>([]);
  const settledMentionLookup = useRef<string | null>(null);
  const [agentTaskRevision, setAgentTaskRevision] = useState(0);
  const agentMentionAttempt = useRef<{ draftKey: string; text: string; clientMessageId: string; sessionId?: string } | null>(null);
  const invokeAgentMention = useCallback(async (text: string, draftSnapshot?: ComposerDraftSnapshot): Promise<boolean> => {
    if (!hasAgentMention(text)) return false;
    if (accessPendingRef.current) throw new Error(CHAT_STILL_OPENING_MESSAGE);
    let targetSessionId = sessionId ?? continuedFrom;
    const newChat = targetSessionId === undefined;
    const firstMention = newChat || pendingSentRef.current?.agentInvocation === true;
    let clientMessageId: string = draftSnapshot?.revision ?? crypto.randomUUID();
    const message = draftSnapshot?.dispatchedText ?? text;
    let draftDeliveryId: string | undefined;
    let outcome: ChatAgentInvocation;
    let dispatched = false;
    try {
      if (unconfirmedDelivery) throw new Error(UNCONFIRMED_DELIVERY_MESSAGE);
      if (newChat) {
        const agents = await listAgents({ fresh: true });
        if (!agents.some(agent => agent.enabled && agentNameMentioned(agent.name, text, agent.legacyName))) return false;
      }
      const restored = pendingSentRef.current;
      if (restored?.text === text && restored.agentInvocation === true && restored.deliveryId) clientMessageId = restored.deliveryId;
      const prior = agentMentionAttempt.current;
      if (prior?.draftKey === draftKey && prior.text === text) clientMessageId = prior.clientMessageId;
      const attempt: NonNullable<typeof agentMentionAttempt.current> = prior?.draftKey === draftKey && prior.text === text
        ? prior : { draftKey, text, clientMessageId };
      agentMentionAttempt.current = attempt;
      if (newChat) {
        const pending: PendingChatMessage = { afterStreamIndex: 0, attachments: [], previousUserMessageId: null,
          text, deliveryId: clientMessageId, agentInvocation: true };
        if (!keepPendingChatMessage(draftKey, pending)) throw new Error("Your check could not be saved safely. Keep this tab open and try again.");
        await onSendStarted?.(draftKey, pending);
        targetSessionId = attempt.sessionId ?? await prepareAgentMentionChat(draftKey, tenantKey);
        attempt.sessionId = targetSessionId;
        if (!keepPendingChatMessage(targetSessionId, { ...pending, sourceSessionId: targetSessionId })) {
          throw new Error("Your check could not be saved safely. Keep this tab open and try again.");
        }
        onSessionIdentified?.(draftKey, targetSessionId);
        // The runtime recorded the verified owner before returning the idle
        // session. Filing it now gives the mention a durable reply destination.
        await saveChat(targetSessionId, null, null);
        if (mountedRef.current) setIndexedSessionId(targetSessionId);
      }
      if (targetSessionId === undefined) throw new Error("The agent's chat could not be opened safely.");
      draftDeliveryId = `agent-mention:${clientMessageId}`;
      if (draftSnapshot !== undefined) {
        await fileDraft?.claim(draftDeliveryId, { ...draftSnapshot, dispatchedText: message });
        await fileDraft?.markDispatched(draftDeliveryId);
      }
      dispatched = true;
      outcome = await invokeChatAgent(targetSessionId, { message, clientMessageId });
    } catch (cause) {
      if (!dispatched) {
        if (draftSnapshot !== undefined && draftDeliveryId !== undefined) await fileDraft?.settle(draftDeliveryId, "rejected").catch(() => undefined);
        throw cause;
      }
      const invocation = await getChatAgentInvocation(targetSessionId!, clientMessageId).catch(() => null);
      if (invocation === null) {
        if (draftSnapshot !== undefined && draftDeliveryId !== undefined) await fileDraft?.settle(draftDeliveryId, "uncertain").catch(() => undefined);
        setError("The agent request could not be confirmed. Check this chat or retry the saved request without starting a duplicate.");
        return true;
      }
      outcome = { kind: "queued", ...invocation };
    }
    if (targetSessionId === undefined) throw new Error("The agent's chat could not be opened safely.");
    if (draftSnapshot !== undefined && draftDeliveryId !== undefined) {
      await fileDraft?.settle(draftDeliveryId, outcome.kind === "queued" ? "accepted" : "rejected").catch(() => undefined);
    }
    if (outcome.kind === "unmatched") {
      if (!newChat) { agentMentionAttempt.current = null; return false; }
      const message = "This agent changed before the check started. Choose the agent again. Your message is saved.";
      setError(message);
      agentMentionAttempt.current = null;
      onSendRejected?.(draftKey, { text, attachments: [] }, clientMessageId, message);
      throw new Error(message);
    }
    if (outcome.kind === "ambiguous") {
      const message = "That mention matches more than one agent. Use the agent's full name.";
      setError(message);
      if (newChat) {
        agentMentionAttempt.current = null;
        onSendRejected?.(draftKey, { text, attachments: [] }, clientMessageId, message);
        throw new Error(message);
      }
      return true;
    }
    setError(null);
    agentMentionAttempt.current = null;
    const originalDraftKeys = readPendingDraftChats(tenantKey)
      .filter(draft => draft.message.agentInvocation === true && draft.message.deliveryId === clientMessageId)
      .map(draft => draft.draftKey);
    for (const key of new Set([targetSessionId, draftKey, ...originalDraftKeys])) {
      const pending = readPendingChatMessage(key);
      if (pending?.agentInvocation === true && pending.deliveryId === clientMessageId) clearPendingChatMessage(key);
    }
    if (pendingSentRef.current?.agentInvocation === true && pendingSentRef.current.deliveryId === clientMessageId) setPendingSent(null);
    if (firstMention) onSessionStarted(targetSessionId);
    if (newChat) {
      // The idle session was created outside the mount-seeded Eve hook.
      // Adopt its real cursor before any ordinary follow-up can be sent.
      replayRequestedRef.current(draftKey, targetSessionId, { events: [], session: { sessionId: targetSessionId, streamIndex: 0 } });
    }
    setAgentTaskRevision(value => value + 1);
    // The mention is stored as a user turn at accept time; reload so it reads
    // like any other message instead of only the pending indicator.
    announceChatTerminalActivity({ sessionId: targetSessionId, tenantKey });
    return true;
  }, [continuedFrom, draftKey, fileDraft, onSendRejected, onSendStarted, onSessionIdentified, onSessionStarted, sessionId, setPendingSent, tenantKey, unconfirmedDelivery]);

  useEffect(() => { setAgentTasks(current => current.length === 0 ? current : []); }, [sessionId]);
  useEffect(() => {
    if (sessionId === undefined || indexedSessionId !== sessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let previous = "";
    const refresh = async () => {
      let follow = mentionedAgent || agentTaskRevision !== 0;
      try {
        const tasks = await getChatAgentTasks(sessionId);
        if (cancelled) return;
        setAgentTasks(tasks);
        follow = tasks.some(task => task.state === "working" || task.state === "needs_person");
        const terminal = tasks.filter(task => task.state === "completed" || task.state === "failed")
          .map(task => `${task.runId}:${task.state}`).join(",");
        const mentionKey = `${sessionId}:${agentMentionRevision}`;
        const settledMention = tasks.length === 0 && mentionedAgent && settledMentionLookup.current !== mentionKey;
        if (terminal !== previous || settledMention) {
          if (settledMention) settledMentionLookup.current = mentionKey;
          previous = terminal;
          announceChatTerminalActivity({ sessionId, tenantKey });
          refreshAgentEditProposals();
        }
      } catch {
        // Preserve the last confirmed state through a temporary network gap.
      } finally {
        if (!cancelled && follow) timer = setTimeout(refresh, document.visibilityState === "hidden" ? 30_000 : 5000);
      }
    };
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [agentTaskRevision, agentMentionRevision, indexedSessionId, mentionedAgent, readOnly, refreshAgentEditProposals, sessionId, tenantKey]);

  /** Every change to the queue, applied to the ref and the state together. */
  const changeQueue = useCallback(
    (change: (waiting: readonly QueuedMessage[]) => readonly QueuedMessage[]) => {
      const next = change(queuedRef.current);
      for (const id of queuedTimingsRef.current.keys()) {
        if (!next.some((message) => message.id === id)) queuedTimingsRef.current.delete(id);
      }
      queuedRef.current = next;
      setQueued(next);
    },
    []
  );

  useEffect(() => onQueuedDraftRemoved(draftDeliveryId => {
    const removed = queuedRef.current.find(message => message.draftDeliveryId === draftDeliveryId);
    if (removed === undefined) return;
    if (readinessRefusals.current?.id === removed.id) readinessRefusals.current = null;
    changeQueue(waiting => waiting.filter(message => message.draftDeliveryId !== draftDeliveryId));
  }), [changeQueue]);

  useEffect(() => {
    const failDelivery = (deliveryId: string) => {
      const current = queuedRef.current;
      const failed = failQueuedDelivery(current, deliveryId);
      if (failed === current) return;
      if (!keepQueue(queueKey, failed)) setError("The queue could not be saved. Keep this page open and try again.");
      changeQueue(() => failed);
    };
    const unsubscribe = onQueuedDeliveryFailed(failDelivery);
    for (const saved of readQueue(queueKey)) {
      if (saved.failed !== true || saved.delivery !== undefined) continue;
      const current = queuedRef.current.find(message => saved.queueId === undefined
        ? message.id === saved.id && message.text === saved.text
        : message.queueId === saved.queueId);
      if (current?.delivery?.deliveryId !== undefined) failDelivery(current.delivery.deliveryId);
    }
    return unsubscribe;
  }, [changeQueue, queueKey]);

  const resumeQueue = useCallback((acceptedQueuedId?: number) => {
    if (cancellingRef.current || (sendingQueued.current !== null && sendingQueued.current !== acceptedQueuedId)) return false;
    const next = resumeQueued(queuedRef.current);
    if (!keepQueue(queueKey, next)) {
      setError("The queue could not be saved. Keep this page open and try again.");
      return false;
    }
    queuePausedRef.current = false;
    setQueuePaused(false);
    changeQueue(() => next);
    setError(null);
    return true;
  }, [changeQueue, queueKey]);

  const agentEditConfirmationRequests = useRef(new Map<string, ReturnType<typeof confirmAgentEditMessage>>());
  const agentEditConfirmationAttempt = useRef<{ identity: string; sessionId: string; text: string; snapshot: ComposerDraftSnapshot } | null>(null);
  const submit = useCallback(
    async (
      text: string,
      attachments: readonly ComposerAttachment[] = [],
      options: { deliveryId?: string; draftSnapshot?: ComposerDraftSnapshot; confirmDelivery?: boolean; draftText?: string; timing?: ChatSubmitTiming; queuedId?: number; queuedNow?: boolean; resent?: boolean; retryMessageId?: string; turnPolicy?: "queue" | "steer" } = {}
    ) => {
      if (accessPendingRef.current) throw new Error(CHAT_STILL_OPENING_MESSAGE);
      // A reloaded queue has no original browser clock: emit dispatch timings
      // without inventing a submit-to-paint duration for its earlier mount.
      const timing = options.timing ?? (options.queuedId === undefined
        ? { submittedAt: performance.now(), paintExcluded: document.visibilityState !== "visible" }
        : undefined);
      const { draftText, queuedId = null, resent = false, turnPolicy = "queue" } = options;
      const queuedNow = queuedId !== null && options.queuedNow === true;
      const confirmDelivery = options.confirmDelivery === true || queuedNow;
      const restoringAgentInvocation = pendingSentRef.current?.agentInvocation === true && pendingSentRef.current.text === text;
      const resumeAfterSend = (queuedNow || (queuedId === null && turnPolicy === "queue")) && queuePausedRef.current;
      const stopAttempt = stopAttemptRef.current;
      let queuedDispatched = false;
      const checkQueuedStop = () => {
        // Before the durable handoff, a replacement mount owns the waiting queue.
        if (queuedId !== null && !queuedDispatched && !mountedRef.current) throw new QueuedSendDetachedError();
        if (queuedNow && stopAttempt !== stopAttemptRef.current) throw new QueuedSendStoppedError();
      };
      if (sessionId !== undefined && attachments.length === 0 && queuedId === null && !resent && options.retryMessageId === undefined) {
        const restored = fileDraft?.rejected.find(saved => saved.deliveryId.startsWith("agent-edit-confirmation:")
          && (saved.snapshot.dispatchedText ?? saved.snapshot.text) === text);
        const prior = agentEditConfirmationAttempt.current;
        const held = prior?.identity === fileDraft?.identity && prior?.sessionId === sessionId && prior.text === text ? prior.snapshot : undefined;
        if (restored !== undefined || held !== undefined || (agentEditProposals.length > 0 && !confirmDelivery)) {
          if (!text.trim() || text.length > 8000) throw new Error("Use Apply change, or send a shorter confirmation.");
          if (fileDraft === undefined || fileDraft.restoring || fileDraft.error !== null) {
            throw new Error("This confirmation cannot be saved safely. Use Apply change, or restore your saved draft before retrying.");
          }
          const snapshot = restored?.snapshot ?? held ?? options.draftSnapshot ?? fileDraft.capture(text, [])
            ?? { revision: crypto.randomUUID(), text, files: [] };
          const clientMessageId = snapshot.revision;
          const message = snapshot.dispatchedText ?? text;
          const deliveryId = `agent-edit-confirmation:${clientMessageId}`;
          const requestKey = JSON.stringify([fileDraft.identity, sessionId, clientMessageId]);
          agentEditConfirmationAttempt.current = { identity: fileDraft.identity, sessionId, text, snapshot };
          const request = agentEditConfirmationRequests.current.get(requestKey) ?? (async () => {
            await fileDraft.claim(deliveryId, { ...snapshot, dispatchedText: message });
            await fileDraft.markDispatched(deliveryId);
            return confirmAgentEditMessage(sessionId, message, clientMessageId);
          })();
          agentEditConfirmationRequests.current.set(requestKey, request);
          let result: Awaited<typeof request>;
          try { result = await request; }
          catch (cause) {
            await fileDraft.settle(deliveryId, "uncertain").catch(() => undefined);
            throw cause;
          }
          finally { agentEditConfirmationRequests.current.delete(requestKey); }
          await fileDraft.settle(deliveryId, "accepted");
          if (agentEditConfirmationAttempt.current?.snapshot.revision === clientMessageId) agentEditConfirmationAttempt.current = null;
          if (result.handled) {
            refreshAgentEditProposals();
            announceChatTerminalActivity({ sessionId, tenantKey });
            if (result.message) showToast(result.confirmationRecorded === false ? `${result.message} The chat confirmation could not be recorded.` : result.message,
              result.status === "applied" || result.status === "dismissed" || result.status === "approval_requested" ? "success" : "error");
            return;
          }
        }
      }
      if (
        !resent
        && (options.retryMessageId === undefined || restoringAgentInvocation)
        && queuedId === null
        && attachments.length === 0
        // Confirmation keeps the dispatch kind persisted with the request.
        && (!confirmDelivery || restoringAgentInvocation)
        // The mention check is synchronous so an ordinary send keeps its
        // unawaited prologue: preparation hooks callers rely on running before
        // the first suspended tick.
        && hasAgentMention(text)
        && (await invokeAgentMention(text, options.draftSnapshot))
      ) return;
      const imageAttachments = imageComposerAttachments(attachments);
      const pdfAttachments = attachments.filter((attachment) => attachment.mediaType === "application/pdf"
        && attachment.generalFileUpload === undefined && attachment.storedGeneralFile === undefined && attachment.storedDriveFile === undefined
        && modelSupportsNativeAttachment(model, "application/pdf"));
      const directAttachments = nonImageComposerAttachments(attachments)
        .filter((attachment) => attachment.mediaType !== "application/pdf" || attachment.generalFileUpload !== undefined
          || attachment.storedGeneralFile !== undefined || attachment.storedDriveFile !== undefined || !modelSupportsNativeAttachment(model, "application/pdf"));
      refusedRolloverDrafts.delete(draftKey);
      setRestoredRolloverSubmission(null);
      const pastReplaySessionId = sendsPastReplay && turnPolicy !== "steer" ? sessionId : undefined;
      if (awaitingInitialReplay && pastReplaySessionId === undefined) throw new Error("Wait for this chat to finish reconnecting.");
      // A row retry names its exact failed submission. A composer retry can
      // replace only the most recent failed submission, never every text match.
      const retryingFailedMessage = options.retryMessageId === undefined
        ? displayMessages.findLast((message) => {
          if (message.role !== "user" || message.metadata?.status !== "failed" || messageText(message) !== text) return false;
          const files = message.parts.filter((part) => part.type === "file");
          return files.length === attachments.length && files.every((file, index) =>
            file.url === attachments[index]?.url && file.mediaType === attachments[index]?.mediaType
          );
        })
        : displayMessages.find((message) => message.id === options.retryMessageId && message.metadata?.status === "failed");
      if (modelSelectionNeedsReplacement(model)) {
        const cause = new Error(MODEL_SELECTION_REQUIRED_MESSAGE);
        setError(cause.message);
        throw cause;
      }
      /**
       * The unconfirmed record a sanctioned resend replaces. Releasing it waits
       * for this send to be decided: a throw before dispatch leaves the
       * member's warning and its Check delivery escape intact, while a resend
       * that itself ends unconfirmed hands the warning to the newer record.
       */
      let supersededUnconfirmed: PendingChatMessage | null = null;
      let retryingUnconfirmed: (PendingChatMessage & { deliveryId: string }) | null = null;
      const releaseSuperseded = () => {
        if (supersededUnconfirmed === null) return;
        const superseded = supersededUnconfirmed;
        supersededUnconfirmed = null;
        // The resend already owns this chat's recovery slot, so only the
        // displaced copies of the superseded record are left to retire. The
        // warning itself is cleared functionally so a newer unconfirmed record
        // set by this resend's own failure is never wiped here.
        clearRetainedPendingChatMessage(pendingKeyRef.current, superseded);
        setRetainedPendingSentState((current) =>
          current.filter((pending) => !samePendingChatMessage(pending, superseded)));
        // The resend shares the superseded delivery id, so only that exact
        // record is cleared: a resend that itself ended uncertain keeps its
        // warning.
        setUnconfirmedPending((current) => current === superseded ? null : current);
        setReconnecting(false);
      };
      // Signatures computed for the uncertain-delivery gate become this
      // send's own pending signatures, so the file bytes are read once.
      let gateAttachmentSignatures: readonly PendingChatAttachmentSignature[] | undefined;
      if (unconfirmedDelivery) {
        // A filename alone cannot name a file: the signature digest is what
        // tells the uncertain message's attachments from different bytes
        // re-attached under the same name. The signatures this send earns are
        // reused as its own pending signatures below.
        const candidateSignatures = await identifyPendingChatAttachments(attachments);
        gateAttachmentSignatures = candidateSignatures;
        const resend = unconfirmedResends.get(draftKey);
        const isResend = resend !== undefined
          && resend.text.trim() === text.trim()
          && attachmentSignaturesMatch(candidateSignatures, resend.attachmentSignatures);
        if (isResend && resend.ready !== true) {
          // The resend the member asked for is still reconciling: reconcile
          // owns this delivery until the replayed reads settle, so a repeated
          // send of the same text joins it instead of racing out unchecked.
          if (confirmDelivery) throw new UnconfirmedSendError();
          return;
        }
        if (isResend) {
          unconfirmedResends.delete(draftKey);
          if (unconfirmedPending?.deliveryIdSent === true && unconfirmedPending.deliveryId !== undefined) {
            retryingUnconfirmed = { ...unconfirmedPending, deliveryId: unconfirmedPending.deliveryId };
          } else {
            supersededUnconfirmed = unconfirmedPending;
          }
          setReconcilingDelivery(false);
          deliveryReconciliationInFlight.current = false;
          if (deliveryReconciliationTimer.current !== null) {
            clearTimeout(deliveryReconciliationTimer.current);
            deliveryReconciliationTimer.current = null;
          }
        } else if (
          resend === undefined
          && unconfirmedPending !== null
          && text.trim() === unconfirmedPending.text.trim()
          && attachmentSignaturesMatch(candidateSignatures, await resendAttachmentSignatures(unconfirmedPending))
        ) {
          // The member asked for the uncertain message again. Check whether
          // the original reached Puffle before letting the resend out, so a
          // send that did arrive is not run twice: reconciliation remounts
          // this workspace, and the recorded intent becomes the send that
          // runs once the replayed reads settle on the next mount.
          unconfirmedResends.set(draftKey, {
            attachmentSignatures: candidateSignatures,
            attachments,
            text,
            ...(options.retryMessageId === undefined ? {} : { retryMessageId: options.retryMessageId })
          });
          reconcileUnconfirmedDelivery();
          if (confirmDelivery) throw new UnconfirmedSendError();
          return;
        } else {
          throw new Error(UNCONFIRMED_DELIVERY_MESSAGE);
        }
      }
      if (waitingForStoredContext) {
        const cause = new Error("Wait for this chat's stored history before sending.");
        setError(cause.message);
        throw cause;
      }
      /**
       * The composer disables itself while a turn runs, but an opener chip is
       * clickable for the frame between the click and `running` re-rendering
       * the empty state away. A second send in that window would take over
       * dispatch ownership and leave the first turn's acceptance and
       * error belonging to nobody, so a send in flight owns them alone.
       *
       * It rejects rather than resolves, because the composer clears the box and
       * the stored draft on this promise: a send that quietly did nothing is a
       * message typed into the gap before a queued send reports its turn and
       * then thrown away.
       */
      if (inFlightRef.current && turnPolicy !== "steer") {
        throw new Error("A message is already being sent.");
      }
      let releaseSteeringDispatch = () => undefined;
      if (turnPolicy === "steer") {
        const previousSteeringDispatch = steeringDispatchRef.current;
        steeringDispatchRef.current = new Promise<void>((resolve) => {
          let released = false;
          releaseSteeringDispatch = () => {
            if (released) return;
            released = true;
            resolve();
          };
        });
        await previousSteeringDispatch;
      }
      const wasAbandoned = abandoned;
      const rejectedSubmission = { text: draftText ?? text, attachments: attachments.map(
        ({ generalFileUpload: _upload, storedGeneralFile: _stored, ...attachment }) => attachment
      ) };
      // A resend of an uncertain message keeps that message's delivery id. Eve
      // admits each id once per session, so if the first attempt did land,
      // this one is dropped instead of running the prompt twice.
      const deliveryId = retryingUnconfirmed?.deliveryId ?? options.deliveryId ?? crypto.randomUUID();
      const rejectSubmission = async (key: string, submission?: typeof rejectedSubmission, rejectedDeliveryId?: string, error?: string) => {
        if (options.draftSnapshot !== undefined) await fileDraft?.settle(deliveryId, "rejected").catch(() => undefined);
        await onSendRejectedRef.current?.(key, submission, rejectedDeliveryId, error);
      };
      const attachmentTypes = new Set(attachments.map((attachment) =>
        attachment.mediaType.startsWith("image/") ? "image" : attachment.mediaType === "application/pdf" ? "pdf" : "file"
      ));
      experience.submissionStarted({
        deliveryId, ...timing,
        ...(queuedId === null ? {} : { queueId: queuedRef.current.find(message => message.id === queuedId)?.queueId ?? String(queuedId) }),
        route: queuedId !== null ? "queue" : turnPolicy === "steer" ? "steer" : "send",
        sendType: displayMessages.some((message) => message.role === "user") ? "follow_up" : "first",
        attachmentType: attachmentTypes.size > 1 ? "mixed" : attachmentTypes.values().next().value ?? "none"
      });
      setError(null);
      clearFailureNotice();
      setStalled(false);
      let resolveAccepted: () => void = () => undefined;
      const dispatch: SendDispatch = {
        active: false,
        accepted: false,
        awaitingAcceptance: false,
        captureHookError: turnPolicy !== "steer",
        cause: null as Error | null,
        deliveryPending: false,
        error: null as string | null,
        pending: null,
        retryingUnconfirmed: retryingUnconfirmed !== null,
        resolveAccepted,
        rollsOver: queuedId === null && !resent,
        unconfirmed: false
      };
      setDispatchActive(dispatch, true);
      setDispatchDeliveryPending(dispatch, true);
      // Only the message that opens the whole conversation names the chat.
      titleRef.current = openingTitle(text, attachments.length, agent.data.messages.length, hydration.events.length);
      const accepted = new Promise<void>((resolve) => {
        resolveAccepted = resolve;
        dispatch.resolveAccepted = resolve;
      });
      // The turn runs on the stored choice, so a pick still on its way to the
      // server has to land before eve is asked for the turn. A pick that failed
      // to land takes the send down with it rather than running the turn on the
      // model the member moved away from: the text stays in the box to retry.
      try {
        let attachmentSignatures: Awaited<ReturnType<typeof identifyPendingChatAttachments>>;
        try {
          checkQueuedStop();
          if (options.draftSnapshot !== undefined) await fileDraft?.claim(deliveryId, options.draftSnapshot);
          const queuedDraftDeliveryId = queuedId === null ? undefined : queuedRef.current.find(item => item.id === queuedId)?.draftDeliveryId;
          if (queuedDraftDeliveryId !== undefined) {
            if (fileDraft === undefined) throw new Error("The queued file draft could not be opened safely. Reload to try again.");
            await fileDraft.settle(queuedDraftDeliveryId, "accepted");
          }
          checkQueuedStop();
          await onSettleModel();
          checkQueuedStop();
          attachmentSignatures = gateAttachmentSignatures ?? await identifyPendingChatAttachments(attachments);
          checkQueuedStop();
        } catch (cause: unknown) {
          experience.deliveryFailed(deliveryId);
          releaseSteeringDispatch();
          setDispatchActive(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          // As in the send's own finally: the flush reads that ref, so a queue
          // waiting behind this send needs telling that it has settled.
          setSettled((count) => count + 1);
          if (!(cause instanceof QueuedSendStoppedError)) setError(sendFailureMessage(cause));
          throw cause;
        }
        // New-chat navigation can win while model settlement or attachment
        // identity is still awaiting. Do not let that detached continuation
        // start Eve or recreate recovery state after its cleanup already ran.
        if (!mountedRef.current && draftKey.startsWith("draft-")) {
          experience.deliveryFailed(deliveryId);
          releaseSteeringDispatch();
          setDispatchActive(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          clearDraft(draftKey);
          clearPendingChatMessage(pendingKeyRef.current, draftKey);
          await rejectSubmission(draftKey, rejectedSubmission);
          if (confirmDelivery) throw new Error("This chat closed before the message was sent.");
          return;
        }
        const previousUserMessage = displayMessages.findLast((message) =>
          message.role === "user"
          && (queuedId === null || message.metadata?.optimistic !== true)
        );
        // The last user row already in stored history at send time, taken from
        // the stored set itself: live rows carry a transcript identity once
        // their turn starts, and an anchor that cannot resolve in stored
        // history degrades the bound to the whole page. This send's copy can
        // only land after a stored row, so an older row repeating its text is
        // not proof.
        const sentAfterStoredMessage = historicalMessages.findLast((message) =>
          message.role === "user" && transcriptMessageSessionId(message) !== undefined
        );
        const pending = retryingUnconfirmed ?? {
          afterStreamIndex: agent.session?.streamIndex ?? newestHydration.session.streamIndex,
          deliveryId,
          deliveryIdSent: true as const,
          attachments: [],
          attachmentSignatures,
          previousUserMessageId: previousUserMessage === undefined
            ? null
            : transcriptMessageKey(previousUserMessage),
          sentAfterMessageId: displayMessages.length === 0
            ? null
            : transcriptMessageKey(displayMessages[displayMessages.length - 1]!),
          sentAfterStoredMessageId: sentAfterStoredMessage === undefined
            ? null
            : transcriptMessageKey(sentAfterStoredMessage),
          ...(sessionId === undefined ? {} : { sourceSessionId: sessionId }),
          ...(turnPolicy === "steer" ? { steer: true as const } : {}),
          text,
          ...(draftText === undefined ? {} : { submittedText: draftText })
        };
        dispatch.pending = pending;
        // The composer's object URLs move into the outgoing row: the pending
        // bubble shows them, and each settled upload later binds its preview to
        // the durable image that replaces it. Browser memory only. The row can
        // outlive the chip's URL (a refused or queued resend reuses this
        // attachment after the original scope released it), so a durable
        // `data:` URL is preferred, a fresh object URL covers an upload still
        // preparing, and the composer's URL is the fallback for records whose
        // File was serialized away.
        const previewByAttachment = new Map<ComposerAttachment, string>();
        for (const [index, attachment] of attachments.entries()) {
          if (attachment.imageUpload === undefined) continue;
          const previewUrl = !attachment.url.startsWith("blob:")
            ? attachment.url
            : (attachment.file === undefined ? attachment.imageUpload.previewUrl : URL.createObjectURL(attachment.file));
          previewByAttachment.set(attachment, previewUrl);
          registerDeliveryImagePreviews(imageUploads.previewScope, deliveryId, new Map([[index, previewUrl]]));
        }
        const releasePreviews = () => releaseDeliveryImagePreviews(deliveryId);
        const previousPending = pendingSentRef.current;
        if (previousPending !== null) {
          keepRetainedPendingChatMessage(pendingKeyRef.current, previousPending);
          setRetainedPendingSentState((current) => current.includes(previousPending)
            ? current
            : [...current, previousPending]);
        }
        // Make synchronous receipt callbacks able to identify this send, but do
        // not persist its safety row until after the request has been handed to
        // Eve. A reload before that handoff must leave a queued message retryable.
        setPendingSent(pending);
        setDispatchAwaitingAcceptance(dispatch, true);
        dispatchesRef.current.push(dispatch);
        if (queuedId !== null) {
          const delivery = {
            ...pending,
            attachments: []
          };
          const nextQueue = markQueuedDelivery(queuedRef.current, queuedId, delivery, "prepared");
          queuedRef.current = nextQueue;
          setQueued(nextQueue);
          if (!keepQueue(queueKey, nextQueue)) {
            const cause = new Error("The queued message could not be saved before sending.");
            releaseSteeringDispatch();
            releasePreviews();
            setDispatchActive(dispatch, false);
            setDispatchAwaitingAcceptance(dispatch, false);
            setDispatchDeliveryPending(dispatch, false);
            removeDispatch(dispatch);
            clearDispatchPending(dispatch);
            setSettled((count) => count + 1);
            setError(cause.message);
            throw cause;
          }
        }
        /**
         * `send` reports a failure through `status` and `onError` rather than by
         * rejecting, so a send that failed has to be turned back into a rejection
         * here: the composer clears on this promise, and text eve refused belongs
         * back in the box to retry.
         *
         * A send that reported no failure is accepted even when this hook saw
         * neither acceptance event. `send` resolves once the turn's whole stream
         * has been read, so by then eve has run the message; calling that a
         * refusal is how a sent message ends up saved as an unsent draft and
         * typed again on the next reload.
         *
         * The caller chooses the policy explicitly. Plain enter during a running
         * turn asks eve to steer, while the console's waiting queue asks eve to
         * queue so a settlement race cannot run a follow-up twice.
         */
        if (wasAbandoned) setAbandoned(false);
        let registerDraftWithSend = false;
        try {
          registerDraftWithSend = await onSendStarted?.(draftKey, pending, { registerWithSend: true }) === true;
          checkQueuedStop();
          if (queuedId !== null) {
            const dispatchedQueue = markQueuedDelivery(
              queuedRef.current,
              queuedId,
              queuedRef.current.find((queued) => queued.id === queuedId)?.delivery ?? pending,
              "dispatched"
            );
            queuedRef.current = dispatchedQueue;
            setQueued(dispatchedQueue);
            if (!keepQueue(queueKey, dispatchedQueue)) {
              throw new Error("The queued message could not be saved before sending.");
            }
          }
          queuedDispatched = queuedId !== null;
        } catch (cause: unknown) {
          releaseSteeringDispatch();
          setDispatchActive(dispatch, false);
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          removeDispatch(dispatch);
          clearDispatchPending(dispatch);
          releasePreviews();
          if (!(cause instanceof QueuedSendDetachedError)) await rejectSubmission(draftKey, rejectedSubmission, pending.deliveryId);
          setSettled((count) => count + 1);
          if (!(cause instanceof QueuedSendStoppedError)) setError(sendFailureMessage(cause));
          throw cause;
        }
        // Registering the draft is awaited before dispatch. If navigation
        // detached this workspace meanwhile, close that receipt as rejected and
        // leave Eve untouched.
        if (!mountedRef.current && draftKey.startsWith("draft-")) {
          releaseSteeringDispatch();
          setDispatchActive(dispatch, false);
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          removeDispatch(dispatch);
          clearDispatchPending(dispatch);
          releasePreviews();
          clearDraft(draftKey);
          await rejectSubmission(draftKey, rejectedSubmission, pending.deliveryId);
          setSettled((count) => count + 1);
          if (confirmDelivery) throw new Error("This chat closed before the message was sent.");
          return;
        }
        let storedImages: readonly StoredChatImageAttachment[];
        let storedFiles: readonly StoredChatFile[] = [];
        let uploadedGeneralFiles: readonly ChatFileReference[] = [];
        const preparedGeneralFiles: ChatFileReference[] = [];
        const discardGeneralUploads = async () => {
          const files = [...new Map([...preparedGeneralFiles, ...uploadedGeneralFiles].map(file => [file.id, file])).values()]
            .filter((file) => !("driveId" in file));
          await discardGeneralChatFiles(files, { isCurrentScope: isCurrentFileIdentity,
            expectedIdentity: { organizationId: tenantKey, userId: clerkUserId ?? "" } });
          generalUploads.invalidateStored(files, directAttachments.flatMap(attachment => attachment.file === undefined ? [] : [attachment.file]));
        };
        try {
          const batch = await settleChatAttachmentUploads({
            general: async () => {
              const results = await Promise.allSettled(directAttachments.map(async (attachment) => {
                if (attachment.generalFileUpload === undefined) return attachment;
                const result = await attachment.generalFileUpload.promise;
                preparedGeneralFiles.push(result.stored);
                return result.attachment;
              }));
              const failure = results.find(result => result.status === "rejected");
              if (failure?.status === "rejected") throw failure.reason;
              const prepared = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
              return uploadGeneralChatFiles({ attachments: prepared, submissionId: pending.deliveryId,
                ...(sessionId === undefined ? {} : { sessionId }),
                isCurrentScope: isCurrentFileIdentity,
                expectedIdentity: { organizationId: tenantKey, userId: clerkUserId ?? "" } });
            },
            files: () => storeChatFileAttachments({ attachments: pdfAttachments, draftKey, ...(sessionId === undefined ? {} : { sessionId }) }),
            images: () => Promise.all(imageAttachments.map((attachment) => {
              const upload = attachment.imageUpload;
              if (upload === undefined) {
                return storeChatImageAttachment({ attachment, draftKey, ...(sessionId === undefined ? {} : { sessionId }) })
                  .then((stored) => ({ attachment, stored }));
              }
              // The send rides the upload the composer already started. Settling
              // it binds the stored id to this delivery's local preview so the
              // durable row can keep that preview until its image decodes.
              return upload.promise.then((result) => {
                const position = attachments.indexOf(attachment);
                if (position >= 0) {
                  bindUploadImagePreview(pending.deliveryId, position, result.stored.id,
                    previewByAttachment.get(attachment) ?? upload.previewUrl);
                }
                return { attachment: result.attachment, stored: result.stored };
              });
            }))
          });
          uploadedGeneralFiles = batch.general;
          storedFiles = batch.files;
          storedImages = batch.images.map((image) => image.stored);
          checkQueuedStop();
          // The pending record outlives its send through persistence and
          // refusal restores, so it must not keep the composer's object URL:
          // settled uploads name the same bytes by their durable data url.
          const settledAttachments = attachments.map((attachment) => {
            const imageIndex = imageAttachments.indexOf(attachment);
            const settled = imageIndex < 0 ? undefined : batch.images[imageIndex];
            return settled === undefined ? attachment : settled.attachment;
          });
          if (!batch.ok) throw batch.cause;
          let nextGeneralIndex = 0;
          let nextImageIndex = 0;
          const sentSignatures = attachmentSignatures.map((signature, index) => {
            const attachment = attachments[index];
            if (attachment === undefined) return signature;
            if (imageAttachments.includes(attachment)) {
              const stored = storedImages[nextImageIndex++];
              if (stored === undefined) throw new Error("An image could not be attached to this message.");
              // A signature captured before its upload settled can name the
              // source file while the durable marker names the fitted upload;
              // the settled reference carries the identity receipt matching
              // checks against.
              return {
                ...signature,
                digest: stored.id.slice("upload:".length),
                mediaType: stored.mediaType,
                ...(stored.filename === undefined ? {} : { filename: stored.filename })
              };
            }
            if (!directAttachments.includes(attachment)) return signature;
            const reference = uploadedGeneralFiles[nextGeneralIndex++];
            if (reference === undefined) throw new Error("A file could not be attached to this message.");
            // The digest stays beside the upload id: receipt matching keys on
            // the id, but the uncertain-delivery gate can only prove a resend
            // carries the same bytes through the content digest.
            return {
              ...signature,
              attachmentId: reference.id,
              ...("driveId" in reference ? { digest: driveFileAttachmentDigest(reference) } : {})
            };
          });
          dispatch.pending = { ...pending, attachments: settledAttachments, attachmentSignatures: sentSignatures };
          if (pendingSentRef.current !== null && samePendingChatMessage(pendingSentRef.current, pending)) {
            setPendingSent(dispatch.pending);
          }
          const pendingSaved = persistDispatchPending(dispatch);
          if (options.draftSnapshot !== undefined) {
            if (!pendingSaved) throw new Error("The message could not be saved safely before sending. Keep this tab open and try again.");
          }
          await finalizeChatFileAttachments({ files: storedFiles, draftKey,
            ...(sessionId === undefined ? {} : { sessionId }) });
          checkQueuedStop();
          experience.attachmentsReady(deliveryId);
        } catch (cause: unknown) {
          // A detached queued send leaves uploads alone: the remounted workspace
          // may be sending the same files, and its draft scope is shared.
          if (!(cause instanceof QueuedSendDetachedError)) {
            await discardGeneralUploads();
            await discardChatFileAttachments({ files: storedFiles, draftKey,
              ...(sessionId === undefined ? {} : { sessionId }) });
            if (sessionId === undefined) {
              void fetch("/api/chats/attachments", {
                method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ draftKey })
              }).catch(() => undefined);
              // The discard removed the compose-time uploads too: restored chips
              // must re-post their prepared bytes rather than reference them.
              imageUploads.invalidateStored();
            }
          }
          releaseSteeringDispatch();
          setDispatchActive(dispatch, false);
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          removeDispatch(dispatch);
          clearDispatchPending(dispatch);
          releasePreviews();
          if (!(cause instanceof QueuedSendDetachedError)) {
            await rejectSubmission(draftKey, rejectedSubmission, pending.deliveryId, sendFailureMessage(cause));
          }
          setSettled((count) => count + 1);
          if (!(cause instanceof QueuedSendStoppedError)) setError(sendFailureMessage(cause));
          throw cause;
        }
        experience.sendStarted({ resent });
        let sent: Promise<unknown>;
        try {
          const clientContext = turnClientContext(priorContext);
          if (options.draftSnapshot !== undefined) await fileDraft?.markDispatched(deliveryId);
          // Eve keeps active response streams alive when the idle retry limit is
          // omitted. An explicit maxAttempts disables that keep-alive behavior.
          experience.dispatched(deliveryId);
          sent = pastReplaySessionId !== undefined ? (async () => {
            // Eve's live store still holds the cached cursor, and a send through
            // it would stop at an older turn's boundary. Post the message alone;
            // the shell's replay then follows its turn, as after a reload.
            try {
              await new Client({ auth: eveAuth(getToken), headers: () => ({ ...replayHeaders(), ...browserTimeZoneHeaders() }),
                baseUrl: window.location.origin, redirect: "error" })
                .sessions.attach(pastReplaySessionId)
                .send(turnMessage(text, [], storedImages, storedFiles, uploadedGeneralFiles), {
                  turnPolicy,
                  headers: { "x-puffle-delivery-id": pending.deliveryId,
                    ...(registerDraftWithSend ? { "x-puffle-register-draft": "1" } : {}) },
                  ...(clientContext === undefined ? {} : { clientContext })
                });
            } catch (cause: unknown) {
              // Without a 4xx refusal Eve may still have taken the message, so
              // keep its delivery id for reconciliation rather than inviting a
              // second send.
              if (cause instanceof Error && !explicitClientRejection(cause) && !unresumableDelivery(cause)) {
                markDispatchUnconfirmed(dispatch, cause);
              }
              throw cause;
            }
            experience.responseAccepted(deliveryId);
            const current = dispatch.pending;
            if (current !== null) {
              const acceptedPending = { ...current, eveDeliveryId: pending.deliveryId };
              dispatch.pending = acceptedPending;
              if (pendingSentRef.current !== null && samePendingChatMessage(pendingSentRef.current, current)) {
                setPendingSent(acceptedPending);
              }
              persistDispatchPending(dispatch);
            }
            dispatch.accepted = true;
            dispatch.resolveAccepted();
          })() : agent.send(turnMessage(text, [], storedImages, storedFiles, uploadedGeneralFiles), {
            turnPolicy,
            headers: { "x-puffle-delivery-id": pending.deliveryId,
              ...(registerDraftWithSend ? { "x-puffle-register-draft": "1" } : {}) },
            onRequestTiming: (timing) => experience.requestTiming(deliveryId, timing),
            onAcceptedDeliveryId: (eveDeliveryId) => {
              experience.responseAccepted(deliveryId);
              // The stream can fail before its message.received event arrives.
              // Its accepted write must not grow a failed row with a Retry action.
              const current = dispatch.pending;
              if (current === null) return;
              const acceptedPending = { ...current, eveDeliveryId };
              dispatch.pending = acceptedPending;
              if (pendingSentRef.current !== null && samePendingChatMessage(pendingSentRef.current, current)) {
                setPendingSent(acceptedPending);
              }
              persistDispatchPending(dispatch);
            },
            ...(clientContext === undefined ? {} : { clientContext })
          });
        } catch (cause: unknown) {
          await discardGeneralUploads();
          await discardChatFileAttachments({ files: storedFiles, draftKey,
            ...(sessionId === undefined ? {} : { sessionId }) });
          setDispatchDeliveryPending(dispatch, false);
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchActive(dispatch, false);
          removeDispatch(dispatch);
          clearDispatchPending(dispatch);
          releasePreviews();
          await rejectSubmission(draftKey, rejectedSubmission, pending.deliveryId);
          setSettled((count) => count + 1);
          throw cause;
        } finally {
          releaseSteeringDispatch();
        }
        const settledSend = sent.then(() => {
          setDispatchAwaitingAcceptance(dispatch, false);
          setDispatchDeliveryPending(dispatch, false);
          removeDispatch(dispatch);
          if (dispatch.error !== null && !dispatch.unconfirmed) throw dispatch.cause ?? new Error(dispatch.error);
        });
        // A synchronous receipt may already have added the accepted turn id.
        // Persist that identified form rather than overwriting it with the
        // pre-dispatch copy.
        persistDispatchPending(dispatch);
        /**
         * `send` settles only when the whole turn does, and the composer clears
         * on this promise, so a message would sit in the box for the length of
         * the answer. Racing eve's acceptance of the turn clears it on send and
         * still surfaces a send that never got that far.
         */
        try {
          await Promise.race([accepted, settledSend]);
          if (retryingFailedMessage !== undefined) {
            setRetriedFailedMessageIds((current) => new Set([...current, retryingFailedMessage.id]));
          }
          setDispatchAwaitingAcceptance(dispatch, false);
          if (!dispatch.unconfirmed) setRestoredPendingActive(false);
          if (pastReplaySessionId !== undefined && dispatch.accepted) {
            // Follow the posted turn through the shell's replay, as after a
            // reload that interrupted a send.
            setRestoredPendingActive(true);
            replayRequestedRef.current(draftKey, pastReplaySessionId, recoveryHydrationRef.current);
          }
          releaseSuperseded();
          // A new accepted request restarts waiting work, including row retries.
          // Uncertain delivery, a detached page or a newer Stop keeps it held.
          if (resumeAfterSend && !dispatch.unconfirmed && mountedRef.current && stopAttempt === stopAttemptRef.current) resumeQueue(queuedId ?? undefined);
        } catch (cause: unknown) {
          setDispatchDeliveryPending(dispatch, false);
          if (wasAbandoned) setAbandoned(true);
          setDispatchAwaitingAcceptance(dispatch, false);
          // A steer can share the hook with an older stream. Only its own send
          // promise can attribute this failure to the selected queued request.
          if (!dispatch.accepted && !dispatch.unconfirmed && cause instanceof Error
            && replyFailureMessage(cause) === null && sendReceiptAccepted(dispatch.pending, cause)) {
            dispatch.accepted = true;
          } else if (queuedNow && !dispatch.accepted && !dispatch.unconfirmed && cause instanceof Error
            && !explicitClientRejection(cause) && !unresumableDelivery(cause)
            && !(cause instanceof SessionExpiredError) && !(cause instanceof SessionTokenLookupError)
          ) markDispatchUnconfirmed(dispatch, cause);
          removeDispatch(dispatch);
          if (dispatch.accepted && sendReceiptAccepted(dispatch.pending, cause as Error)) {
            // Accepted by its receipt: follow the turn through recovery rather
            // than restoring text the member would send a second time.
            if (retryingFailedMessage !== undefined) {
              setRetriedFailedMessageIds((current) => new Set([...current, retryingFailedMessage.id]));
            }
            releaseSuperseded();
            persistDispatchPending(dispatch);
            setRestoredPendingActive(true);
            setLostStreams((count) => count + 1);
            if (resumeAfterSend && mountedRef.current && stopAttempt === stopAttemptRef.current) resumeQueue(queuedId ?? undefined);
            return;
          }
          if (dispatch.unconfirmed && !explicitClientRejection(cause as Error)) {
            // This resend is the uncertain delivery now, so the record it
            // replaced retires without touching the warning it just inherited.
            releaseSuperseded();
            persistDispatchPending(dispatch);
            if (confirmDelivery) throw new UnconfirmedSendError();
            return;
          }
          await discardGeneralUploads();
          await discardChatFileAttachments({ files: storedFiles, draftKey,
            ...(sessionId === undefined ? {} : { sessionId }) });
          if (queuedId === null && attachments.length === 0 && turnPolicy !== "steer" && !unresumableDelivery(cause)) {
            const rejected = pendingMessageForTranscript(pending);
            setRejectedTextState(current => ({ scope: rejectedTextScope, messages: [
              ...(current?.scope === rejectedTextScope ? current.messages : [])
                .filter(message => message.id !== retryingFailedMessage?.id),
              { ...rejected, metadata: { ...rejected.metadata, status: "failed" } }
            ] }));
            if (retryingFailedMessage !== undefined) {
              setRetriedFailedMessageIds(current => new Set([...current, retryingFailedMessage.id]));
            }
          }
          // A receipt resolves `accepted` before a later local stream detach can
          // reject `sent`. Reaching this catch means acceptance was never
          // observed, so retaining the optimistic row could resurrect a prompt
          // Eve rejected. Queued sends still have their queue record.
          clearDispatchPending(dispatch);
          releasePreviews();
          await rejectSubmission(draftKey, rejectedSubmission, pending.deliveryId);
          /**
           * A send the runtime itself failed never reached the session, and a
           * session whose persisted run can no longer be replayed refuses every
           * send the same way: retrying into it can never work. The chat rolls
           * over so the next send starts a fresh session behind the standing
           * transcript. The text goes back to storage first, because rolling
           * over remounts this workspace before the composer's own failure
           * path can restore what it cleared on dispatch.
           *
           * A queued message is kept by the queue rather than by the box, so it
           * is parked there as failed instead, under the dying session the
           * rolled-over chat reads its queue from. Storing it as a draft as well
           * would leave that chat holding the same message twice and send it
           * twice, and storing it still waiting would have the fresh workspace
           * send it again on mount, once per rollover, with nothing asking for it.
           *
           * A queue storage will not take is a queue that cannot survive the
           * remount, so the chat stays on its dead session instead: this
           * workspace keeps the messages in state, parked with a retry, which is
           * worth more than a fresh session with nothing waiting in it.
           */
          const failedSessionId = agent.session?.sessionId;
          const unresumable = unresumableDelivery(cause) && !sessionNotReady(cause);
          /**
           * A readiness refusal on a carried-over resend is retryable, not
           * fatal: the fresh session behind the rollover has not opened its
           * inbox yet, so the text goes back to the box exactly like a dead
           * session's refusal, rather than being lost between the rollover
           * queue and the dispatch's cleared pending copy.
           */
          if (queuedId === null && resent && (unresumable || sessionNotReady(cause))) {
            const refusedDraft = { attachments, text };
            refusedRolloverDrafts.set(draftKey, refusedDraft);
            setRestoredRolloverSubmission(refusedDraft);
            keepDraft(draftKey, text, attachments);
          }
          // Its refusal was held back for a rollover that has no session to leave.
          if (failedSessionId === undefined && dispatch.rollsOver && unresumable) setError(sendFailureMessage(cause));
          if (failedSessionId !== undefined && unresumable) {
            // A message the reader typed is carried into the fresh session and
            // sent there, so discovering the dead session costs them nothing.
            // A message already carried once is not carried again: it goes back
            // to the box, because a session that refuses a message twice is not
            // one more rollover away from taking it.
            if (queuedId === null && !resent) {
              rolloverResends.set(draftKey, { attachments, draftSnapshot: options.draftSnapshot, text });
            }
            if (queuedId === null || parkQueued(failedSessionId, queuedRef.current, queuedId)) {
              onChatDied(failedSessionId, [...sendContextHydration.events, ...agent.events]);
            }
          }
          // The fresh session sends this message itself, so asking again could duplicate it.
          if (confirmDelivery && failedSessionId !== undefined && unresumable && queuedId === null && !resent) throw new UnconfirmedSendError();
          throw cause;
        } finally {
          setDispatchDeliveryPending(dispatch, false);
          setDispatchActive(dispatch, false);
          // The flush reads that ref rather than state, so nothing would re-run it
          // when a send that was blocking it settles: the queue behind it would
          // wait for the next keystroke.
          setSettled((count) => count + 1);
          void settledSend.catch(() => undefined);
        }
        // A send that ended with neither a receipt nor a refusal may still arrive.
        if (confirmDelivery && dispatch.unconfirmed) throw new UnconfirmedSendError();
      } finally {
        if (options.draftSnapshot !== undefined && !dispatch.unconfirmed) {
          const outcome = dispatch.accepted || dispatch.pending?.eveDeliveryId !== undefined ? "accepted" : "rejected";
          await fileDraft?.settle(deliveryId, outcome).catch(() => undefined);
        }
      }
    },
    [
      abandoned,
      agent,
      fileDraft,
      awaitingInitialReplay,
      sendsPastReplay,
      sessionId,
      getToken,
      clearDispatchPending,
      clearFailureNotice,
      isCurrentFileIdentity,
      tenantKey,
      generalUploads,
      displayMessages,
      draftKey,
      historicalMessages,
      model,
      markDispatchUnconfirmed,
      onChatDied,
      onSendRejected,
      onSendStarted,
      onSettleModel,
      persistDispatchPending,
      priorContext,
      reconcileUnconfirmedDelivery,
      rejectedTextScope,
      removeDispatch,
      resumeQueue,
      sendContextHydration.events,
      setDispatchActive,
      setDispatchAwaitingAcceptance,
      setDispatchDeliveryPending,
      setPendingSent,
      setReconnecting,
      unconfirmedDelivery,
      unconfirmedPending,
      waitingForStoredContext,
      invokeAgentMention,
      agentEditProposals.length,
      refreshAgentEditProposals,
      showToast
    ]
  );
  // Stable send for interface blocks in replies; resolves only once the chat accepted the message.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const sendFromReply = useCallback((text: string) => submitRef.current(text, [], { confirmDelivery: true }), []);

  // The card can finish a private check after any parent rerender. Keep one
  // callback identity while consulting the current submit and readiness.
  // A connect call parked on its card is woken on the server when the person
  // finishes it; this tab's stream stopped at the wait, so attach again and
  // follow the call that continues. A stream already following is left alone.
  const followWokenConnection = useCallback(() => {
    const watching = browserContinuationState.current.agent;
    if (!mountedRef.current || (watching.status !== "ready" && watching.status !== "error")) return;
    void watching.resume().catch(() => undefined);
  }, []);
  const browserContinuationState = useRef({ agent, agentStatus, awaitingInitialReplay, waitingForStoredContext, running, sessionId, getToken, onSettleModel, priorContext, model, unconfirmedDelivery, tenantKey, clerkUserId, executionGeneration });
  browserContinuationState.current = { agent, agentStatus, awaitingInitialReplay, waitingForStoredContext, running, sessionId, getToken, onSettleModel, priorContext, model, unconfirmedDelivery, tenantKey, clerkUserId, executionGeneration };
  const continueAfterBrowserLogin = useCallback(async ({ revision, signal }: BrowserLoginContinuation): Promise<void | "waiting"> => {
    const waiting = () => {
      const current = browserContinuationState.current;
      return current.awaitingInitialReplay || current.waitingForStoredContext || current.running || inFlightRef.current
        || (current.agentStatus !== "ready" && current.agentStatus !== "error");
    };
    if (signal.aborted) throw new DOMException("Sign-in continuation cancelled", "AbortError");
    if (waiting()) return "waiting";
    let state = browserContinuationState.current;
    if (state.sessionId === undefined || revision === null) throw new Error("browser_resume_revision_unavailable");
    const targetSessionId = state.sessionId;
    await state.onSettleModel();
    const deliveryId = await browserLoginContinuationId(targetSessionId, revision);
    state = browserContinuationState.current;
    if (signal.aborted) throw new DOMException("Sign-in continuation cancelled", "AbortError");
    if (state.sessionId !== targetSessionId) throw new DOMException("Sign-in continuation cancelled", "AbortError");
    if (waiting()) return "waiting";
    if (modelSelectionNeedsReplacement(state.model)) throw new Error(MODEL_SELECTION_REQUIRED_MESSAGE);
    if (state.unconfirmedDelivery) throw new Error(UNCONFIRMED_DELIVERY_MESSAGE);
    browserResumeInFlightRef.current = true;
    inFlightRef.current = true;
    try {
      const clientContext = turnClientContext(state.priorContext);
      const client = new Client({ auth: eveAuth(state.getToken), headers: () => ({ ...replayHeaders(), ...browserTimeZoneHeaders() }), baseUrl: window.location.origin, redirect: "error" });
      // Follow the receipt without an optimistic send. Native follow also
      // catches up completed receipts without waiting for a new boundary.
      const delivery = await client.sessions.attach(targetSessionId).send(BROWSER_LOGIN_CONTINUE_MESSAGE, {
        turnPolicy: "queue", signal,
        headers: { "x-puffle-delivery-id": deliveryId, "x-puffle-browser-resume-revision": String(revision) },
        ...(clientContext === undefined ? {} : { clientContext })
      });
      const current = browserContinuationState.current;
      if (mountedRef.current && !signal.aborted && current.sessionId === targetSessionId
        && current.tenantKey === state.tenantKey && current.clerkUserId === state.clerkUserId
        && current.executionGeneration === state.executionGeneration) {
        current.agent.follow(delivery);
      }
    }
    catch (cause) {
      if (!signal.aborted && browserLoginContinuationCanRetry(cause)) return "waiting";
      if (cause instanceof Error && "code" in cause && cause.code === "browser_resume_pending"
        && "status" in cause && cause.status === 409) return "waiting";
      throw cause;
    } finally {
      browserResumeInFlightRef.current = false;
      inFlightRef.current = activeDispatchCountRef.current > 0;
      if (mountedRef.current) setSettled(count => count + 1);
    }
  }, []);

  // A filled private card resumes the paused sign-in. The message joins the queue, so it waits for a running turn.
  const continueAfterPrivateInput = useCallback(
    (label: string) => submit(privateInputContinuation(label), [], { turnPolicy: "queue" }),
    [submit]
  );

  const goalCommands = useMemo(
    () => goalSlashCommands({
      canStart: !retired,
      eveBusy: active,
      goal,
      goalModeEnabled: goalModeAvailable,
      hasClaimedChat: goalSessionId !== undefined && !readOnly,
      modelAvailable: isGoalModelAvailable(model)
    }),
    [active, goal, goalModeAvailable, goalSessionId, model, readOnly, retired]
  );
  const updateGoal = useCallback(async (action: "pause" | "continue" | "stop") => {
    if (goalSessionId === undefined || goal === null) return;
    try {
      const next = await updateChatGoal(goalSessionId, action, goal.stateVersion);
      setGoal(next);
      refreshGoal();
      if (action === "continue") {
        replayRequestedRef.current(draftKey, goalSessionId, recoveryHydrationRef.current);
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) refreshGoal();
      throw cause;
    }
  }, [draftKey, goal, goalSessionId, refreshGoal]);
  const startGoal = useCallback(async (objective: string, successCriteria: string) => {
    if (sessionId === undefined) {
      if (readOnly) throw new Error("Only the chat owner can start Goal Mode.");
      if (retired) throw new Error("Send a normal message first to start a fresh Eve session.");
      await onSettleModel();
      const message = goalKickoffMessage(objective, successCriteria);
      try {
        await prepareChatGoalDraft(draftKey, { objective, successCriteria });
      } catch (cause) {
        throw new Error(goalErrorCopy(cause));
      }
      // Same stored-set rule as the send path: live rows can carry a
      // transcript identity before they exist in stored history, so the
      // anchor must come from the stored list itself.
      const sentAfterStoredMessage = historicalMessages.findLast((entry) =>
        entry.role === "user" && transcriptMessageSessionId(entry) !== undefined
      );
      const pending: PendingChatMessage = {
        afterStreamIndex: newestHydration.session.streamIndex,
        goalBootstrapUntil: Date.now() + GOAL_BOOTSTRAP_WINDOW_MS,
        attachments: [],
        attachmentSignatures: [],
        previousUserMessageId: displayMessages.findLast((entry) => entry.role === "user")?.id ?? null,
        sentAfterStoredMessageId: sentAfterStoredMessage === undefined
          ? null
          : transcriptMessageKey(sentAfterStoredMessage),
        text: message
      };
      keepPendingChatMessage(pendingKeyRef.current, pending);
      setPendingSent(pending);
      let createStarted = false;
      try {
        await onSendStarted?.(draftKey, pending);
        createStarted = true;
        const startedSessionId = await startGoalSession({ getToken, draftKey, message });
        movePendingChatMessage(pendingKeyRef.current, startedSessionId);
        pendingKeyRef.current = startedSessionId;
        setStartedGoalSessionId(startedSessionId);
        onSessionIdentified?.(draftKey, startedSessionId);
        onSessionStarted(startedSessionId);
      } catch (cause) {
        if (!createStarted || (cause instanceof GoalSessionCreateError && cause.delivery === "rejected")) {
          clearDraft(draftKey);
          clearPendingChatMessage(pendingKeyRef.current, draftKey);
          setPendingSent(null);
          onSendRejected?.(draftKey, undefined, pending.deliveryId);
        }
        throw cause;
      }
      return;
    }
    if (retired) throw new Error("Send a normal message first to start a fresh Eve session.");
    const created = await startChatGoal(sessionId, { objective, successCriteria });
    setGoal(created);
    void refreshGoal();
  }, [displayMessages, draftKey, getToken, historicalMessages, newestHydration.session.streamIndex, onSendRejected, onSendStarted, onSessionIdentified, onSessionStarted, onSettleModel, readOnly, refreshGoal, retired, sessionId, setPendingSent]);
  /**
   * `/feedback` leaves the workspace rather than becoming a turn: the note
   * goes to the people who build Puffle, named with the chat it was typed in.
   * A failure is rethrown as copy, because the composer shows what it catches
   * and keeps the note in the box to retry.
   */
  const onFeedback = useCallback(async (note: string) => {
    try {
      await sendFeedback(note, sessionId);
    } catch (cause) {
      throw new Error(feedbackErrorCopy(cause));
    }
    showToast(FEEDBACK_SENT_HINT, "success");
  }, [sessionId, showToast]);
  const onGoalCommand = useCallback((command: GoalSlashCommand) => {
    if (command.id === "goal") setGoalDialogOpen(true);
    else {
      const action = command.id === "goal-pause" ? "pause" : command.id === "goal-continue" ? "continue" : "stop";
      void updateGoal(action).catch((cause: unknown) => setError(goalErrorCopy(cause)));
    }
  }, [updateGoal]);
  const viewGoalRequest = useCallback(() => {
    if (goal?.requestId === null || goal?.requestId === undefined) return;
    const request = Array.from(document.querySelectorAll<HTMLElement>("[data-goal-request-id]")).find(
      (element) => element.dataset.goalRequestId === goal.requestId
    );
    request?.scrollIntoView({ behavior: "smooth", block: "center" });
    request?.focus({ preventScroll: true });
  }, [goal?.requestId]);
  const activeGoalTurn = goal !== null && goal.lifecycleStatus === "active" && goal.activeTurnId !== null &&
    goal.activeTurnId === (followed ?? turnIdRef.current);

  useEffect(() => {
    if (sessionId === undefined || agent.events.length === 0) return;
    void refreshGoal(true);
  }, [agent.events.length, refreshGoal, sessionId]);

  /**
   * The message that rolled this chat over is sent into the fresh session as
   * soon as this mount has one to send into, which is what makes discovering a
   * dead session cost the reader nothing: they pressed enter once, so they do
   * not press it again. It runs once per mount, and the message is taken out of
   * the map before it is sent, so a rollover chain cannot send it twice.
   */
  useEffect(() => {
    if (continuedFrom === undefined || sessionId !== undefined || resentRef.current) return;
    // The fresh session takes no send until it has finished opening.
    if (waitingForStoredContext || awaitingInitialReplay) return;
    const waiting = rolloverResends.get(draftKey);
    if (waiting === undefined) return;
    if (waiting.draftSnapshot !== undefined && fileDraft?.restoring) return;
    resentRef.current = true;
    rolloverResends.delete(draftKey);
    void submit(waiting.text, waiting.attachments, { draftSnapshot: waiting.draftSnapshot, resent: true, turnPolicy: "queue" }).catch((cause: unknown) => {
      // No composer is waiting on this send to put its text back, so a refusal returns it to the box.
      if (!mountedRef.current || refusedRolloverDrafts.has(draftKey)) return;
      const refusedDraft = { attachments: waiting.attachments, text: waiting.text };
      refusedRolloverDrafts.set(draftKey, refusedDraft);
      setRestoredRolloverSubmission(refusedDraft);
      keepDraft(draftKey, waiting.text, waiting.attachments);
      setError(sendFailureMessage(cause));
    });
  }, [awaitingInitialReplay, continuedFrom, draftKey, fileDraft?.restoring, sessionId, submit, waitingForStoredContext]);

  /**
   * Runs the resend a member asked for once reconciliation has re-read this
   * chat's durable tail without proving the original send arrived. The replay
   * is the only read that can surface the receipt, so the intent waits out
   * every in-flight read before deciding; a message those reads did prove is
   * dropped here rather than sent a second time.
   */
  useEffect(() => {
    const resend = unconfirmedResends.get(draftKey);
    if (resend === undefined) return;
    // The ref covers a check started earlier in this same commit, before its
    // state update has rendered.
    if (reconcilingDelivery || deliveryReconciliationInFlight.current
      || awaitingInitialReplay || waitingForStoredContext || historyStatus === "loading") return;
    // The reconciliation cooldown ends on a timer, but the durable tail it
    // re-read can still be streaming in: resuming is the only state that says
    // that read has finished, so the resend must wait it out or a late receipt
    // arrives beside a duplicate turn.
    if (agent.status === "resuming") return;
    // Every send refusal the submit below still checks has to be quiet first,
    // or the resend is dropped by a check the intent cannot see coming.
    if (inFlightRef.current || modelSelectionNeedsReplacement(model)) return;
    if (unconfirmedPending === null) {
      unconfirmedResends.delete(draftKey);
      return;
    }
    // The clearing effect above still has this render to run when a receipt
    // or the stored transcript just proved delivery; resending alongside it
    // would race the settlement it is about to record.
    if (unconfirmedIsReplayed || unconfirmedIsStored) return;
    // Arming the intent is what lets this send past the uncertain-delivery
    // gate inside submit; the send itself takes the intent back out.
    unconfirmedResends.set(draftKey, { ...resend, ready: true });
    void submit(resend.text, resend.attachments, {
      resent: true,
      ...(resend.retryMessageId === undefined ? {} : { retryMessageId: resend.retryMessageId })
    }).catch(() => undefined);
  }, [agent.status, awaitingInitialReplay, draftKey, historyStatus, model, reconcilingDelivery, submit, unconfirmedIsReplayed, unconfirmedIsStored, unconfirmedPending, waitingForStoredContext]);

  const beginQueueEdit = useCallback((id: number): boolean => {
    if (sendingQueued.current === id || queueRemovalPending(queuedRef.current, id)) return false;
    const next = beginQueuedEdit(queuedRef.current, id);
    if (next === null) return false;
    if (!keepQueue(queueKey, next)) {
      setError("The queue edit could not be saved. Keep this page open and try again.");
      return false;
    }
    changeQueue(() => next);
    setError(null);
    return true;
  }, [changeQueue, queueKey]);

  const cancelQueueEdit = useCallback((id: number): boolean => {
    const next = cancelQueuedEdit(queuedRef.current, id);
    if (next === null || sendingQueued.current === id) return false;
    if (!keepQueue(queueKey, next)) {
      setError("The queue edit could not be saved. Keep this page open and try again.");
      return false;
    }
    changeQueue(() => next);
    setError(null);
    return true;
  }, [changeQueue, queueKey]);

  const updateQueueEdit = useCallback(async (
    id: number, text: string, attachments: readonly ComposerAttachment[]
  ): Promise<void> => {
    const durableAttachments = await persistQueuedAttachments(attachments);
    const next = updateQueuedEdit(queuedRef.current, id, { text, attachments: durableAttachments });
    if (next === null || sendingQueued.current === id) throw new Error("This queued message is no longer available to edit.");
    if (!keepQueue(queueKey, next)) throw new Error("The queue edit could not be saved. Keep this page open and try again.");
    changeQueue(() => next);
    queuedTimingsRef.current.set(id, { submittedAt: performance.now(), paintExcluded: document.visibilityState !== "visible" });
    setError(null);
  }, [changeQueue, queueKey]);

  const enqueue = useCallback(
    (text: string, attachments: readonly ComposerAttachment[], timing?: ChatSubmitTiming, draftDeliveryId?: string): boolean | Promise<boolean> => {
      if (queuePreparing.current) {
        setError("A queued message is still being saved. Please try again.");
        return false;
      }
      const save = (durableAttachments: readonly ComposerAttachment[]): boolean => {
        if (!mountedRef.current || queuedUnder.current !== queueKey) return false;
        const previousLength = queuedRef.current.length;
        const added = queueMessage(queuedRef.current, { text, attachments: durableAttachments,
          ...(draftDeliveryId === undefined ? {} : { draftDeliveryId }) });
        if (added.length === previousLength) {
          setError("The queue is full.");
          return false;
        }
        const next = queuePausedRef.current ? pauseQueued(added) : added;
        // The composer clears its draft only after the complete queue is stored.
        if (!keepQueue(queueKey, next)) {
          setError("The queued message could not be saved. Please try again.");
          return false;
        }
        queuedRef.current = next;
        const entry = next.at(-1);
        if (next.length > previousLength && entry !== undefined && timing !== undefined) queuedTimingsRef.current.set(entry.id, timing);
        if (entry !== undefined) {
          // Why this message was queued instead of sent, at the moment it was.
          const context = queueContextRef.current();
          const refused = steerRefusedRef.current;
          steerRefusedRef.current = false;
          trace.record("queue", { ...context, queue_id: entry.queueId ?? String(entry.id), reason: "queue", status: "accepted",
            pending_count: next.length,
            queue_entry: refused ? [...(context.queue_entry ?? []), "steer_refused"] : context.queue_entry });
        }
        setQueued(next);
        setError(null);
        return true;
      };
      const saveOwned = (durableAttachments: readonly ComposerAttachment[]): boolean | Promise<boolean> => {
        if (draftDeliveryId === undefined) return save(durableAttachments);
        if (fileDraft === undefined) return false;
        return fileDraft.markDispatched(draftDeliveryId).then(() => save(durableAttachments));
      };
      // Text and prepared data URLs must persist before an immediate unmount.
      if (!attachments.some(attachment => attachment.file !== undefined && !attachment.url.startsWith("data:"))) {
        return saveOwned(attachments.map(({ file, ...attachment }) => attachment));
      }
      queuePreparing.current = true;
      return persistQueuedAttachments(attachments).then(saveOwned).catch(() => {
        setError("The queued file could not be saved. Please try again.");
        return false;
      }).finally(() => {
        queuePreparing.current = false;
        if (mountedRef.current) setSettled(count => count + 1);
      });
    },
    [fileDraft, queueKey]
  );

  const queueFromComposer = useCallback(
    (text: string, attachments: readonly ComposerAttachment[], timing?: ChatSubmitTiming, snapshot?: ComposerDraftSnapshot): boolean | Promise<boolean> => {
      if (snapshot === undefined || fileDraft === undefined) return enqueue(text, attachments, timing);
      return (async () => {
        const receipt = `queued-${crypto.randomUUID()}`;
        await fileDraft.claim(receipt, snapshot, { queued: true });
        let queued: boolean;
        try {
          queued = await enqueue(text, attachments, timing, receipt);
        } catch (cause) {
          await fileDraft.settle(receipt, "rejected").catch(() => undefined);
          throw cause;
        }
        // The persisted queue owns these bytes once enqueue succeeds. A failed
        // local cleanup must not restore an already queued message as a draft.
        await fileDraft.settle(receipt, queued ? "accepted" : "rejected").catch(() => undefined);
        return queued;
      })();
    },
    [enqueue, fileDraft]
  );

  /** Answers a parked runtime request without converting it into chat text. */
  const respondToInputRequest = useCallback(
    async (inputResponses: readonly InputResponse[]) => {
      if (inFlightRef.current) throw new Error("A response is already being sent.");
      const requestIds = new Set(inputResponses.map((response) => response.requestId));
      const alreadyPending = pendingQuestionBatchesRef.current.find((batch) =>
        batch.responses.length === inputResponses.length
        && batch.responses.every((response) => requestIds.has(response.requestId))
      );
      if (alreadyPending?.delivery !== "parked"
        && inputResponses.some((response) => resolvedAnswersRef.current.has(response.requestId))) {
        throw new Error("This question was already answered.");
      }
      const submittedQuestions = inputRequestMessages.filter((message) => message.parts.some((part) =>
        part.type === "dynamic-tool"
        && part.toolMetadata?.eve?.inputRequest?.kind === "question"
        && requestIds.has(part.toolMetadata.eve.inputRequest.requestId)
      ));
      const snapshots = submittedQuestions.map((message): RetainedInputQuestionMessage => {
        const index = displayedMessages.findIndex((candidate) =>
          candidate.id === message.id && candidate.metadata?.turnId === message.metadata?.turnId
        );
        return {
          message,
          index: Math.max(0, index),
          previousMessageId: index > 0 ? displayedMessages[index - 1]?.id : undefined,
          nextMessageId: index >= 0 ? displayedMessages[index + 1]?.id : undefined
        };
      });
      const pendingBatch: PendingClarifyingResponses = alreadyPending ?? {
        responses: inputResponses,
        questions: snapshots,
        minimumSequence: nextClarifyingResponseSequence(sessionEvents, [...requestIds]),
        delivery: "parked"
      };
      if (alreadyPending === undefined && !keepQuestionBatches([...pendingQuestionBatchesRef.current, pendingBatch])) {
        showToast("Your browser could not save these answers for reload. Keep this tab open until Puffle replies.", "error");
      }
      setRetainedInputQuestions((current) => {
        const next = [...current];
        for (const snapshot of snapshots) {
          const message = snapshot.message;
          const previous = next.findIndex((candidate) =>
            candidate.message.id === message.id && candidate.message.metadata?.turnId === message.metadata?.turnId
          );
          const answeredPartCount = (candidate: EveMessage) => candidate.parts.filter((part) =>
            part.type === "dynamic-tool"
            && part.toolMetadata?.eve?.inputRequest?.kind === "question"
            && requestIds.has(part.toolMetadata.eve.inputRequest.requestId)
          ).length;
          if (previous < 0) next.push(snapshot);
          else if (answeredPartCount(message) > answeredPartCount(next[previous]!.message)) next[previous] = snapshot;
        }
        return next;
      });
      if (agentStatus !== "ready" && agentStatus !== "error") {
        // Eve refuses inputResponses while a turn is live, and a collapsed
        // card's answer can be sent while the asking turn is still delivering
        // its epilogue. Park the response until the turn settles so a fast
        // answer is not dropped; marking it as sending now keeps the composer
        // closed in the meantime.
        parkedInputResponsesRef.current = inputResponses;
        setSendingClarifyingQuestions(
          openClarifyingQuestionsRef.current.filter((question) =>
            requestIds.has(question.toolMetadata?.eve?.inputRequest?.requestId ?? "")
          )
        );
        return;
      }
      inFlightRef.current = true;
      keepQuestionBatches(pendingQuestionBatchesRef.current.map((batch) =>
        batch === pendingBatch ? { ...batch, delivery: "dispatched" } : batch
      ));
      setError(null);
      clearFailureNotice();
      setStalled(false);
      responseErrorRef.current = null;
      setDeliveryPending("response");
      const markAnswered = (answered: boolean) => setAnsweredRequests((current) => {
        const next = new Map(current);
        for (const response of inputResponses) {
          if (answered) next.set(response.requestId, response);
          else next.delete(response.requestId);
        }
        return next;
      });
      setSendingClarifyingQuestions(
        openClarifyingQuestionsRef.current.filter((question) =>
          requestIds.has(question.toolMetadata?.eve?.inputRequest?.requestId ?? "")
        )
      );
      markAnswered(true);
      const startedAt = performance.now();
      let path: InputResponsePath = "agent_run_handoff";
      let step: InputResponseStep = "agent_run_handoff";
      try {
        // An agent's run that waits on these cards takes the answer through Puffle,
        // which gives Eve the same answer as the agent so the run can finish. Any
        // other chat answers the card directly only after Puffle confirms there
        // is no waiting run. A lost hand-off may already have recorded the answer;
        // answering Eve as the person would cancel that run.
        const throughRun = shownSessionId !== undefined
          && (await answerAgentRunInput(shownSessionId, inputResponses)).handled;
        if (throughRun && shownSessionId !== undefined) {
          step = "replay_reconciliation";
          setReconnecting(true);
          onRetryHistory?.();
          onReplayRequested(draftKey, shownSessionId, recoveryHydrationRef.current);
        } else {
          path = "eve_response";
          step = "eve_response";
          // As with send, omit the idle retry limit so Eve follows until settlement.
          await agent.respond([...inputResponses]);
        }
        const responseError = responseErrorRef.current as Error | null;
        if (responseError !== null) {
          step = "stream_confirmation";
          throw new Error(responseError.message);
        }
      } catch (cause: unknown) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        const rejected = error instanceof InputResponseRejectedError || explicitClientRejection(error) || unresumableDelivery(error);
        setSendingClarifyingQuestions([]);
        reportInputResponseFailure(step === "stream_confirmation" ? responseErrorRef.current : cause, {
          sessionId, requestCount: requestIds.size, path, step, delivery: rejected ? "rejected" : "unconfirmed", startedAt
        });
        if (rejected) {
          markAnswered(false);
          keepQuestionBatches(pendingQuestionBatchesRef.current.filter((batch) =>
            batch.responses.length !== inputResponses.length
            || batch.responses.some((response) => !requestIds.has(response.requestId))
          ));
          throw error;
        }
        // A stream failure after HTTP acceptance cannot prove the answers
        // were rejected. Keep the browser receipt until replay settles them.
        keepQuestionBatches(pendingQuestionBatchesRef.current.map((batch) =>
          batch.responses.length === inputResponses.length
            && batch.responses.every((response) => requestIds.has(response.requestId))
            ? { ...batch, delivery: "unconfirmed" }
            : batch
        ));
        setReconnecting(true);
      } finally {
        setDeliveryPending(null);
        inFlightRef.current = false;
      }
    },
    [agent, clearFailureNotice, displayedMessages, draftKey, inputRequestMessages, keepQuestionBatches, onReplayRequested, onRetryHistory, sessionEvents, sessionId, shownSessionId, setDeliveryPending, setReconnecting, showToast]
  );

  /**
   * Text typed while a question card is open is the answer, whichever send
   * route the composer picked for it: eve folds the words into the parked
   * request either way, and a steer that left them as a user turn would write
   * the same message into the transcript a second time. The parked branch of
   * {@link respondToInputRequest} holds the answer until eve can take it, so
   * folding here also keeps a live turn's composer closed.
   */
  const answerOrSend = useCallback(
    (text: string, attachments: readonly ComposerAttachment[], send: () => Promise<void>) => {
      const answers = attachments.length === 0
        ? composerAnswers(text, openClarifyingQuestionsRef.current)
        : [];
      return answers.length > 0 ? respondToInputRequest(answers) : send();
    },
    [respondToInputRequest]
  );

  const steer = useCallback(
    (text: string, attachments: readonly ComposerAttachment[], draftText?: string, timing?: ChatSubmitTiming, draftSnapshot?: ComposerDraftSnapshot, deliveryId?: string) =>
      answerOrSend(text, attachments, async () => {
        try {
          await submit(text, attachments, { deliveryId, draftSnapshot, draftText, timing, turnPolicy: "steer" });
        } catch (cause) {
          /**
           * eve refused the steer before the message went out: the session
           * inbox had not opened yet, or the running turn ended first. The
           * message still belongs to this chat, so it joins the same queue a
           * ctrl/cmd+enter message takes and sends once eve can take it. Every
           * other refusal (a dead session the rollover already carries the
           * text through, a rejection a retry would hit again, or a queue with
           * no room left) reaches the composer as the rejection it was before.
           */
          if (undeliveredSteer(cause) && !queueFull(queuedRef.current)) {
            steerRefusedRef.current = true;
            try {
              if (await queueFromComposer(text, attachments, timing, draftSnapshot)) return;
            } finally {
              // A queue that refused the message must not label the next one.
              steerRefusedRef.current = false;
            }
          }
          throw cause;
        }
      }),
    [answerOrSend, queueFromComposer, submit]
  );

  /**
   * Taking a message back out, which only makes sense while it is still waiting:
   * the message being sent is already with eve, and dropping it there would lose
   * text the composer cleared when it queued it if the send then failed.
   */
  const removeQueued = useCallback(
    (id: number) => {
      if (sendingQueued.current === id || queueRemovalPending(queuedRef.current, id)) return;
      // A send that ended without a receipt leaves its delivery on the row.
      // Removing the row gives that send up, so the uncertain send it left
      // blocking the composer goes too.
      const delivery = queuedRef.current.find(message => message.id === id)?.delivery;
      if (delivery !== undefined && unconfirmedPending?.deliveryId === delivery.deliveryId) dismissUnconfirmedDelivery();
      const remove = () => {
        if (sendingQueued.current === id) return;
        if (readinessRefusals.current?.id === id) readinessRefusals.current = null;
        changeQueue((waiting) => dropQueued(waiting, id));
        queuedTimingsRef.current.delete(id);
      };
      const receipt = queuedRef.current.find(item => item.id === id)?.draftDeliveryId;
      if (receipt === undefined) remove();
      else {
        const held = failQueued(queuedRef.current, id);
        changeQueue(() => held);
        if (!keepQueue(queueKey, held)) {
          setError("The queued message could not be removed. Keep this page open and try again.");
          return;
        }
        if (fileDraft === undefined) {
          setError("The queued file draft could not be opened safely. Reload to try again.");
          return;
        }
        pendingQueueRemovals.set(receipt, queueKey);
        void fileDraft.settle(receipt, "accepted")
          .then(() => {
            if (!removeStoredQueuedDraft(pendingQueueRemovals.get(receipt) ?? queueKey, receipt)) {
              throw new Error("The queued message could not be removed. Keep this page open and try again.");
            }
          })
          .catch((cause: unknown) => setError(sendFailureMessage(cause)))
          .finally(() => pendingQueueRemovals.delete(receipt));
      }
    },
    [changeQueue, dismissUnconfirmedDelivery, fileDraft, queueKey, unconfirmedPending]
  );

  const moveQueuedMessage = useCallback((id: number, direction: -1 | 1): boolean => {
    const next = moveQueued(queuedRef.current, id, direction, sendingQueued.current);
    if (next === queuedRef.current) return false;
    const failure = "The queue order could not be saved. Keep this page open and try again.";
    if (!keepQueue(queueKey, next)) {
      setError(failure);
      return false;
    }
    changeQueue(() => next);
    setError(current => current === failure ? null : current);
    return true;
  }, [changeQueue, queueKey]);

  const retryQueuedMessage = useCallback(
    (id: number) => {
      if (sendingQueued.current === id || queueRemovalPending(queuedRef.current, id)) return;
      if (queuePausedRef.current && !resumeQueue()) return;
      if (readinessRefusals.current?.id === id) readinessRefusals.current = null;
      changeQueue((waiting) => retryQueued(waiting, id));
      queuedTimingsRef.current.set(id, { submittedAt: performance.now(), paintExcluded: document.visibilityState !== "visible" });
    },
    [changeQueue, resumeQueue]
  );

  const deliverQueued = useCallback((candidate: QueuedMessage, queuedNow = false): Promise<void> => {
    if (sendingQueued.current !== null || inFlightRef.current) return Promise.resolve();
    const next = queuedForDelivery(queuedRef.current, candidate);
    if (next === undefined || (!queuedNow && next.failed === true)) return Promise.resolve();
    sendingQueued.current = next.id;
    setSendingId(next.id);
    if (queuedNow && next.failed === true) {
      changeQueue(waiting => waiting.map(message => message.id === next.id ? { ...message, failed: false } : message));
    }
    return submit(next.text, next.attachments, {
      queuedId: next.id,
      queuedNow,
      timing: queuedTimingsRef.current.get(next.id),
      turnPolicy: queuedNow && running ? "steer" : "queue"
    })
      .then(() => {
        if (!mountedRef.current) return;
        readinessRefusals.current = null;
        changeQueue((waiting) => dropQueued(waiting, next.id));
        queuedTimingsRef.current.delete(next.id);
      })
      .catch((cause) => {
        if (cause instanceof QueuedSendDetachedError) return;
        {
          // The delivery records say what the request did. This says what the
          // queue made of it: retried, parked as failed, or held by Stop.
          const status = (cause as { status?: unknown } | null)?.status;
          const notReady = sessionNotReady(cause);
          const refusals = notReady ? (readinessRefusals.current?.id === next.id ? readinessRefusals.current.count : 0) + 1 : 0;
          trace.record("queue", { ...queueContextRef.current(), queue_id: next.queueId ?? String(next.id),
            status: cause instanceof QueuedSendStoppedError ? "stopped" : cause instanceof UnconfirmedSendError ? "uncertain"
              : notReady && !queuedNow && refusals <= MAX_READINESS_REFUSALS ? "waiting" : "failed",
            reason: cause instanceof QueuedSendStoppedError ? "cancel" : notReady ? "retry" : typeof status === "number" ? "http" : "error",
            error_name: traceErrorName(cause), session_not_ready: notReady, queued_now: queuedNow,
            ...(refusals === 0 ? {} : { refusal_count: refusals }),
            ...(typeof status === "number" && Number.isSafeInteger(status) && status >= 0 ? { http_status: status } : {}) });
        }
        if (!mountedRef.current) {
          const deliveryId = queuedRef.current.find(message => message.id === next.id)?.delivery?.deliveryId;
          if (deliveryId !== undefined && !(cause instanceof UnconfirmedSendError)) failStoredQueuedDelivery(queueKey, deliveryId);
          return;
        }
        const restored = queuedRef.current.map(message => {
          if (message.id !== next.id || cause instanceof UnconfirmedSendError) return message;
          const { delivery: _delivery, deliveryState: _state, ...waiting } = message;
          return waiting;
        });
        if (queuedNow) {
          queuePausedRef.current = true;
          setQueuePaused(true);
          if (!(cause instanceof QueuedSendStoppedError) && !(cause instanceof UnconfirmedSendError)) {
            setError(sendFailureMessage(cause));
          }
          const held = pauseQueued(cause instanceof UnconfirmedSendError ? restored : failQueued(restored, next.id).map(message => {
            if (message.id !== next.id || !(cause instanceof QueuedSendStoppedError)) return message;
            const { failed: _failed, ...waiting } = message;
            return waiting;
          }));
          if (!keepQueue(queueKey, held)) setError("The queue is held on this page, but saving it failed. Keep this page open.");
          changeQueue(() => held);
          return;
        }
        // Only automatic drains retry bounded readiness refusals without a click.
        changeQueue(() => {
          if (!sessionNotReady(cause)) return failQueued(restored, next.id);
          const refusals = readinessRefusals.current?.id === next.id
            ? readinessRefusals.current.count + 1
            : 1;
          if (refusals > MAX_READINESS_REFUSALS) return failQueued(restored, next.id);
          readinessRefusals.current = { id: next.id, count: refusals };
          return retryQueued(restored, next.id);
        });
      })
      .finally(() => {
        sendingQueued.current = null;
        setSendingId(null);
      });
  }, [changeQueue, queueKey, running, submit]);

  const sendQueuedNow = useCallback((id: number): Promise<void> | undefined => {
    const next = queuedRef.current.find(message => message.id === id);
    if (next === undefined || next.editing || queueRemovalPending(queuedRef.current, id) || next.delivery !== undefined || sessionId === undefined || cancellingRef.current || unconfirmedDelivery
      || accessPending || retired || awaitingInitialReplay || waitingForStoredContext || pendingInputRequest
      || sendingClarifyingQuestions.length > 0 || agent.status === "resuming") return;
    return deliverQueued(next, true);
  }, [accessPending, agent.status, awaitingInitialReplay, deliverQueued, pendingInputRequest, retired, sendingClarifyingQuestions.length, sessionId, unconfirmedDelivery, waitingForStoredContext]);

  useEffect(() => {
    if (!queuePaused || queued.length > 0 || cancelling || running || queuePreparing.current) return;
    queuePausedRef.current = false;
    setQueuePaused(false);
  }, [cancelling, queuePaused, queued.length, running, settled]);

  /**
   * Empties the queue one message at a time, and only once eve can take a turn
   * again: a queued message is a message this chat has already accepted, so the
   * chat owns the sending rather than the composer that is no longer holding it.
   *
   * A send eve refused leaves its message at the front of the queue and stops
   * the flush, so a chat eve is refusing does not retry it into a loop. Queuing
   * or removing a message is what asks for another attempt. A turn that ended
   * badly is not that: eve takes a new turn from `error` as readily as from
   * `ready`, and waiting for a status that only the member's next message can
   * restore is how the rest of the queue sits there unsent.
   */
  const queueWaitTrace = useRef<{ id: string; key: string; startedAt: number } | undefined>(undefined);
  // A send during an opening replay goes past it unless one of these holds it.
  const replayHolds: ChatReplayHold[] = !initialReplayPending || sendsPastReplay ? [] : [
    ...(recoveryReason === "unseen-turn" ? ["unseen_turn" as const] : []),
    ...(running ? ["running" as const] : []),
    ...(sessionId === undefined ? ["missing_session" as const] : []),
    ...(executionError !== undefined ? ["execution_error" as const] : []),
    ...(serverStatus === "failed" ? ["failed_chat" as const] : []),
    ...(!execution.ready ? ["execution_not_ready" as const] : [])
  ];
  // What makes the composer queue a message rather than send it.
  const queueEntry: ChatQueueEntry[] = [
    ...(replayHoldsSends ? ["replay" as const] : []),
    ...(waitingForStoredContext ? ["stored_context" as const] : []),
    ...(reconnectingQuestion ? ["reconnecting_question" as const] : []),
    ...(running ? ["running" as const] : []),
    ...(followed !== undefined ? ["following" as const] : []),
    ...(queuePaused ? ["paused" as const] : [])
  ];
  const queueContext: ChatTraceFields = {
    recovery_reason: recoveryReason ?? "opening",
    sends_past_replay: sendsPastReplay,
    replay_holds: replayHolds,
    queue_entry: queueEntry,
    chat_status: serverStatus ?? "unknown",
    agent_status: CHAT_AGENT_STATUSES.find(known => known === agentStatus) ?? "unknown",
    history_status: historyStatus ?? "ready",
    execution_error: executionError !== undefined,
    running
  };
  const queueContextKey = JSON.stringify(queueContext);
  queueContextRef.current = () => queueContext;
  useEffect(() => {
    const next = visibleQueued[0];
    if (next === undefined) {
      if (queueWaitTrace.current !== undefined) {
        trace.record("queue", { queue_id: queueWaitTrace.current.id, status: "stopped", reason: "update", pending_count: 0 });
        queueWaitTrace.current = undefined;
      }
      queueSnapshotRef.current = undefined;
      return;
    }
    const blockers = chatQueueBlockers({
      paused: queuePausedRef.current,
      restoring_queue: restoredQueueDraftKey.current !== queueDraftKey && readQueue(queueDraftKey).length > 0,
      failed_message: next.failed === true,
      editing: next.editing === true,
      removing: queueRemovalPending(queuedRef.current, next.id),
      sending_queue: sendingQueued.current !== null,
      in_flight: inFlightRef.current,
      missing_session: sessionId === undefined && continuedFrom === undefined,
      access_pending: accessPending || readAuthError !== undefined,
      running,
      pending_input: pendingInputRequest,
      retired,
      execution_not_ready: !execution.ready,
      replay_pending: !running && initialReplayPending,
      stored_context: waitingForStoredContext,
      agent_not_ready: !abandoned && agentStatus !== "ready" && agentStatus !== "error"
    });
    const id = next.queueId ?? String(next.id);
    // The context is part of the key: a hold that changes its reason while the
    // blocker stays the same is a transition worth a record.
    const key = JSON.stringify([id, blockers, visibleQueued.length, queueContextKey]);
    const previous = queueWaitTrace.current;
    const startedAt = previous?.id === id ? previous.startedAt : performance.now();
    const report = (reason: "send" | "unavailable" | "snapshot") => {
      const submittedAt = queuedTimingsRef.current.get(next.id)?.submittedAt;
      const refusals = readinessRefusals.current?.id === next.id ? readinessRefusals.current.count : 0;
      trace.record("queue", { ...queueContextRef.current(), queue_id: id, queue_blockers: blockers, pending_count: visibleQueued.length,
        status: blockers.length === 0 ? "started" : "waiting", reason,
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        ...(refusals === 0 ? {} : { refusal_count: refusals }),
        ...(submittedAt === undefined ? {} : { queue_wait_ms: Math.max(0, Math.round(performance.now() - submittedAt)) }) });
    };
    if (previous?.key !== key) {
      report(blockers.length === 0 ? "send" : "unavailable");
      queueWaitTrace.current = { id, key, startedAt };
    }
    queueSnapshotRef.current = blockers.length === 0 ? undefined : () => report("snapshot");
    if (blockers.length > 0) return;
    void deliverQueued(next);
  }, [queueContextKey, abandoned, accessPending, readAuthError, agentStatus, execution.ready, initialReplayPending, continuedFrom, deliverQueued, pendingInputRequest, queueDraftKey, queuePaused, retired, running, sessionId, settled, visibleQueued, waitingForStoredContext]);

  /**
   * Keeps the stored queue level with this one, so a reload or a rollover into a
   * fresh session finds the messages that were still waiting: the composer
   * cleared them on queuing, so this is the only copy.
   */
  useEffect(() => {
    if (restoredQueueDraftKey.current !== queueDraftKey) {
      const restored = readQueue(queueDraftKey);
      if (queueDraftKey !== undefined && restored.length > 0) {
        const merged = mergeQueued(restored, queuedRef.current, queueDraftKey);
        const paused = queuePausedRef.current || merged.some((message) => message.paused === true);
        const next = paused ? pauseQueued(merged) : merged;
        if (!keepQueue(queueKey, next)) {
          setError("Earlier queued messages could not be restored. Free browser storage and reload to try again.");
          return;
        }
        rememberQueueRemovalLocation(next, queueKey);
        restoredQueueDraftKey.current = queueDraftKey;
        queuePausedRef.current = paused;
        setQueuePaused(paused);
        queuedRef.current = next;
        setQueued(next);
        return;
      }
      restoredQueueDraftKey.current = queueDraftKey;
    }
    const previous = queuedUnder.current;
    const kept = keepQueue(queueKey, queuedRef.current);
    if (kept) rememberQueueRemovalLocation(queuedRef.current, queueKey);
    /**
     * The chat's own identity moved: it minted a session, or rolled over into a
     * fresh one. The copy under the old name goes only once the new one is
     * written, so a write the browser's storage quota refuses leaves the
     * messages somewhere rather than nowhere.
     */
    if (previous !== null && previous !== queueKey && kept) clearQueue(previous, queueKey);
    if (queueDraftKey !== undefined && queueDraftKey !== queueKey) {
      if (kept) clearQueue(queueDraftKey, queueKey);
    }
    if (kept) queuedUnder.current = queueKey;
  }, [queueDraftKey, queueKey, queued]);

  /**
   * A response parked behind a live turn goes out once the asking turn
   * settles: eve accepts inputResponses only while the session is waiting, and
   * an errored turn surfaces the refusal through the normal response path.
   */
  useEffect(() => {
    const parked = parkedInputResponsesRef.current
      ?? pendingQuestionBatchesRef.current.find((batch) => batch.delivery === "parked")?.responses
      ?? null;
    if (parked === null || (agentStatus !== "ready" && agentStatus !== "error")) return;
    parkedInputResponsesRef.current = null;
    void respondToInputRequest(parked).catch((cause: unknown) => {
      setError(sendFailureMessage(cause));
    });
  }, [agentStatus, pendingQuestionBatches, respondToInputRequest]);

  /**
   * What plain enter in the composer does. While a question card is open, text
   * that answers it is the answer: eve would read it that way anyway and record
   * the message as a user turn too, so the transcript would show the same words
   * twice. Text that answers no open card, or a message carrying attachments, is a
   * message like any other, and eve closes the cards it walked past.
   */
  /** The first message of an empty chat goes out in the shape its context asks for. */
  const shapeFirstMessage = composerContext?.firstMessage;
  const outgoing = useCallback(
    (text: string) => (empty && shapeFirstMessage !== undefined ? shapeFirstMessage(text) : text),
    [empty, shapeFirstMessage]
  );
  const sendFromComposer = useCallback(
    (text: string, attachments: readonly ComposerAttachment[], draftText?: string, timing?: ChatSubmitTiming, draftSnapshot?: ComposerDraftSnapshot, deliveryId?: string) =>
      answerOrSend(text, attachments, () => {
        const shaped = outgoing(text);
        // A reshaped message still settles the composer by what was typed.
        // A held turn takes its person's message as a steer, which withdraws
        // the cards it walked past, as a new turn closed them before.
        return submit(shaped, attachments, {
          deliveryId, draftSnapshot, draftText: draftText ?? (shaped === text ? undefined : text), timing,
          turnPolicy: heldOnInputRef.current ? "steer" : "queue"
        });
      }),
    [answerOrSend, outgoing, submit]
  );
  const retryCodexMessage = () => {
    if (retryableCodexMessage === undefined || !modelConnectionAvailable || inFlightRef.current) return;
    void submit(messageText(retryableCodexMessage), [], { retryMessageId: retryableCodexMessage.id })
      .catch(cause => setError(sendFailureMessage(cause)));
  };
  const onTextPaint = useCallback((turnId: string) => experience.textPainted(turnId), [experience]);
  const agentRunPending = agentTasks.some(task => task.state === "working" || task.state === "needs_person");
  useEffect(() => {
    if (sessionId === undefined || onAgentRunPendingChange === undefined) return;
    onAgentRunPendingChange(sessionId, agentRunPending);
    return () => onAgentRunPendingChange(sessionId, false);
  }, [agentRunPending, onAgentRunPendingChange, sessionId]);
  const shouldMeasureTextPaint = useCallback((turnId: string) => experience.needsTextPaint(turnId), [experience]);

  const [confirmingChatDeletion, setConfirmingChatDeletion] = useState(false);
  const [renamingChat, setRenamingChat] = useState(false);
  const [sharingChat, setSharingChat] = useState(false);
  const [dismissedExecutionError, setDismissedExecutionError] = useState<string>();

  const [commandPicker, setCommandPicker] = useState<"plugins" | "run" | null>(null);
  const closeCommandPicker = useCallback(() => setCommandPicker(null), []);
  const openComputerScreen = useCallback((screen: "vm" | "browser") => {
    setPaneScreen((current) => ({ screen, request: current.request + 1 }));
    openRightPane("computer");
  }, [openRightPane]);
  const runAgentFromCommand = useCallback((picked: SavedAgent) => {
    setCommandPicker(null);
    void queueManualAgentRun(picked.agentId).then(
      () => showToast(`Run queued for ${picked.name}.`, "success"),
      (cause: unknown) => showToast(cause instanceof Error ? cause.message : "Could not queue the run. Try again.", "error")
    );
  }, [showToast]);
  const offeredChatCommands = useMemo(() => chatCommands({
    rename: onRenameChat !== undefined,
    // The computer pane opens only on a chat with a session, so a new chat offers neither screen yet.
    computer: !readOnly && !hideScreenButtons && surfaceSessionId !== undefined
  }), [hideScreenButtons, onRenameChat, readOnly, surfaceSessionId]);
  // `/agent` writes `@` into the draft itself, so it has no action here.
  const chatCommandActions = useMemo<Record<Exclude<ChatCommandId, "agent">, () => void>>(() => ({
    plugins: () => setCommandPicker("plugins"),
    new: () => onNewChat?.(),
    rename: () => setRenamingChat(true),
    run: () => setCommandPicker("run"),
    instructions: () => onOpenView?.("instructions"),
    memory: () => onOpenView?.("memory"),
    drive: () => onOpenView?.("drives"),
    invite: () => onOpenView?.("members"),
    usage: () => onOpenView?.("billing", "usage"),
    env: () => onOpenView?.("environment"),
    computer: () => openComputerScreen("vm"),
    browser: () => openComputerScreen("browser")
  }), [onNewChat, onOpenView, openComputerScreen]);
  const onChatCommand = useCallback((command: ChatCommand) => {
    if (command.id !== "agent") chatCommandActions[command.id]();
  }, [chatCommandActions]);
  const onChatCommandsShown = useCallback((ids: readonly ChatCommandId[]) => {
    if (ids.includes("plugins")) prefetchConnections();
  }, []);
  const commandPanel = commandPicker === "plugins" ? (
    <PluginsPicker
      onClose={closeCommandPicker}
      onManage={() => { setCommandPicker(null); onOpenView?.("connections"); }}
      onOpenPlugin={(pluginId) => { setCommandPicker(null); onOpenPlugin?.(pluginId); }}
    />
  ) : commandPicker === "run" ? <RunAgentPicker onClose={closeCommandPicker} onRun={runAgentFromCommand} userId={clerkUserId} /> : null;

  /** Cancels the exact parked turn when its durable approval deadline passes. */
  const expireApproval = useCallback(
    async (turnId: string) => {
      if (sessionId === undefined) throw new Error("This approval no longer has an active chat.");
      const status = await cancelTurn(sessionId, turnId, getToken);
      if (status === "no_active_turn") setAbandoned(true);
      if (status === "accepted" || status === "no_active_turn") {
        announceChatTerminalActivity({ sessionId, tenantKey });
        onReplayRequested(draftKey, sessionId, recoveryHydrationRef.current);
        onRetryHistory?.();
        return;
      }
      throw new Error("Puffle could not stop the expired approval.");
    },
    [draftKey, getToken, onReplayRequested, onRetryHistory, sessionId, tenantKey]
  );

  if (renderFailure !== null) throw renderFailure;
  /** A chat, or a page that takes a chat's top bar because it stands in for one. */
  const barred = !hideTopbar && (pane === null || topbarHeading !== undefined);
  // A new chat opens on its question alone; the bar returns once there is a chat to name.
  // Pages that stand in for a chat, such as an agent's, keep the bar for their own heading.
  const showTopbar = !hideTopbar && !(pane === null && empty && !computerOpen && topbarHeading === undefined);
  const sidebarToggle = sidebarHidden && (
    <button
      className="icon-button sidebar-show-button"
      type="button"
      aria-label="Show sidebar"
      aria-expanded={false}
      onClick={onToggleSidebar}
    >
      <PanelIcon />
    </button>
  );
  const computerToggle = pane === null && !readOnly && !hideScreenButtons && <Hint label={computerOpen ? "Close computer" : "Open computer"}><button className="icon-button computer-toggle" type="button" data-tour="computer" aria-label={computerOpen ? "Close computer" : "Open computer"} aria-expanded={computerOpen} onClick={toggleComputer}><MonitorIcon /></button></Hint>;
  /** A chat's own bar, a plain chat or an agent's conversation, where share and the chat menu sit. */
  const chatTopbar = barred && pane === null;
  const chatLinkId = sessionId ?? continuedFrom;
  // A page shown in place of the chat, such as an agent's first run, is not the chat whose controls failed.
  const executionFailure = readAuthError ?? executionError;
  const executionNotice = executionFailure !== undefined && executionFailure !== dismissedExecutionError && pane === null
    ? readAuthError ?? `${executionFailure.replace(/\.?$/, ".")} Please try again.`
    : undefined;
  // Shown with or without the composer, so a question or a read-only chat still offers the retry.
  const executionNoticeCard = executionNotice === undefined ? null : (
    <div className={cn(composerColumn, "shrink-0")}>
      <ComposerNotice
        actions={onRetryExecution === undefined ? undefined : [{ label: "Try again", onClick: () => {
          setLocalReadAuthError(undefined);
          setError(null);
          onRetryExecution();
        } }]}
        onDismiss={() => setDismissedExecutionError(executionFailure)}
      >
        {executionNotice}
      </ComposerNotice>
    </div>
  );

  return (
    <ChatTraceContext.Provider value={trace}>
    <ChatAppearanceProvider value={appearance}>
    {execution.driver}
    <div className={`workspace${barred ? " with-chat-topbar" : ""}${barred && !showTopbar ? " topbar-hidden" : ""}${!topbarRule || (pane === null && empty) ? " topbar-unruled" : ""}${sidebarHidden ? " sidebar-hidden" : ""}`} data-chat-appearance={appearance}>
      {(!barred || !showTopbar) && sidebarToggle}
      {showTopbar && (
        <header className={`topbar${barred ? " chat-topbar" : ""}${pane === null && rightPane === "computer" ? " with-right-pane" : ""}`} style={pane === null && rightPane === "computer" && rightPaneWidth !== null ? ({ "--right-pane-width": `${rightPaneWidth}px` } as CSSProperties) : undefined}>
          {barred && sidebarToggle}
          {/* Only a chat names itself up here, or a page standing in for one,
              such as an agent's before its conversation starts. A config pane
              already titles itself. */}
          {barred && (topbarHeading ?? (
            <span className="topbar-heading">
              <span className="topbar-title">{title}</span>
            </span>
          ))}
          <div className="topbar-actions">
            {barred && topbarActions}
            {pane === null && !readOnly && !hideScreenButtons && <WorkspaceScreensMenu openScreen={openScreen} onScreen={showPaneScreen} />}
            {statusLabel !== null && !(pane !== null && barred) && (
              <span role="status" aria-label={statusLabel} className={`status${waitingForYou ? " waiting" : active ? " running" : ""}`}>
                {reconnecting && active && <LoaderIcon className="spinner" />}
                <span className="status-label">{statusLabel}</span>
              </span>
            )}
            {/* The menu stays while access is checked: Share is always there, rename and delete join once allowed. */}
            {chatTopbar && (chatLinkId !== undefined || onRenameChat !== undefined || onDeleteChat !== undefined || onOpenAgentPage !== undefined) && (
              <ChatMenu title={title} onShareChat={shareMembers === undefined || sessionId === undefined ? undefined : () => setSharingChat(true)} onDeleteChat={onDeleteChat === undefined ? undefined : () => setConfirmingChatDeletion(true)} onOpenAgentPage={onOpenAgentPage} onRenameChat={onRenameChat === undefined ? undefined : () => setRenamingChat(true)} sessionId={chatLinkId} />
            )}
            {computerToggle}
            {/* Phones keep New chat in the header's top-right corner, where the sidebar's row is a drawer away. */}
            {chatTopbar && onNewChat !== undefined && (
              <button className="icon-button mobile-new-chat" type="button" aria-label="New chat" onClick={onNewChat}>
                <ComposeIcon />
              </button>
            )}
          </div>
        </header>
      )}

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-row">
      {pane !== null ? (
        <main
          className="main min-w-0 flex-1"
          aria-label={`${title} workspace`}
        >
          {/* Automations keeps the layout's own padding, like every other pane;
              only its column is widened, because its tables want the width. */}
          <div
            className={`layout ${paneTitle === "Agents" ? agentsLayout : ""}`}
          >
            {pane}
          </div>
          {/* A soft fade over the bottom edge says there is more to scroll, like the
              sidebar's recent chats. It is a strip rather than a mask, so modals
              rendered inside the page are never faded. */}
          <div aria-hidden className="pointer-events-none sticky bottom-0 -mt-9 h-9 bg-gradient-to-t from-[var(--bg)] to-transparent" />
        </main>
      ) : (
        /* The chat surface is AI Elements' own styling rather than console.css:
           a full-height column with the transcript scrolling above a pinned
           composer, or, on a chat with nothing in it yet, the composer itself
           centred under the question it answers. */
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-row" aria-label="Chat workspace" ref={chatRegion}>
          {/* Without the bar, a new chat still offers its computer from the same corner. */}
          {!hideTopbar && !showTopbar && computerToggle && <div className="workspace-screen-controls absolute right-3 top-1.5 z-10"><WorkspaceScreensMenu openScreen={openScreen} onScreen={showPaneScreen} />{computerToggle}</div>}
          <div className={cn(chatPane, "flex min-h-0 min-w-0 flex-1 flex-col", empty && "relative justify-center pb-16")}>
            {empty ? (
              <ChatOpening title={opening?.heading} />
            ) : (
              <OpenUiSendProvider value={readOnly || retired ? undefined : sendFromReply}>
                <Transcript
                  scrollKey={draftKey}
                  onTextPaint={onTextPaint}
                  shouldMeasureTextPaint={shouldMeasureTextPaint}
                  automationRunAt={automationRunAt}
                  canConnect={!readOnly && !retired && !cancelling}
                  historyStatus={historyStatus === "loading" && historicalMessages.length > 0 ? undefined : historyStatus}
                  catchingUp={readAuthError === undefined && (agent.status === "resuming" || initialReplayPending)}
                  partialResponse={hasPartialTranscriptResponse(sessionId, sessionEvents, historicalMessages, hydration.recoveredInputCount)}
                  messages={visibleMessages}
                  agentTasks={agentTasks}
                  laterEndings={historicalLaterEndings}
                  unconfirmedMessageIds={unconfirmedMessageIds}
                  memoryProposals={connectorMemoryProposals}
                  memoryDecisionPending={memoryDecisionPending}
                  onMemoryDecision={decideConnectorMemory}
                  agentEditProposals={agentEditProposals}
                  agentEditPending={agentEditPending}
                  onAgentEditDecision={retired ? undefined : decideAgentEdit}
                  onConnectionWaitFinished={followWokenConnection}
                  origin={chatOrigin}
                  onChatIndexChanged={onChatIndexChanged}
                  approvalDeadlines={approvalDeadlines}
                  onApprovalExpired={readOnly || retired || unanswerable ? undefined : expireApproval}
                  onInputResponses={!readOnly && agentStatus === "ready" && !retired && !unanswerable && !cancelling ? respondToInputRequest : undefined}
                  onRetryHistory={onRetryHistory}
                  failureActions={readOnly ? undefined : failure => failure === composerNotice ? [] : failureNoticeActions(failure)}
                  onLoadEarlierHistory={onLoadEarlierHistory}
                  historyLoading={historyLoading}
                  onRetryMessage={readOnly || retired ? undefined : ({ id, attachments, text }) => {
                    const pending = unconfirmedPending;
                    const retryAttachments = pending?.deliveryId !== undefined
                      && id === `${pending.deliveryId}:pending-user`
                      && pending.attachments.length === attachments.length ? pending.attachments : attachments;
                    void submit(text, retryAttachments, { retryMessageId: id }).catch(() => undefined);
                  }}
                  onSecretSaved={readOnly || retired ? undefined : (text) => {
                    void submit(text, [], { turnPolicy: "queue" }).catch(() => undefined);
                  }}
                  sessionId={shownSessionId ?? continuedFrom}
                  getToken={getToken}
                  subagentCalls={subagentCallsById}
                  questionsDead={retired || unanswerable || serverRunEnded}
                  onQuote={
                    retired
                      ? undefined
                      : (text, focus) =>
                        setSelectedQuote({ id: ++selectedQuoteId.current, text, focus })
                  }
                  onRate={sessionId === undefined && continuedFrom === undefined ? undefined : rate}
                  ratings={ratings}
                  running={active && !cancelling && readAuthError === undefined}
                  stopping={cancelling}
                  activeTurnSequence={runningSequence}
                  seconds={seconds}
                  waits={waits}
                  openWaits={openWaits}
                  runs={runs}
                  messageTimestamps={messageTimestamps}
                />
              </OpenUiSendProvider>
            )}
            {browserTaskAgent && !readOnly && !retired && !cancelling && <BrowserTaskRecoveryCard key={browserTaskAgent.agentId}
              agent={browserTaskAgent} onHelp={onBrowserTaskHelp} onHealthChange={onBrowserTaskHealthChange} />}
            <div key={sessionId} ref={setBrowserNoticeTarget} className={`${composerColumn} browser-chat-updates`} aria-label="Browser updates" />
            {!readOnly && !retired && agentNotices}
            {sessionId !== undefined && !browserTaskAgent?.health?.browserSession && <BrowserLoginCard key={`browser-login:${sessionId}`} sessionId={sessionId}
              enabled={!readOnly && !retired && !cancelling
                && (computerUse > 0 || signInRequest !== null || openScreen === "browser")}
              visible={openScreen === "browser"}
              browserBusy={browserPaneBusy || (driving && computerTool === "browser")}
              request={signInRequest} refreshKey={computerUse}
              onBrowserChange={browserLoginChanged}
              onComplete={continueAfterBrowserLogin} />}
            {sessionId !== undefined && !readOnly && !retired && !cancelling && privateInputKey !== null
              && <PrivateInputCard key={`private-input:${sessionId}`} sessionId={sessionId} probe={privateInputKey} onSent={continueAfterPrivateInput} />}
            {goal !== null && (
              <div className={composerColumn}>
                <GoalModeCard
                  goal={goal}
                  onAction={updateGoal}
                  onStopCurrentStep={goal.canControl && activeGoalTurn ? stop : undefined}
                  onViewRequest={(goal.pauseReason === "input_required" || goal.pauseReason === "approval_required") && goal.requestId !== null ? viewGoalRequest : undefined}
                />
              </div>
            )}
            {readOnlyAccess ? (
              <>
                {canShowClarifyingQuestions && (
                  <div className={cn(composerColumn, "pb-4")}>
                    {/* Scrolls inside the column to keep the composer's edges. */}
                    <div className="max-h-[50vh] space-y-3 overflow-y-auto">
                      {unansweredClarifyingQuestions.map((question) => (
                        <ClarifyingQuestion
                          disabled
                          key={question.toolCallId}
                          onRespond={respondToInputRequest}
                          part={question}
                        />
                      ))}
                    </div>
                  </div>
                )}
                {executionNoticeCard}
                <div className={composerColumn}>
                  <div className="chat-read-only" role="status">This chat belongs to another member and is read-only.</div>
                </div>
              </>
            ) : (
              <>
                {canShowClarifyingQuestions ? (
                  <div data-chat-composer className={cn(composerColumn, "shrink-0", allClarifyingQuestionsCollapsed ? "pb-2" : "pb-4")}>
                    {unansweredClarifyingQuestions.length === 1 ? (() => {
                      const question = unansweredClarifyingQuestions[0];
                      const requestId = question.toolMetadata?.eve?.inputRequest?.requestId;
                      return (
                        <ClarifyingQuestion
                          answered={resolvedAnswers.get(requestId ?? "")}
                          disabled={clarifyingQuestionDisabled}
                          isCollapsed={requestId !== undefined && collapsedClarifyingRequestIds.has(requestId)}
                          onCollapse={() => requestId !== undefined && setCollapsedClarifyingRequestIds(new Set([requestId]))}
                          onExpand={() => requestId !== undefined && setCollapsedClarifyingRequestIds(new Set())}
                          onRespond={respondToInputRequest}
                          part={question}
                          sending={sendingClarifyingQuestions.some((sending) =>
                            sending.toolMetadata?.eve?.inputRequest?.requestId === requestId
                          )}
                        />
                      );
                    })() : (
                      <ClarifyingQuestionDeck
                        answered={resolvedAnswers}
                        disabled={clarifyingQuestionDisabled}
                        isCollapsed={allClarifyingQuestionsCollapsed}
                        key={JSON.stringify(unansweredClarifyingQuestions.map((question) =>
                          question.toolMetadata?.eve?.inputRequest?.requestId
                        ))}
                        onCollapse={() => {
                          setCollapsedClarifyingRequestIds(new Set(
                            unansweredClarifyingQuestions.flatMap((question) => {
                              const requestId = question.toolMetadata?.eve?.inputRequest?.requestId;
                              return requestId === undefined ? [] : [requestId];
                            })
                          ));
                        }}
                        onExpand={() => setCollapsedClarifyingRequestIds(new Set())}
                        onRespond={respondToInputRequest}
                        parts={unansweredClarifyingQuestions}
                        sending={sendingClarifyingQuestions}
                      />
                    )}
                  </div>
                ) : null}
                {notice !== undefined ? (
                  <div className={composerColumn}>
                    <div className="free-plan-notice" role="status">
                      <span>{notice.message}</span>
                      <div className="free-plan-notice-actions">
                        <a className="button" href={notice.action.href}>{notice.action.label}</a>
                        {onDismissNotice !== undefined ? (
                          <Hint label="Dismiss notice">
                            <button
                              aria-label="Dismiss notice"
                              className="icon-button free-plan-notice-dismiss"
                              onClick={() => onDismissNotice(notice.kind)}
                              type="button"
                            >
                              <XIcon />
                            </button>
                          </Hint>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ) : null}
                {composerNotice !== null && !clarificationOwnsComposer ? (
                  <div className={cn(composerColumn, "shrink-0")}>
                    <ComposerNotice
                      actions={failureNoticeActions(composerNotice)}
                      onDismiss={clearFailureNotice}
                      tone={codexConnectionFailure && modelConnectionAvailable ? "success" : isPersonalCodexLimitMessage(composerNotice) || isPersonalCodexModelNotInPlanMessage(composerNotice) || isPersonalCodexSubscriptionExpiredMessage(composerNotice)
                        ? "warning"
                        : "error"}
                    >
                      {codexConnectionFailure && modelConnectionAvailable
                        ? selectedModel?.provider === "codex" ? "Codex reconnected. You can continue this chat." : "Model ready. You can continue this chat."
                        : composerNotice}
                    </ComposerNotice>
                  </div>
                ) : executionNoticeCard}
                {/* Marks the window where the composer shows but its chat's access is still unknown. */}
                <div className={clarificationOwnsComposer ? "hidden" : undefined} data-access-pending={accessPending || undefined}>
                  <Composer
                    fileDrop={{
                      region: () => (clarificationOwnsComposer ? null : chatRegion.current),
                      onDragChange: setFileDragging,
                      onAgentDragChange: setAgentDragging
                    }}
                    draftHandoff={draftHandoff}
                    focusOnOpen={empty}
                    placeholder={composerContext?.placeholder}
                    modelPickerRequest={modelPickerRequest}
                    continuing={unanswerable}
                    acceptedDraftText={pendingSent !== null && (pendingIsReplayed || pendingIsStored)
                      ? pendingSent.submittedText ?? pendingSent.text
                      : pendingDraftAttemptAccepted
                        ? pendingDraftAttemptRef.current?.submittedText
                        : undefined}
                    draftAttemptAfterStreamIndex={agent.session?.streamIndex ?? newestHydration.session.streamIndex}
                    draftKey={sessionId ?? draftKey}
                    fileDraft={fileDraft}
                    onRetrySavedDraft={async snapshot => {
                      const confirmation = fileDraft?.rejected.some(saved => saved.snapshot.revision === snapshot.revision
                        && saved.deliveryId.startsWith("agent-edit-confirmation:"));
                      if (confirmation) {
                        await submit(snapshot.dispatchedText ?? snapshot.text, [], { draftSnapshot: snapshot });
                        return;
                      }
                      const mention = fileDraft?.rejected.some(saved => saved.snapshot.revision === snapshot.revision
                        && saved.deliveryId.startsWith("agent-mention:"));
                      if (mention) {
                        if (await invokeAgentMention(snapshot.text, snapshot)) return;
                        throw new Error("That saved agent no longer matches. Check this chat before sending a new request.");
                      }
                      await submit(snapshot.text, await composerDraftAttachments(snapshot.files, mediaType =>
                        mediaType.startsWith("image/") || (mediaType === "application/pdf" && modelSupportsNativeAttachment(model, mediaType))
                      ), { draftSnapshot: snapshot, confirmDelivery: true });
                    }}
                    error={readAuthError ?? (unconfirmedPending !== null ? UNCONFIRMED_DELIVERY_MESSAGE : unconfirmedQuestionBatch !== undefined ? UNCONFIRMED_ANSWERS_MESSAGE : error)}
                    model={model}
                    modelConnectionBlocked={codexConnectionFailure && !modelConnectionAvailable}
                    onChooseModel={onChooseModel}
                    onChooseReasoningEffort={onChooseReasoningEffort}
                    onConnectPersonal={onConnectPersonal}
                    onConnectByok={onConnectByok}
                    onOpenModelSettings={onOpenModelSettings}
                    goalCommands={goalCommands}
                    onGoalCommand={onGoalCommand}
                    onFeedback={onFeedback}
                    chatCommands={offeredChatCommands}
                    onChatCommand={onChatCommand}
                    onChatCommandsShown={onChatCommandsShown}
                    commandPanel={commandPanel}
                    imageUploads={imageUploads}
                    generalUploads={generalUploads}
                    onQueue={queueFromComposer}
                    onQueuePreparingChange={onQueuePreparingChange}
                    onDismissUnconfirmedDelivery={unconfirmedDelivery ? dismissUnconfirmedDelivery : undefined}
                    unconfirmedDeliveryActionLabel={unconfirmedPending === null && unconfirmedQuestionBatch !== undefined ? "Reopen questions" : undefined}
                    onRemoveQueued={removeQueued}
                    onBeginQueuedEdit={beginQueueEdit}
                    onCancelQueuedEdit={cancelQueueEdit}
                    onUpdateQueued={updateQueueEdit}
                    onMoveQueued={moveQueuedMessage}
                    onSendQueuedNow={sendQueuedNow}
                    queuedSendBlocked={accessPending || readAuthError !== undefined || sessionId === undefined || inFlightRef.current || unconfirmedDelivery || awaitingInitialReplay || waitingForStoredContext}
                    onReconcileDelivery={unconfirmedDelivery ? reconcileUnconfirmedDelivery : undefined}
                    onRetryQueued={retryQueuedMessage}
                    onSend={sendFromComposer}
                    onSteer={steer}
                    queued={visibleQueued}
                    queuePaused={queuePaused}
                    onResumeQueue={() => resumeQueue()}
                    sendingQueued={sendingId}
                    onSelectedQuoteHandled={(id) =>
                      setSelectedQuote((current) => (current?.id === id ? undefined : current))
                    }
                    onStop={stop}
                    retired={retired}
                    selectedQuote={selectedQuote}
                    skills={skills}
                    stalled={stalled}
                    stopping={cancelling}
                    reconcilingDelivery={reconcilingDelivery}
                    pendingInputRequest={composerPendingInputRequest}
                    inputResponseSending={clarificationAnswerSending}
                    restoredSubmission={restoredRolloverSubmission}
                    retrySubmission={retrySubmission}
                    onRetryDraftChange={onRetryDraftChange === undefined
                      ? undefined
                      : (submission) => onRetryDraftChange(draftKey, submission)}
                    status={readAuthError !== undefined ? "error" : replayHoldsSends || waitingForStoredContext || reconnectingQuestion ? "resuming" : followed === undefined && !inheritedRunning ? (lostTurnRunning && composerStatus !== "submitted" ? "streaming" : composerStatus) : "streaming"}
                    preparingHistory={readAuthError === undefined && recoveryReason !== "unseen-turn" && (waitingForStoredContext || awaitingInitialReplay) && !reconnecting && !reconnectingQuestion}
                    sendHeld={accessPending || readAuthError !== undefined}
                    recoveryFailed={historyStatus === "failed"}
                  />
                </div>
              </>
            )}
            <GoalModeDialog onOpenChange={setGoalDialogOpen} onStart={startGoal} open={goalDialogOpen} />
            {empty && !readOnly && (opening === undefined
              ? <ChatOpeners onSuggestion={(text) => void submit(outgoing(text), []).catch(() => undefined)} />
              : opening.suggestions !== undefined && (
                // Takes only the height of the openers row, so the heading and
                // composer sit where every new chat's do and a longer list of
                // starting points hangs below them.
                <div className="relative h-11 w-full shrink-0">
                  <div className="absolute inset-x-0 top-0">
                    {opening.suggestions((text) => void submit(outgoing(text), []).catch(() => undefined))}
                  </div>
                </div>
              ))}
          </div>
          {/* Last in the chat, so it sits over everything else here; dialogs and menus still open above it. */}
          <FileDropOverlay visible={fileDragging} />
          <AgentDropHint agent={agentDragging} />
        </main>
      )}
        <div hidden={pane !== null} style={{ display: pane === null ? "contents" : "none" }}>
        {rightPane === "computer" && surfaceSessionId === undefined && <PendingSurfacePane animate={rightPaneAnimate} closing={rightPaneClosing} />}
        {rightPane === "computer" && surfaceSessionId !== undefined && <ComputerPane key={surfaceSessionId} noticeTarget={browserNoticeTarget} readOnly={readOnly} activeTool={driving ? computerTool : null} browserClosed={browserClosed} initialScreen={savedComputerPane?.screen} requestedScreen={paneScreen.screen} screenRequest={paneScreen.request} onScreenShown={reportScreenShown} animate={rightPaneAnimate} closing={rightPaneClosing} initialWidth={rightPaneWidth} onBillingRefresh={onBillingRefresh} onClose={toggleComputer} onWidthChange={setRightPaneWidth} refreshKey={browserLoginRevision} onBusyChange={setBrowserPaneBusy} sessionId={surfaceSessionId} watching={driving} />}
        </div>
      </div>
      {/* With no composer on screen, a failure floats instead of sitting above it. */}
      {failureNotice !== null && (pane !== null || readOnly || clarificationOwnsComposer) && (
        <div className="chat-error-toast" role="alert">
          <p className="composer-error">{failureNotice}</p>
          <button
            aria-label="Dismiss error"
            className="chat-error-toast-close"
            onClick={clearFailureNotice}
            type="button"
          >
            <span aria-hidden="true">&#215;</span>
          </button>
        </div>
      )}
      {renamingChat && (
        <RenameChatDialog
          onCancel={() => setRenamingChat(false)}
          onRename={(name) => {
            setRenamingChat(false);
            onRenameChat?.(name);
          }}
          title={chatTitle}
        />
      )}
      {sharingChat && shareMembers !== undefined && sessionId !== undefined && (
        <ShareChatDialog members={shareMembers} onClose={() => setSharingChat(false)} sessionId={sessionId} />
      )}
      <DeleteChatDialog
        open={confirmingChatDeletion}
        onCancel={() => setConfirmingChatDeletion(false)}
        onConfirm={() => {
          setConfirmingChatDeletion(false);
          onDeleteChat?.();
        }}
      />
    </div>
    </ChatAppearanceProvider>
    </ChatTraceContext.Provider>
  );
}

function PendingSurfacePane({ animate, closing }: { animate: boolean; closing: boolean }) {
  return <aside aria-label="Virtual computer" className={`computer${closing ? " pane-closing" : ""}${animate ? "" : " pane-no-enter"}`}>
    <div className="browser-loading" role="status" aria-label="Waiting for chat to start">
      <span>Send your first message to start this chat.</span>
    </div>
  </aside>;
}

/**
 * What you do with the chat itself, behind the ellipsis in its top bar:
 * rename it, share its address, or take it out of the list. Rename and delete
 * are about the sidebar's index, so they are offered only once the chat has a
 * row there to act on. An agent's conversation opens the agent's pages instead.
 */
function ChatMenu({
  title,
  sessionId,
  onRenameChat,
  onShareChat,
  onDeleteChat,
  onOpenAgentPage
}: {
  title: string;
  sessionId: string | undefined;
  onRenameChat?: () => void;
  onShareChat?: () => void;
  onDeleteChat?: () => void;
  onOpenAgentPage?: (tab: AutomationTab) => void;
}) {
  return (
    <div className="chat-menu chat-title-menu">
      <ChatActionsMenu
        align="end"
        onDelete={onDeleteChat}
        onOpenAgentPage={onOpenAgentPage}
        onRename={onRenameChat}
        onShare={onShareChat}
        sessionId={sessionId}
        trigger={
          <button aria-label="Chat options" aria-description={title} className="icon-button chat-menu-button chat-title-menu-button" type="button">
            <span aria-hidden="true" className="mobile-chat-title" data-title={title} />
            <ChevronDownIcon className="mobile-chat-chevron" />
            <span className="desktop-chat-menu-icon"><EllipsisIcon /></span>
          </button>
        }
      />
    </div>
  );
}

function WorkspaceScreensMenu({ openScreen, onScreen }: {
  openScreen: "browser" | "vm" | null;
  onScreen: (screen: "browser" | "vm") => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="icon-button mobile-screen-menu" type="button" aria-label="Workspace screens">
          <MonitorIcon />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem className="h-11" onSelect={() => onScreen("browser")}>
          <GlobeIcon />{openScreen === "browser" ? "Close browser" : "Open browser"}
        </DropdownMenuItem>
        <DropdownMenuItem className="h-11" onSelect={() => onScreen("vm")}>
          <MonitorIcon />{openScreen === "vm" ? "Close computer" : "Open computer"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const CHAT_DELETION_CONFIRMATION = `${DELETE_CHAT_TITLE} ${DELETE_CHAT_DETAIL}`;

/** Openers for an empty chat, each one something Puffle can actually do. */
const OPENERS = [
  "What do you remember about me?",
  "What can you do?",
  "Search my memory",
  "Make a note..."
];

/** The row wraps rather than scrolls: an opener you have to drag to find is one nobody sends. */
function ChatOpeners({ onSuggestion }: { onSuggestion: (text: string) => void }) {
  return (
    <div className={cn(composerColumn, "flex shrink-0 flex-wrap items-center justify-center gap-2 pb-4")}>
      {OPENERS.map((opener) => (
        <Suggestion className="opener-chip" key={opener} onClick={onSuggestion} suggestion={opener} />
      ))}
    </div>
  );
}
